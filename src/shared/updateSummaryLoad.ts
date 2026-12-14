// "What's in this update" in the window (components/UpdateSummaryPanel.tsx): how the panel loads.
// Pure (no React, no Electron), so tests/updateSummaryFast.test.mjs drives it with stubs that hang
// and fail.
//
// Both asks start at once: the plain list (no model call, back in about a second) shows straight
// away; the plain-words summary replaces it when it comes. Every way ends in a list or an error
// with Retry, never an endless "Reading what's changed…": each ask has its own time limit here
// too, in case the main process never answers. An answer that comes late still shows (while the
// panel is open): it only ever improves what's there.

import type { UpdateSummaryView } from './updateSummary'

export interface SummaryLoadState {
  view: UpdateSummaryView | null // what the panel lists (null: nothing yet)
  error: string // why nothing could be listed (shown with Retry when there's no view)
  writing: boolean // the plain-words summary is still on its way
}

export interface SummaryLoadDeps {
  quick: () => Promise<UpdateSummaryView>
  full: (opts: { retry?: boolean }) => Promise<UpdateSummaryView>
  onChange: (state: SummaryLoadState) => void
  errorText?: (e: unknown) => string
}

// A little over the main process's own limits (updateSummaryFlowCore.ts SUMMARY_LIMITS): they settle first.
export const SUMMARY_LOAD_LIMITS = { quickMs: 10_000, fullMs: 110_000 }
export const TOO_SLOW = 'it took too long.'

const plain = (e: unknown): string => String((e as Error)?.message ?? e ?? '').trim() || 'something went wrong.'

export function loadUpdateSummary(deps: SummaryLoadDeps, opts: { retry?: boolean } = {}, limits = SUMMARY_LOAD_LIMITS): () => void {
  const reason = deps.errorText ?? plain
  let live = true
  let state: SummaryLoadState = { view: null, error: '', writing: true }
  let fullDone = false
  let quickDone = false
  const set = (next: Partial<SummaryLoadState>) => {
    if (!live) return
    state = { ...state, ...next }
    deps.onChange(state)
  }
  // The plain-words summary gave up (or ran out of time): the plain list stays, no longer "on its way".
  const fullFailed = (why: string) => {
    if (fullDone) return
    fullDone = true
    if (state.view) set({ writing: false, view: { ...state.view, pending: false } })
    else set({ writing: false, error: state.error || why })
  }
  const quickFailed = (why: string) => {
    if (quickDone) return
    quickDone = true
    if (!state.view && !state.error) set({ error: why })
  }

  const quickTimer = setTimeout(() => quickFailed(TOO_SLOW), limits.quickMs)
  const fullTimer = setTimeout(() => fullFailed(TOO_SLOW), limits.fullMs)
  set({})

  deps
    .quick()
    .then((view) => {
      quickDone = true
      // The full answer came first: it's the better one.
      if (state.view && !state.view.pending) return
      // Not pending: cached bullets, or nothing to describe (a full answer may still refresh it).
      // On Retry, a just-failed summary is being made again: still on its way.
      const pending = !fullDone && (!!view.pending || (!!opts.retry && view.summary.source === 'fallback'))
      set({ view: { ...view, pending }, error: '', writing: pending })
    })
    .catch((e) => quickFailed(reason(e)))

  deps
    .full({ retry: !!opts.retry })
    .then((view) => {
      fullDone = true
      set({ view: { ...view, pending: false }, error: '', writing: false })
    })
    .catch((e) => fullFailed(reason(e)))

  return () => {
    live = false
    clearTimeout(quickTimer)
    clearTimeout(fullTimer)
  }
}
