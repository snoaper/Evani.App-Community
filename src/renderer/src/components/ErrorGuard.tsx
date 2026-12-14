// An error guard: when the part of the window inside it fails to draw, it shows
// a plain card in that part's place and the rest of the window keeps working.
// Try again draws the part afresh; Send to Evani support opens the app's usual
// problem-report box (the same report as ever: health.ts -> window-error, which
// is made once per distinct error). The raw error sits under a closed Details.
// Rules: shared/errorGuard.ts.

import { Component, Fragment, useState, type ErrorInfo, type ReactNode } from 'react'
import {
  createOnceReporter,
  detailText,
  guardHide,
  guardReset,
  guardStart,
  GUARD_WORDS,
  guardTitle,
  keysChanged,
  type GuardArea,
  type GuardState
} from '../../../shared/errorGuard'
import { reportUncaught } from '../health'
import { refreshCrashes } from '../supportReportStore'
import { CrashProbe } from '../crashGuardTest'
import '../errorGuard.css'

// One report per distinct error, for the whole window.
const reportOnce = createOnceReporter(reportUncaught)

type Props = {
  area: GuardArea
  /** For the headless check's test hook: which tab, dialog or chat this is. */
  name?: string
  /** A different value than before draws the part afresh (another project, chat or tab). */
  resetKeys?: readonly unknown[]
  /** Dialogs: also close the dialog's own state when Close is pressed. */
  onClose?: () => void
  /** Evani Remote's phone page has no support box. */
  noSupport?: boolean
  children: ReactNode
}

class Boundary extends Component<Props, GuardState> {
  state = guardStart()

  static getDerivedStateFromError(error: unknown): Partial<GuardState> {
    return { failed: true, error }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    if (this.props.noSupport) console.error(error)
    else reportOnce(error, info, { area: this.props.area, ...(this.props.name ? { name: this.props.name } : {}) })
  }

  componentDidUpdate(prev: Props): void {
    if (this.state.failed && keysChanged(prev.resetKeys, this.props.resetKeys)) this.setState((s) => guardReset(s))
  }

  render(): ReactNode {
    const { area, name, children, noSupport, onClose } = this.props
    const s = this.state
    if (s.failed) {
      if (s.hidden) return null
      return (
        <Card
          area={area}
          error={s.error}
          noSupport={noSupport}
          onTryAgain={() => this.setState((x) => guardReset(x))}
          onClose={
            area === 'dialog' || area === 'settings'
              ? () => {
                  onClose?.()
                  this.setState((x) => guardHide(x))
                }
              : undefined
          }
        />
      )
    }
    return (
      <Fragment key={s.tries}>
        <CrashProbe area={area} name={name} />
        {children}
      </Fragment>
    )
  }
}

function Card(props: { area: GuardArea; error: unknown; noSupport?: boolean; onTryAgain: () => void; onClose?: () => void }) {
  const { area, error, noSupport, onTryAgain, onClose } = props
  const [asked, setAsked] = useState(false)
  const modal = area === 'dialog' || area === 'settings'
  const card = (
    <div className={`error-guard eg-${area}${modal ? ' modal' : ''}`} role="alert" data-test="error-guard" data-area={area}>
      <div className="eg-head">
        <span className="eg-badge" aria-hidden="true">
          !
        </span>
        <div className="eg-text">
          <h3 className="eg-title">{guardTitle(area)}</h3>
          <p className="eg-rest">{area === 'root' ? 'Nothing is lost. You can try again.' : GUARD_WORDS.rest}</p>
        </div>
      </div>
      <div className="eg-actions">
        <button className="primary" onClick={onTryAgain} data-test="error-guard-retry">
          {GUARD_WORDS.tryAgain}
        </button>
        {!noSupport && (
          <button
            onClick={() => {
              reportOnce(error) // already reported when it failed; a no-op then
              void refreshCrashes()
              setAsked(true)
            }}
            data-test="error-guard-send"
          >
            {GUARD_WORDS.send}
          </button>
        )}
        {onClose && (
          <button className="text-button" onClick={onClose} data-test="error-guard-close">
            {GUARD_WORDS.close}
          </button>
        )}
      </div>
      {asked && (
        <p className="eg-note" role="status">
          {GUARD_WORDS.reportOpened}
        </p>
      )}
      <details className="eg-details">
        <summary>{GUARD_WORDS.details}</summary>
        <pre>{detailText(error)}</pre>
      </details>
    </div>
  )
  return modal ? <div className="modal-backdrop eg-backdrop">{card}</div> : card
}

export default function ErrorGuard(props: Props) {
  return <Boundary {...props} />
}
