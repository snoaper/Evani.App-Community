// Evani Remote's fifth pane (docs/remote.md): the Evani library. evani.app can't
// be shown inside another page (it forbids framing), so the phone draws the
// library itself from what the PC reads for it (evani.status, evani.library on
// the remote list: public items only, no sign-in details), and each item opens
// on evani.app in the phone's browser. Each item is a card like the website's:
// its preview picture (from the library server, when it has one) or a sticker
// drawing made from its id (the same idea as platform/site/art.js).

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { EvaniItem, EvaniStatus } from '../../../shared/evaniPlatform'
import { kindTitleOf } from '../../../../platform/protocol/catalog'
import CloudModelSetup from '../components/CloudModelSetup'
import { client } from './remoteApi'
import { IconFork } from './PhoneIcons'
import { api, errorText } from '../util'

type Kind = '' | 'biome' | 'asset'
const KINDS: { id: Kind; label: string }[] = [
  { id: '', label: 'All' },
  { id: 'biome', label: 'Playgrounds' },
  { id: 'asset', label: 'Assets' }
]

const SITE = 'https://evani.app'
const itemUrl = (id: string) => `${SITE}/items/${encodeURIComponent(id)}`
// ---- A sticker drawing for items without a picture (stable for each id) ----

function seeded(seed: string) {
  let h = 2166136261
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  const start = h >>> 0
  const next = () => {
    h ^= h << 13
    h ^= h >>> 17
    h ^= h << 5
    return ((h >>> 0) % 10000) / 10000
  }
  return { hue: start % 360, next }
}

function ridge(next: () => number, y: number, amp: number): string {
  const pts: [number, number][] = []
  for (let i = 0; i <= 9; i++) pts.push([(400 / 9) * i, y - next() * amp])
  let d = `M0 ${y}`
  for (let i = 0; i < pts.length - 1; i++) {
    const [x1, y1] = pts[i]
    const [x2, y2] = pts[i + 1]
    d += ` Q${x1.toFixed(1)} ${y1.toFixed(1)} ${((x1 + x2) / 2).toFixed(1)} ${((y1 + y2) / 2).toFixed(1)}`
  }
  return `${d} L400 ${y} L400 300 L0 300Z`
}

function Drawing({ item }: { item: EvaniItem }) {
  const { hue, next } = seeded(item.id)
  const id = `evart-${item.id.replace(/[^A-Za-z0-9_-]/g, '')}`
  const accent = `hsl(${(hue + 180) % 360} 90% 55%)`
  let shapes: ReactNode
  if (item.kind === 'biome') {
    shapes = (
      <>
        <circle cx={80 + next() * 240} cy={60 + next() * 50} r={22 + next() * 12} fill="#fff" />
        <path d={ridge(next, 200, 70)} fill="#fff" />
        <path d={ridge(next, 235, 60)} fill={accent} />
        <path d={ridge(next, 270, 45)} fill="#111" />
      </>
    )
  } else {
    const cx = 130 + next() * 140
    const cy = 130 + next() * 40
    shapes = (
      <>
        <ellipse cx={cx} cy={cy} rx={120} ry={38} fill="none" stroke="#fff" strokeWidth={8} transform={`rotate(${-25 + next() * 50} ${cx} ${cy})`} />
        <circle cx={cx} cy={cy} r={46} fill="#111" />
        <circle cx={cx - 14} cy={cy - 14} r={12} fill="#fff" opacity={0.85} />
        <ellipse cx={cx} cy={cy} rx={150} ry={52} fill="none" stroke={accent} strokeWidth={6} strokeDasharray="30 14" transform={`rotate(${20 + next() * 40} ${cx} ${cy})`} />
      </>
    )
  }
  return (
    <svg viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id} x1={0} y1={0} x2={0.4} y2={1}>
          <stop offset={0} stopColor={`hsl(${hue} 95% 60%)`} />
          <stop offset={1} stopColor={`hsl(${(hue + 50) % 360} 95% 62%)`} />
        </linearGradient>
      </defs>
      <rect width={400} height={300} fill={`url(#${id})`} />
      {shapes}
    </svg>
  )
}

// The picture if it has one (and it loads), else the drawing.
function Art({ item }: { item: EvaniItem }) {
  const [failed, setFailed] = useState(false)
  return (
    <span className="evani-item-art">
      {item.imageUrl && !failed ? <img src={item.imageUrl} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : <Drawing item={item} />}
    </span>
  )
}

const count = (n: unknown) => (typeof n === 'number' && n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(typeof n === 'number' ? n : 0))

export default function EvaniPane({ visible }: { visible: boolean }) {
  const [status, setStatus] = useState<Partial<EvaniStatus> | null>(null)
  const [items, setItems] = useState<EvaniItem[] | null>(null)
  const [error, setError] = useState('')
  const [walletOpen, setWalletOpen] = useState(false), [connection, setConnection] = useState(client.status())
  useEffect(() => client.onStatus(setConnection), [])
  const canPurchase = connection.kind === 'ready' && connection.scope === 'send'
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<Kind>('')
  const asked = useRef(0)

  useEffect(() => {
    if (!visible || status) return
    api
      .evaniStatus()
      .then((s) => setStatus((s as Partial<EvaniStatus>) ?? null))
      .catch(() => setStatus({ signedIn: false }))
  }, [visible, status])

  // The list: at once when the pane first shows, then a moment after typing stops.
  useEffect(() => {
    if (!visible && items) return
    const n = ++asked.current
    const t = setTimeout(
      () => {
        api
          .evaniLibrary({ q: query.trim(), ...(kind ? { kind } : {}) })
          .then((r) => {
            if (n !== asked.current) return
            const res = r as { ok: boolean; items?: EvaniItem[]; error?: string }
            if (res.ok) {
              setItems(res.items ?? [])
              setError('')
            } else setError(res.error || 'The Evani library can’t be reached.')
          })
          .catch((e) => n === asked.current && setError(errorText(e)))
      },
      items ? 300 : 0
    )
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, kind, visible])

  return (
    <div className="evani-pane" data-pane-body="evani">
      <header className="evani-pane-head">
        <a className="evani-wordmark" href={SITE} target="_blank" rel="noopener noreferrer">
          Evani<span>.app</span>
        </a>
        <span className="remote-spacer" />
        {status?.signedIn && status.handle ? (
          <span className="evani-handle" data-evani="handle">
            @{status.handle}
          </span>
        ) : status ? (
          <span className="evani-handle muted">Not signed in on the PC</span>
        ) : null}
      </header>
      <section className="evani-wallet-area" aria-label="Evani Cloud credits"><button type="button" className="ag-btn" aria-expanded={walletOpen} onClick={() => setWalletOpen(v => !v)}>Wallet & buy credits</button>{walletOpen && visible && <CloudModelSetup walletOnly purchaseDisabled={!canPurchase} creditDecimals={2} />}</section>
      <p className="evani-pane-lede muted">Playgrounds and assets people have shared. Tap one to open it on evani.app.</p>
      <div className="evani-pane-tools">
        <input type="search" inputMode="search" enterKeyHint="search" placeholder="Search the library" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search the Evani library" />
        <div className="evani-kinds" role="group" aria-label="Show">
          {KINDS.map((k) => (
            <button key={k.id || 'all'} type="button" className={kind === k.id ? 'on' : ''} aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>
              {k.label}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="evani-pane-note remote-error">{error}</p>}
      {!items && !error && <p className="evani-pane-note muted">Loading the library…</p>}
      {items && items.length === 0 && !error && <p className="evani-pane-note muted">Nothing matches that yet.</p>}
      {items && items.length > 0 && (
        <ul className="evani-items">
          {items.map((it) => (
            <li key={it.id}>
              <a className="evani-item" href={itemUrl(it.id)} target="_blank" rel="noopener noreferrer" data-kind={it.kind} data-picture={it.imageUrl ? 'image' : 'drawing'}>
                <Art item={it} />
                <span className="evani-item-stickers">
                  <span className="evani-item-kind">{kindTitleOf(it.kind, it.assetType, it.form)}</span>
                </span>
                <span className="evani-item-count" aria-label={`${count(it.downloads)} downloads`}>
                  ↓ {count(it.downloads)}
                </span>
                <span className="evani-item-info">
                  <span className="evani-item-title">{it.title}</span>
                  {it.summary && <span className="evani-item-summary">{it.summary}</span>}
                  <span className="evani-item-meta">
                    {it.creator?.handle ? `by @${it.creator.handle}` : ''}
                    {it.forks ? <span aria-label="forks"> · <IconFork /> {count(it.forks)}</span> : null}
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      <a className="evani-open-site" href={SITE} target="_blank" rel="noopener noreferrer">
        Open evani.app
      </a>
    </div>
  )
}
