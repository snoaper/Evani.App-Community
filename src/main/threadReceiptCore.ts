import type { ThreadMessage, ThreadReceipt } from '../shared/types'

// A launch can consume input even when its promise rejects. A known refusal
// comes only from the part of an adapter that runs before the engine boundary.
export class DeliveryRefused extends Error {
  readonly missing: boolean
  constructor(reason: string, missing = false) { super(reason); this.missing = missing }
}

export class DeliveryUnconfirmed extends Error {}

export interface ThreadAttempt {
  id: string
  begin(target: string): void
}

export async function beforeLaunch<T>(attempt: ThreadAttempt, prepare: (guard: ThreadAttempt) => Promise<T>): Promise<T> {
  let launched = false
  try {
    return await prepare({ id: attempt.id, begin(target) {
      attempt.begin(target)
      launched = true
    } })
  } catch (error) {
    if (launched) throw new DeliveryUnconfirmed(UNCERTAIN_DELIVERY, { cause: error })
    if (error instanceof DeliveryRefused) throw error
    throw new DeliveryRefused(error instanceof Error ? error.message : String(error))
  }
}

export const UNCERTAIN_DELIVERY = 'Delivery is unconfirmed. Check the conversation before retrying. The helper may already have received this message.'

// The reservation itself is non-sending, including on an older client. The
// active window hides the retry action while the adapter still owns it.
export function reserve(m: ThreadMessage, receipt: ThreadReceipt): void {
  m.receipt = receipt
  m.waitingFor = 'retry'
  m.deliveryError = UNCERTAIN_DELIVERY
}

export function forgetPictures(m: ThreadMessage): void {
  if (m.images?.length) { m.pictures = m.images.length; delete m.images }
}

export function awaitingReceipt(m: ThreadMessage): boolean {
  return m.receipt?.phase === 'dispatching' || m.receipt?.phase === 'sent'
}

// No acknowledgement from another launch of the same saved conversation
// may settle this one. Legacy (unkeyed) events only settle legacy records.
export function matches(m: ThreadMessage, agentId: string, attempt?: string): boolean {
  if (!m.receipt) return !attempt && m.agentId === agentId && !!m.direct && m.state === 'sent'
  if (!attempt || m.receipt.id !== attempt || (m.receipt.target ?? m.agentId) !== agentId) return false
  return m.receipt.route === 'direct' || m.receipt.route === 'replacement'
}

export function acknowledge(m: ThreadMessage, agentId: string, now: number): void {
  if (m.agentId !== agentId) { m.freshFrom = m.agentId; m.agentId = agentId }
  if (m.receipt) m.receipt = { ...m.receipt, phase: 'acknowledged' }
  m.direct = true
  m.state = 'delivered'
  m.sentAt ??= now
  m.deliveredAt = now
  delete m.waitingFor
  delete m.deliveryError
  forgetPictures(m)
}

export function complete(m: ThreadMessage, now: number): void {
  if (m.receipt) m.receipt = { ...m.receipt, phase: 'completed', completedAt: now }
}

export function validReceipt(value: unknown): value is ThreadReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as ThreadReceipt
  return typeof r.id === 'string' && !!r.id && Number.isFinite(r.startedAt)
    && (r.target === undefined || (typeof r.target === 'string' && !!r.target))
    && ['direct', 'replacement', 'relay', 'orchestrator', 'step'].includes(r.route)
    && ['dispatching', 'sent', 'acknowledged', 'completed'].includes(r.phase)
    && (r.phase !== 'completed' || Number.isFinite(r.completedAt))
}
