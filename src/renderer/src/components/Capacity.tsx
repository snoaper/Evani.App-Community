// The sidebar's "AI Capacity" strip (UsageMeter.tsx) and the parts the "AI Usage & Capacity" dashboard
// (CapacityDashboard.tsx) is made of. They only draw a CapacityView (shared/capacityView.ts): no fetching
// here, no decisions about accounts, and no counting: every count shown is view.counts or a provider's
// counts (availabilityCounts, the one place accounts are counted). Each part sizes itself by its own
// width (container queries in capacity.css), not the window's.

import { useState, type ReactNode } from 'react'
import { agoText, availabilityLine, availableText, statusTone, type CapacityAccount, type CapacityLimit, type CapacityView, type ProviderSummary, type UpcomingReset } from '../../../shared/capacityView'
import '../accounts.css'
import '../capacity.css'

export interface CapacityActions {
  /** Open the account's own provider website in its own signed-in window. */
  openWeb?: (a: CapacityAccount) => void
  /** Sign that window out and forget its sign-in (that account only). */
  forgetWeb?: (a: CapacityAccount, alsoVault: boolean) => void
  /** The sign-in warning with its Reconnect button (SignInBar.tsx SignInCard), for an account whose sign-in is gone. */
  signIn?: (a: CapacityAccount) => ReactNode
}

// ---- One limit ----

export function LimitRow({ limit: l, stale }: { limit: CapacityLimit; stale?: boolean }) {
  const width = l.percent === undefined ? 0 : Math.max(l.percent > 0 ? 2 : 0, Math.min(100, l.percent))
  const title = [
    `${l.label}: ${l.usedText}${l.estimated ? ' (estimated since the last reading)' : ''}`,
    l.alert,
    l.resetTitle ? `Resets ${l.resetTitle}` : l.resetText,
    l.status === 'stale' ? 'Last known figure: no fresh reading lately.' : l.status === 'reset-passed' ? 'This limit has reset since this figure was read.' : l.status === 'unknown' ? 'The provider reported this limit without a figure. That doesn’t mean unlimited or unused.' : ''
  ].filter(Boolean).join('\n')
  return (
    <div className={`cap-limit lvl-${l.level}${stale || l.status === 'stale' ? ' stale' : ''}`} data-test="cap-limit" data-kind={l.kind} data-level={l.level} data-status={l.status} title={title}>
      <span className="cap-limit-label ellipsis">{l.label}</span>
      <span className={`cap-bar${l.percent === undefined ? ' none' : ''}`} role="meter" aria-label={l.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={l.percent ?? undefined} aria-valuetext={l.usedText}>
        {l.percent !== undefined && <span className="cap-fill" style={{ width: `${width}%` }} />}
      </span>
      <span className="cap-limit-used">{l.usedText}</span>
      <span className="cap-limit-reset" title={l.resetTitle ? `Resets ${l.resetTitle}` : undefined}>{l.resetText}</span>
      {l.alert && <span className="cap-limit-alert" data-test="cap-limit-alert">{l.alert}</span>}
    </div>
  )
}

// ---- Status ----

export function StatusBadge({ account: a }: { account: CapacityAccount }) {
  const tone = statusTone(a)
  return (
    <span className={`cap-status tone-${tone}`} data-test="cap-status" data-status={a.status} title={a.statusReason ?? a.statusText}>
      <span className="cap-dot" aria-hidden="true">{tone === 'bad' ? '!' : ''}</span>
      {a.statusText}
    </span>
  )
}

export function InUseBadge({ text }: { text: string }) {
  return (
    <span className="cap-inuse" data-test="cap-inuse" title={text}>
      <span className="cap-dot" aria-hidden="true" />
      Active (in use)
    </span>
  )
}

// ---- One account ----

const PROVIDER_SITE: Record<string, string> = { claude: 'claude.ai', openai: 'chatgpt.com' }

export function AccountCard({ account: a, actions }: { account: CapacityAccount; actions?: CapacityActions }) {
  const [menu, setMenu] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [alsoVault, setAlsoVault] = useState(false)
  const closeMenu = () => (setMenu(false), setConfirming(false), setAlsoVault(false))
  const canWeb = !!actions?.openWeb && a.plan !== 'API key'
  return (
    <article className={`cap-card${a.inUse ? ' in-use' : ''}`} data-test="cap-account" data-provider={a.provider} data-status={a.status} data-account={a.id}>
      <header className="cap-card-head">
        <span className="cap-num" title={a.label}>{a.short}</span>
        <span className="cap-name ellipsis" title={[a.label, a.email].filter(Boolean).join(' · ')}>{a.label}</span>
        <span className={`cap-plan${a.planReported ? '' : ' unknown'}`} data-test="cap-plan" title={a.planReported ? `Plan, as ${a.provider === 'claude' ? 'Claude' : 'OpenAI'} reports it` : 'The provider hasn’t said which plan this is'}>{a.plan}</span>
        {canWeb && (
          <span className="cap-card-tools">
            <button type="button" className="cap-icon-btn" data-test="cap-open-web" title={`Open ${PROVIDER_SITE[a.provider] ?? 'the website'} as ${a.label}, in its own window`} aria-label={`Open ${PROVIDER_SITE[a.provider] ?? 'the website'} as ${a.label}`} onClick={() => actions!.openWeb!(a)}>
              ↗
            </button>
            {actions?.forgetWeb && (
              <button type="button" className="cap-icon-btn" aria-haspopup="menu" aria-expanded={menu} title="More" aria-label={`More for ${a.label}`} onClick={() => setMenu(!menu)}>
                ⋮
              </button>
            )}
            {menu && actions?.forgetWeb && (
              <span className="cap-menu" role="menu" onMouseLeave={() => !confirming && closeMenu()}>
                <button type="button" role="menuitem" onClick={() => (closeMenu(), actions.openWeb!(a))}>Open {PROVIDER_SITE[a.provider] ?? 'website'}</button>
                {!confirming ? (
                  <button type="button" role="menuitem" data-test="cap-forget-web" onClick={() => setConfirming(true)}>Sign out of its window and forget…</button>
                ) : (
                  <span className="cap-confirm" data-test="cap-forget-confirm">
                    <span>Sign {a.label}’s window out and forget its sign-in? Other accounts stay signed in.</span>
                    <label>
                      <input type="checkbox" checked={alsoVault} onChange={(e) => setAlsoVault(e.target.checked)} /> Also delete its saved login from the vault
                    </label>
                    <span className="cap-confirm-row">
                      <button type="button" className="danger" data-test="cap-forget-yes" onClick={() => (closeMenu(), actions.forgetWeb!(a, alsoVault))}>Sign out and forget</button>
                      <button type="button" onClick={closeMenu}>Keep</button>
                    </span>
                  </span>
                )}
              </span>
            )}
          </span>
        )}
      </header>
      <div className="cap-card-status">
        {a.inUse && <InUseBadge text={a.inUse} />}
        <StatusBadge account={a} />
      </div>
      {a.inUse && <div className="cap-card-line muted">{a.inUse}</div>}
      {a.signIn && (actions?.signIn ? actions.signIn(a) : <div className="cap-card-line warn" data-test="cap-signin">Sign in again in Settings › Accounts.</div>)}
      {a.signIn && a.limits.length > 0 && <div className="cap-card-line muted">Last known figures, from before the sign-in went:</div>}
      <div className="cap-limits">
        {a.limits.map((l) => <LimitRow key={l.key} limit={l} stale={a.stale} />)}
      </div>
      {a.noSessionLimit && <div className="cap-card-line muted" data-test="cap-no-session">No five-hour session limit</div>}
      {/* Unused one-off limit resets, as the provider reported them; "not known" when it didn't say. Shown only: nothing here uses one. */}
      {a.resets && (
        <div className={`cap-card-line cap-unused-resets${a.resets.count ? '' : ' muted'}`} data-test="cap-unused-resets" data-known={a.resets.count === undefined ? 'false' : 'true'} title={a.resets.title}>
          {a.resets.text}
        </div>
      )}
      {a.note && <div className="cap-card-line muted" data-test="cap-note">{a.note}</div>}
      {a.credits && <div className="cap-card-line" data-test="cap-credits" title="Provider credits: a balance, not part of the plan’s limits">{a.credits}</div>}
      {a.creditNote && <div className={`cap-card-line${a.creditStopped ? ' warn' : ' muted'}`} data-test="cap-credit-note">{a.creditNote}</div>}
      {a.creditGuard && <div className="cap-card-line muted" data-test="cap-credit-guard" title="Evani.App’s own guard on OpenAI credits for reviews and pictures. The optional floor and daily limit are in Settings › Usage & limits.">{a.creditGuard}</div>}
      {a.stale && a.checkedAt && <div className="cap-card-line muted" data-test="cap-updated">Updated {agoText(a.checkedAt, Date.now())}</div>}
    </article>
  )
}

// ---- One provider ----

const ProviderIcon = ({ provider }: { provider: string }) => (
  <span className={`cap-provider-icon p-${provider}`} aria-hidden="true">{provider === 'claude' ? '✳' : provider === 'openai' ? '◎' : '●'}</span>
)

export function ProviderSection({ summary: s, actions, children }: { summary: ProviderSummary; actions?: CapacityActions; children?: ReactNode }) {
  const [open, setOpen] = useState(true)
  return (
    <section className="cap-provider" data-test="cap-provider" data-provider={s.provider} data-available={s.counts.available} data-limited={s.counts.limited} data-at-limit={s.counts.atLimit}>
      <button type="button" className="cap-provider-head" aria-expanded={open} onClick={() => setOpen(!open)} title={open ? `Fold ${s.name}` : `Show ${s.name}`}>
        <ProviderIcon provider={s.provider} />
        <span className="cap-provider-name">{s.name}</span>
        <span className="cap-provider-line ellipsis" data-test="cap-provider-line" title={s.line}>{s.line}</span>
        <span className={open ? 'cap-chevron open' : 'cap-chevron'} aria-hidden="true">›</span>
      </button>
      {open && (
        <div className="cap-cards">
          {s.accounts.map((a) => <AccountCard key={a.id} account={a} actions={actions} />)}
          {children}
        </div>
      )}
    </section>
  )
}

// ---- The summary ----

function OverviewTiles({ view }: { view: CapacityView }) {
  const n = view.nextReset
  const c = view.counts
  return (
    <>
      <div className="cap-tile good" title="Accounts with room on every limit of their own, as Evani.App’s own account checks see them. A limit for one model, like Fable weekly, doesn’t take an account out of this count.">
        <span className="cap-tile-icon" aria-hidden="true">✓</span>
        <span className="cap-tile-body">
          <span className="cap-tile-big" data-test="cap-available">{c.available}/{c.total}</span>
          <span className="cap-tile-small">Accounts available</span>
        </span>
      </div>
      <div className={`cap-tile${c.atLimit ? ' bad' : c.limited ? ' warn' : ''}`}>
        <span className="cap-tile-icon" aria-hidden="true">!</span>
        <span className="cap-tile-body">
          <span className="cap-tile-big" data-test="cap-atlimit">{c.atLimit}</span>
          <span className="cap-tile-small" data-test="cap-limited-note">
            {c.atLimit === 1 ? 'Account at limit' : 'Accounts at limit'}
            {c.limited > 0 ? ` · ${c.limited} limited` : ''}
          </span>
        </span>
      </div>
      <div className="cap-tile" title={n ? `${n.accountLabel}: ${n.what}, ${n.title}` : 'No reset time reported'}>
        <span className="cap-tile-icon" aria-hidden="true">◷</span>
        <span className="cap-tile-body">
          <span className="cap-tile-small">Next reset</span>
          <span className="cap-tile-big" data-test="cap-next-reset">{n ? n.inText : '—'}</span>
          {n && <span className="cap-tile-small ellipsis">{n.accountLabel} · {n.what}</span>}
        </span>
      </div>
    </>
  )
}

export function UpcomingResets({ resets, limit = 8 }: { resets: UpcomingReset[]; limit?: number }) {
  const [all, setAll] = useState(false)
  const shown = all ? resets : resets.slice(0, limit)
  return (
    <section className="cap-side-card" data-test="cap-resets">
      <h3>Upcoming resets</h3>
      {!resets.length && <p className="muted">No reset times reported yet.</p>}
      <ul className="cap-resets">
        {shown.map((r) => (
          <li key={`${r.accountId}-${r.at}`} className={r.matters ? 'matters' : ''} title={`${r.accountLabel}: ${r.what} resets ${r.title}`}>
            <span className="cap-reset-when">{r.inText}</span>
            <span className="cap-reset-what">{r.accountLabel} — {r.what}</span>
          </li>
        ))}
      </ul>
      {resets.length > limit && (
        <button type="button" className="text-button cap-link" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `View all ${resets.length} reset times`}
        </button>
      )}
    </section>
  )
}

export function InUseCard({ view }: { view: CapacityView }) {
  return (
    <section className="cap-side-card" data-test="cap-allocation">
      <h3>Currently in use</h3>
      {view.inUse.length ? (
        view.inUse.map((a) => (
          <div key={a.id} className="cap-inuse-row">
            <span className="cap-num">{a.short}</span>
            <span className="cap-inuse-text">
              <strong className="ellipsis">{a.label} ({a.plan})</strong>
              <span className="muted">{a.inUse}</span>
            </span>
          </div>
        ))
      ) : (
        <p className="muted">Nothing is running right now.</p>
      )}
      <p className="muted small">Which account takes new work is decided by Evani.App’s account rules (Settings › Accounts); this only shows it.</p>
    </section>
  )
}

export function AvailabilityCard({ view }: { view: CapacityView }) {
  const c = view.counts
  const rows: Array<[string, number, string, string]> = [
    ['Available', c.available, 'Has room on every limit of its own; a limit for one model or nearly used up doesn’t count', 'good'],
    ['Limited', c.limited, 'A limit of its own is used up, or work is paused', 'warn'],
    ['At limit', c.atLimit, 'A limit that stops new work is fully used', 'bad'],
    ['Unknown', c.unknown, 'No recent enough reading to say', 'muted'],
    ['Signed out', c.offline, 'Needs signing in again', 'muted'],
    ['Pay per use', c.payPerUse, 'API keys: no plan limits', 'muted']
  ]
  return (
    <section className="cap-side-card" data-test="cap-availability">
      <h3>Account availability</h3>
      <ul className="cap-avail">
        {rows.filter(([, n], i) => n > 0 || i < 3).map(([name, n, why, tone]) => (
          <li key={name} data-test="cap-avail-row" data-name={name} data-count={n}>
            <span className={`cap-dot tone-${tone}`} aria-hidden="true" />
            <span>
              <strong>{name} ({n})</strong>
              <span className="muted">{why}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** What each account reports, from its own readings (never a plan table). */
export function ReportedLimitsCard({ view }: { view: CapacityView }) {
  const lines = view.accounts.filter((a) => a.limits.length || a.noSessionLimit)
  if (!lines.length) return null
  return (
    <section className="cap-side-card soft" data-test="cap-reported">
      <h3>What each account reports</h3>
      <ul className="cap-reported">
        {lines.map((a) => (
          <li key={a.id}>
            <strong>{a.label}</strong> ({a.plan}): {[...a.limits.map((l) => l.label), ...(a.noSessionLimit ? ['no five-hour limit'] : [])].join(' + ')}
          </li>
        ))}
      </ul>
      <p className="muted small">From each account’s latest reading, not from a plan table: plans with the same name can differ.</p>
    </section>
  )
}

export function EmptyAccounts() {
  return (
    <div className="cap-empty" data-test="cap-empty">
      No AI accounts are connected yet. Add one in Settings › Accounts.
    </div>
  )
}

// ---- The sidebar strip (UsageMeter.tsx feeds it) ----

/**
 * The sidebar's whole AI Capacity part: one line, "AI Capacity · 3/4 available" and a small mark per
 * account (its name and status on hover). One click on the line, or on the small ⤢ at its end, opens
 * the "AI Usage & Capacity" window (both are real buttons: Tab reaches them, Enter or Space presses them), where the
 * accounts, their limits, Evani Cloud credits and the All accounts AI reading estimate are. Nothing unfolds in the
 * sidebar (the owner, 2026-11-13: "instead of opening upwards and having all of the boxes in the left
 * column, I would just like it to open the pop-out window, the larger window, straight away").
 */
export function CapacityStrip({ view, onOpen }: { view: CapacityView; onOpen: () => void }) {
  const line = view.counts.total ? availabilityLine(view.counts) : view.headline
  const spoken = view.accounts.map((a) => `${a.label}: ${a.statusText}`).join(', ')
  const n = view.nextReset
  return (
    <div className="usage collapsed capacity-panel">
      <div className="cap-panel-head">
        <button
          type="button"
          className="usage-toggle cap-toggle"
          data-test="usage-toggle"
          data-tour="usage-toggle"
          aria-haspopup="dialog"
          aria-label={`AI Capacity. ${line}${spoken ? `. ${spoken}` : ''}. Press to open the AI Usage & Capacity window`}
          title={[line, n ? `Next reset ${n.inText} · ${n.accountLabel}` : '', 'Click to open AI Usage & Capacity (your work carries on)'].filter(Boolean).join('\n')}
          onClick={onOpen}
        >
          <span className="usage-toggle-label">AI Capacity</span>
          <span className="usage-folded cap-folded" data-test="usage-folded">
            <span className="cap-folded-count" data-test="cap-folded-count">{availableText(view.counts)}</span>
            {view.accounts.slice(0, 8).map((a) => (
              <span key={a.id} className={`cap-chip tone-${statusTone(a)}${a.inUse ? ' in-use' : ''}`} title={`${a.label}: ${a.statusText}${a.inUse ? ` · ${a.inUse}` : ''}`}>
                {a.short}
              </span>
            ))}
            {view.accounts.length > 8 && <span className="cap-chip tone-muted">+{view.accounts.length - 8}</span>}
          </span>
        </button>
        {/* The small expand icon at the end of the line stays (the owner, 2026-11-14): it opens the same window. */}
        <button type="button" className="cap-dash-btn" data-test="cap-open-dashboard" aria-haspopup="dialog" title="Open AI Usage & Capacity (your work carries on)" aria-label="Open the AI Usage & Capacity window" onClick={onOpen}>
          ⤢
        </button>
      </div>
    </div>
  )
}

// ---- The dashboard (CapacityDashboard.tsx feeds it) ----

export type CapacityFilter = 'all' | string

// cloud: Evani Cloud's credits and Buy credits, in their own box. costs: today's AI reading estimate across all
// accounts (CacheLine.tsx AllAccountsCostView), drawn as its own box beside it, never inside Evani Cloud's: none of
// it is taken from Evani credits (the owner, 2026-11-14).
export function CapacityDashboardBody({ view, actions, onRefresh, refreshing, now, cloud, google, costs, onClose }: { view: CapacityView; actions?: CapacityActions; onRefresh?: () => void; refreshing?: boolean; now: number; cloud?: ReactNode; google?: ReactNode; costs?: ReactNode; onClose?: () => void }) {
  const [filter, setFilter] = useState<CapacityFilter>('all')
  const providers = view.providers.filter((s) => filter === 'all' || s.provider === filter)
  const n = view.nextReset
  return (
    <div className="cap-dash" data-test="cap-dashboard">
      <header className="cap-dash-head">
        <div className="cap-dash-title">
          <h2>AI Usage &amp; Capacity</h2>
          <p className="muted">Your AI accounts, their limits and when more becomes available.</p>
        </div>
        {onClose && (
          <button type="button" className="icon-button" aria-label="Close the dashboard" title="Close (Esc). Your work carries on." data-test="cap-dashboard-close" onClick={onClose}>
            ✕
          </button>
        )}
      </header>
      <div className="cap-dash-tiles">
        <OverviewTiles view={view} />
      </div>
      <div className="cap-dash-bar">
        <div className="cap-pills" role="tablist" aria-label="Show accounts">
          <button type="button" role="tab" aria-selected={filter === 'all'} className={filter === 'all' ? 'cap-pill on' : 'cap-pill'} onClick={() => setFilter('all')}>
            All accounts ({view.accounts.length})
          </button>
          {view.providers.map((s) => (
            <button key={s.provider} type="button" role="tab" aria-selected={filter === s.provider} className={filter === s.provider ? 'cap-pill on' : 'cap-pill'} onClick={() => setFilter(s.provider)}>
              {s.name} ({s.total})
            </button>
          ))}
        </div>
        <span className="cap-dash-updated muted" data-test="cap-updated-at">
          {view.updatedAt ? `Updated ${agoText(view.updatedAt, now)}` : 'Not read yet'}
        </span>
        {onRefresh && (
          <button type="button" className="cap-refresh" data-test="cap-refresh" disabled={refreshing} onClick={onRefresh} title="Read the accounts’ usage again now (a reset you just used shows straight away)">
            ⟳ {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      </div>
      <div className="cap-dash-grid">
        <div className="cap-dash-main">
          {providers.map((s) => <ProviderSection key={s.provider} summary={s} actions={actions} />)}
          {!view.accounts.length && <EmptyAccounts />}
          {cloud && (filter === 'all' || filter === 'cloud') && (
            <section className="cap-provider cap-cloud" data-test="cap-cloud">
              <div className="cap-provider-head static">
                <span className="cap-provider-icon p-cloud" aria-hidden="true">☁</span>
                <span className="cap-provider-name">Evani Cloud</span>
                <span className="cap-provider-line muted ellipsis" title="Credits are kept apart from plan limits">Credits are kept apart from plan limits</span>
              </div>
              <div className="cap-cloud-body">{cloud}</div>
            </section>
          )}
          {/* Google (Gemini): its plan's 5-hour and weekly limits from Google's own tool (GoogleSetup.tsx GoogleUsage). */}
          {filter === 'all' && google}
          {filter === 'all' && costs}
        </div>
        <aside className="cap-dash-side">
          <UpcomingResets resets={view.resets} />
          <InUseCard view={view} />
          <AvailabilityCard view={view} />
          <ReportedLimitsCard view={view} />
        </aside>
      </div>
    </div>
  )
}
