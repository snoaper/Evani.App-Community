// Settings › Usage & limits › Credit limits (src/shared/dailyCreditLimits.ts, src/shared/codexCreditGuard.ts; the
// owner's rule: see TOOL-44). One daily-limit row per kind of credit (OpenAI credits, Evani credits) and the OpenAI
// credit floor: an on/off switch and a typed figure each, the daily limits with today's use beside them. All off by
// default. Saved at once; the main process cleans the figure and the cards and checks follow straight away.

import { useEffect, useState, type ReactNode } from 'react'
import type { Settings } from '../../../shared/types'
import { creditGuardOf, type CreditGuardSettings } from '../../../shared/codexCreditGuard'
import { DAILY_CREDIT_KINDS, creditNumber, dailyCreditLimitsOf, type CreditKind, type DailyCreditLimit, type DailyCreditLimits } from '../../../shared/dailyCreditLimits'
import { api, errorText } from '../util'
import { useProviderAccounts } from '../providerStore'
import { SettingRow, Toggle, controlId } from './SettingRow'
import '../accounts.css'

const DESCRIPTION: Record<CreditKind, string> = {
  openai: 'Off: OpenAI credits are used with no daily limit. On: new work on them waits once today’s use reaches the figure.',
  evani: 'Off: Evani credits are used with no daily limit. On: new paid Evani Cloud work waits once today’s use reaches the figure.'
}

const valid = (v: string) => /^\d{1,7}$/.test(v.trim())

interface FigureRowProps {
  id: string
  test: string
  label: string
  description: string
  more?: ReactNode
  on: boolean
  figure: number
  figureLabel: string
  after: string
  afterTitle?: string
  switchTitle: string
  onSave: (next: { on: boolean; figure: number }) => void
}

// One switch-and-figure row: the switch, the figure (saved on Enter or leaving the box) and a note after it.
function FigureRow({ id, test, label, description, more, on, figure, figureLabel, after, afterTitle, switchTitle, onSave }: FigureRowProps) {
  const [typed, setTyped] = useState(String(figure))
  useEffect(() => setTyped(String(figure)), [figure])
  const commit = () => { if (valid(typed) && Number(typed.trim()) !== figure) onSave({ on, figure: Number(typed.trim()) }) }
  return (
    <SettingRow id={id} label={label} description={description} more={more}>
      <div className="daily-limit-control" data-test={test}>
        <Toggle id={id} checked={on} title={switchTitle} onChange={(next) => onSave({ on: next, figure })} />
        <input
          id={`${controlId(id)}-figure`}
          type="number"
          min={0}
          step={1}
          className="daily-limit-input"
          data-test={`${test}-figure`}
          aria-label={figureLabel}
          disabled={!on}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit() }}
        />
        <span className="muted small daily-limit-used" title={afterTitle}>{after}</span>
      </div>
      {on && !valid(typed) && <div className="error-line">Use a whole number, 0 or more.</div>}
    </SettingRow>
  )
}

// One kind of credit's daily limit, with today's use.
function LimitRow({ id, kind, limit, used, onSave }: { id: string; kind: CreditKind; limit: DailyCreditLimit; used: number | undefined; onSave: (next: DailyCreditLimit) => void }) {
  const info = DAILY_CREDIT_KINDS.find((k) => k.kind === kind)!
  return (
    <FigureRow
      id={id}
      test={`daily-limit-${kind}`}
      label={`Daily limit: ${info.label}`}
      description={DESCRIPTION[kind]}
      more={<p>{info.note}</p>}
      on={limit.on}
      figure={limit.limit}
      figureLabel={`Most ${info.label} to use in a day`}
      after={used === undefined ? 'a day' : `a day · ${creditNumber(used)} used today`}
      {...(used === undefined ? { afterTitle: 'Today’s use isn’t known yet.' } : {})}
      switchTitle={limit.on ? 'Switch the daily limit off' : 'Switch a daily limit on'}
      onSave={(n) => onSave({ on: n.on, limit: n.figure })}
    />
  )
}

// The OpenAI credit floor (codexCreditGuard.ts): off, OpenAI work may use credits right down to zero.
function FloorRow({ guard, onSave }: { guard: CreditGuardSettings; onSave: (next: CreditGuardSettings) => void }) {
  return (
    <FigureRow
      id="creditFloorOpenAi"
      test="credit-floor-openai"
      label="Credit floor: OpenAI credits"
      description="Off: OpenAI work can use credits right down to zero. On: work on credits stops when the balance falls to the figure."
      more={<p>Keeps a reserve of credits on your ChatGPT sign-in for your own use. Credits are only used once the plan’s allowance is used up.</p>}
      on={guard.on}
      figure={guard.floor}
      figureLabel="Stop when OpenAI credits left are at or below"
      after="credits left"
      switchTitle={guard.on ? 'Switch the credit floor off' : 'Switch a credit floor on'}
      onSave={(n) => onSave({ on: n.on, floor: n.figure })}
    />
  )
}

export default function DailyCreditLimitSettings({ settings, save }: { settings: Settings; save: (changes: Partial<Settings>) => Promise<unknown> | void }) {
  const savedKey = JSON.stringify(dailyCreditLimitsOf(settings.dailyCreditLimits))
  const [limits, setLimits] = useState<DailyCreditLimits>(() => JSON.parse(savedKey))
  useEffect(() => setLimits(JSON.parse(savedKey)), [savedKey])
  const savedFloor = JSON.stringify(creditGuardOf(settings.openAiCreditGuard))
  const [floor, setFloor] = useState<CreditGuardSettings>(() => JSON.parse(savedFloor))
  useEffect(() => setFloor(JSON.parse(savedFloor)), [savedFloor])
  const [error, setError] = useState('')
  const [evaniToday, setEvaniToday] = useState<number | undefined>(undefined)
  const accounts = useProviderAccounts()
  const openAiToday = accounts.reduce<number | undefined>((sum, a) => (a.usage?.creditGuard ? (sum ?? 0) + a.usage.creditGuard.spentToday : sum), undefined)
  useEffect(() => {
    let live = true
    api.evaniCloudStatus().then((s) => { if (live && typeof s?.spentToday === 'number') setEvaniToday(s.spentToday) }, () => {})
    return () => void (live = false)
  }, [])
  const store = (kind: CreditKind) => async (next: DailyCreditLimit) => {
    setError('')
    const all = { ...limits, [kind]: next }
    setLimits(all)
    try { await save({ dailyCreditLimits: all }) } catch (e) { setError(errorText(e)) }
  }
  const storeFloor = async (next: CreditGuardSettings) => {
    setError('')
    setFloor(next)
    try { await save({ openAiCreditGuard: next }) } catch (e) { setError(errorText(e)) }
  }
  return (
    <>
      <LimitRow id="dailyLimitOpenAi" kind="openai" limit={limits.openai} used={openAiToday} onSave={store('openai')} />
      <FloorRow guard={floor} onSave={storeFloor} />
      <LimitRow id="dailyLimitEvani" kind="evani" limit={limits.evani} used={evaniToday} onSave={store('evani')} />
      {error && <div className="error-line">{error}</div>}
    </>
  )
}
