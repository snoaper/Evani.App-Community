// The building blocks of the Settings dialog (SettingsDialog.tsx and the
// panels it shows): a group with a small heading, a compact row (label and a
// one-line description on the left, the control on the right; or the control
// underneath for wide ones), an "ⓘ More" disclosure for the longer
// explanation, a badge for when a setting takes effect, and a switch.
// Labels, descriptions and badges default to the entry in shared/settingsSections.ts,
// so the search finds what the row shows. Each row also shows which projects it
// covers ("All projects" or "This project · <name>"); a project-only row with no
// project open says so instead of showing its control.

import { createContext, useContext, useState, type ReactNode } from 'react'
import { APPLIES_LABEL, OPEN_A_PROJECT, scopeLabel, scopeOf, settingEntry, type AppliesWhen } from '../../../shared/settingsSections'
import '../settings.css'

// The id a row's control gets, so its label can point at it.
export const controlId = (id: string): string => `setting-${id}`

// Inside Settings: the project on screen (undefined: none open), for the scope
// chips. Outside Settings (null: the Mail tab, the Accounts link ...) rows show no chip.
export const SettingsProjectContext = createContext<{ project?: { id: string; name: string } } | null>(null)

// The small "All projects" / "This project · <name>" chip.
export function ScopeChip({ id }: { id: string }) {
  const inSettings = useContext(SettingsProjectContext)
  if (!inSettings) return null
  const scope = scopeOf(id)
  const { text, title } = scopeLabel(scope, inSettings.project?.name)
  return (
    <span className={`set-scope ${scope}`} title={title} data-scope={scope}>
      {text}
    </span>
  )
}

export function AppliesBadge({ when }: { when: AppliesWhen }) {
  const { text, title } = APPLIES_LABEL[when]
  return (
    <span className={`set-badge ${when}`} title={title}>
      {text}
    </span>
  )
}

// "ⓘ More": the longer explanation, folded away.
export function More({ children, label = 'More' }: { children: ReactNode; label?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="set-more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Less' : `ⓘ ${label}`}
      </button>
      {open && <div className="set-more-text">{children}</div>}
    </>
  )
}

interface RowProps {
  id: string // its entry in SETTINGS_INDEX (label, description, badge, scope)
  label?: ReactNode
  description?: ReactNode
  more?: ReactNode // longer explanation behind "ⓘ More"
  applies?: AppliesWhen | null // null: no badge even if the entry has one
  stack?: boolean // the control goes under the text (wide controls)
  labelFor?: boolean // the label points at the control with id controlId(id)
  projectOptional?: boolean // a project-only row that still works with none open (it lists every project's)
  children?: ReactNode // the control
}

export function SettingRow({ id, label, description, more, applies, stack, labelFor = true, projectOptional, children }: RowProps) {
  const entry = settingEntry(id)
  const inSettings = useContext(SettingsProjectContext)
  const [open, setOpen] = useState(false)
  const name = label ?? entry?.label ?? id
  const desc = description ?? entry?.description
  const when = applies === null ? undefined : (applies ?? entry?.applies)
  // Only for the project on screen, and none is open: say what to do instead of the control.
  const needsProject = !!inSettings && !inSettings.project && entry?.scope === 'project' && !projectOptional
  return (
    <div
      className={`set-row${stack && !needsProject ? ' stack' : ''}${needsProject ? ' needs-project' : ''}`}
      data-setting={id}
      data-tour={`setting-${id}`}
    >
      <div className="set-text">
        <div className="set-label">
          {labelFor && children && !needsProject ? <label htmlFor={controlId(id)}>{name}</label> : <span>{name}</span>}
          {when && <AppliesBadge when={when} />}
          {entry && <ScopeChip id={id} />}
        </div>
        {(desc || more) && (
          <div className="set-desc">
            {desc}
            {more && (
              <>
                {' '}
                <button type="button" className="set-more" aria-expanded={open} onClick={() => setOpen(!open)}>
                  {open ? 'Less' : 'ⓘ More'}
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {needsProject ? (
        <div className="set-control">
          <span className="set-open-project" data-test="open-a-project">
            {OPEN_A_PROJECT}
          </span>
        </div>
      ) : (
        children !== undefined && <div className="set-control">{children}</div>
      )}
      {more && open && <div className="set-more-text">{more}</div>}
    </div>
  )
}

interface GroupProps {
  title: ReactNode
  hint?: ReactNode
  actions?: ReactNode // e.g. a Clear button by the heading
  settingId?: string // for search jumps to a whole panel; a scoped one shows its chip
  plain?: boolean // no card around the body (panels with their own layout)
  danger?: boolean // careful actions (sign out, going back a version), at the bottom of a group
  children: ReactNode
}

export function SettingGroup({ title, hint, actions, settingId, plain, danger, children }: GroupProps) {
  // A group that is one scoped setting (a whole panel) shows its chip by the heading.
  const scoped = !!settingId && !!settingEntry(settingId) && scopeOf(settingId) !== 'app'
  return (
    <section className={`set-group${danger ? ' danger' : ''}`} data-setting={settingId}>
      <div className="set-group-head" data-tour={settingId ? `setting-${settingId}` : undefined}>
        <h3 className="set-group-title">{title}</h3>
        {scoped && settingId && <ScopeChip id={settingId} />}
        {actions && (
          <>
            <span className="spacer" />
            {actions}
          </>
        )}
      </div>
      {hint && <div className="set-group-hint">{hint}</div>}
      <div className={plain ? 'set-group-plain' : 'set-group-body'}>{children}</div>
    </section>
  )
}

// An on/off switch (a checkbox underneath).
export function Toggle({
  id,
  checked,
  onChange,
  disabled,
  title
}: {
  id: string
  checked: boolean
  onChange: (on: boolean) => void
  disabled?: boolean
  title?: string
}) {
  return (
    <input
      id={controlId(id)}
      type="checkbox"
      role="switch"
      className="set-toggle"
      checked={checked}
      disabled={disabled}
      title={title}
      onChange={(e) => onChange(e.target.checked)}
    />
  )
}
