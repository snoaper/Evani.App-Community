// The small expand button in a side's header (the chat toolbar, the project tab bar): one click makes
// that side take most of the width, one more gives the old split back. The bar between the sides
// does the same job by dragging (App.tsx); its split is in shared/splitLayout.ts.
import { toggleSide, useSplit } from '../splitLayoutStore'

const WHAT = { chat: 'the orchestrator', project: 'the Threads area' } as const

export function SplitExpandButton({ side }: { side: 'chat' | 'project' }) {
  const split = useSplit()
  const big = split.expanded === side
  const label = big ? 'Back to the usual split' : `Make ${WHAT[side]} bigger`
  return (
    <button
      className="split-expand"
      data-test={`split-expand-${side}`}
      data-expanded={big || undefined}
      title={label}
      aria-label={label}
      aria-pressed={big}
      onClick={() => toggleSide(side)}
    >
      <svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {big ? (
          // Inward corners: give the space back.
          <path d="M5 1.5v3.5H1.5M8 1.5v3.5h3.5M5 11.5V8H1.5M8 11.5V8h3.5" />
        ) : (
          // Outward corners: take more space.
          <path d="M1.5 5V1.5H5M8 1.5h3.5V5M1.5 8v3.5H5M8 11.5h3.5V8" />
        )}
      </svg>
    </button>
  )
}
