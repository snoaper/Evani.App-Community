// What a tour looks for in the window (components/Tours.tsx): the real control a step points
// at (its data-tour id), and whether something else is covering the window.

import type { TourStep, TourStepText } from '../../shared/tours'

const visible = (el: Element): el is HTMLElement => {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'
}

// The first shown control with this data-tour id: one you can see now, else one scrolled away.
export function findTarget(id: string): HTMLElement | null {
  let hidden: HTMLElement | null = null
  for (const el of document.querySelectorAll(`[data-tour="${id}"]`)) {
    if (!visible(el)) continue
    if (visibleRect(el)) return el
    hidden ??= el
  }
  return hidden
}

// The part of the control you can see: its box cut to every panel around it that clips or scrolls
// its content, and to the window. Null when none of it (at least 4 px each way) is in sight.
export function visibleRect(el: Element): DOMRect | null {
  const r = el.getBoundingClientRect()
  let left = r.left
  let top = r.top
  let right = r.right
  let bottom = r.bottom
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const cs = getComputedStyle(p)
    if (cs.display === 'contents') continue
    const clipX = cs.overflowX !== 'visible'
    const clipY = cs.overflowY !== 'visible'
    if (!clipX && !clipY) continue
    const q = p.getBoundingClientRect()
    if (clipX) {
      left = Math.max(left, q.left)
      right = Math.min(right, q.right)
    }
    if (clipY) {
      top = Math.max(top, q.top)
      bottom = Math.min(bottom, q.bottom)
    }
  }
  left = Math.max(left, 0)
  top = Math.max(top, 0)
  right = Math.min(right, window.innerWidth)
  bottom = Math.min(bottom, window.innerHeight)
  if (right - left < 4 || bottom - top < 4) return null
  return new DOMRect(left, top, right - left, bottom - top)
}

export interface Resolved {
  text: TourStepText
  el: HTMLElement
}

// The step's own target if it is on screen, else its fallback's, else nothing (the step is skipped).
export function resolveStep(step: TourStep): Resolved | null {
  const el = findTarget(step.target)
  if (el) return { text: step, el }
  if (step.fallback) {
    const alt = findTarget(step.fallback.target)
    if (alt) return { text: step.fallback, el: alt }
  }
  return null
}

const COVERS = '[role="dialog"], [role="alertdialog"], .modal-backdrop, .lightbox, .md-reader'

// Something that blocks a tour from starting by itself: the sign-in screen, or any dialog or card
// over the window. Settings itself doesn't count when `allowSettings` (its own tour).
export function windowCovered(allowSettings: boolean): boolean {
  for (const el of document.querySelectorAll(COVERS)) {
    if (el.closest('.tour, .tabcard-layer')) continue // a tour, or a tab's little card, doesn't block
    if (el.getClientRects().length === 0) continue
    if (allowSettings && (el.matches('[data-dialog="settings"]') || el.querySelector('[data-dialog="settings"]'))) continue
    return true
  }
  return false
}

export const settingsOpen = (): boolean => !!document.querySelector('[data-dialog="settings"]')

// Ask Settings to show a section (App.tsx listens), for a tour step in another section.
export function openSettingsSection(section: string): void {
  window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: section } }))
}
