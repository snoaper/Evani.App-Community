// Evani.Mail's small shared parts (MailPanel.tsx, MailMultiView.tsx): the pane splitter, a row's
// category chips, and the Categories box. Styled with Evani's own theme colours (mail.css).

import { useRef, useState } from 'react'
import { api, errorText } from '../util'
import Dictate from './Dictate'
import { CATEGORY_COLORS, MAX_CATEGORIES, type CategoryColor, type MailCategory } from '../../../shared/mailOrganize'

// A handle between two panes: drag it (pointer), or focus it and use the arrow keys (16 px a press).
// dir 'col': a vertical bar that changes a width; 'row': a horizontal bar that changes a height.
export function MailSplit({
  dir,
  value,
  min,
  max,
  onChange,
  label,
  test
}: {
  dir: 'col' | 'row'
  value: number
  min: number
  max: number
  onChange: (v: number) => void
  label: string
  test: string
}) {
  const start = useRef<{ at: number; value: number } | null>(null)
  const clamp = (v: number) => Math.round(Math.min(max, Math.max(min, v)))
  return (
    <div
      className={`mail-split ${dir}`}
      role="separator"
      aria-orientation={dir === 'col' ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      title={`${label} (drag, or use the arrow keys)`}
      tabIndex={0}
      data-test={test}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        start.current = { at: dir === 'col' ? e.clientX : e.clientY, value }
        e.currentTarget.setPointerCapture?.(e.pointerId)
      }}
      onPointerMove={(e) => {
        const s = start.current
        if (!s) return
        onChange(clamp(s.value + (dir === 'col' ? e.clientX : e.clientY) - s.at))
      }}
      onPointerUp={(e) => {
        start.current = null
        e.currentTarget.releasePointerCapture?.(e.pointerId)
      }}
      onPointerCancel={() => (start.current = null)}
      onKeyDown={(e) => {
        const less = dir === 'col' ? 'ArrowLeft' : 'ArrowUp'
        const more = dir === 'col' ? 'ArrowRight' : 'ArrowDown'
        if (e.key === less || e.key === more) {
          e.preventDefault()
          onChange(clamp(value + (e.key === more ? 16 : -16)))
        } else if (e.key === 'Home') onChange(min)
        else if (e.key === 'End') onChange(max)
      }}
    />
  )
}

// The category chips of a row (or the open email): its colour and name, shortened with "…".
export function CategoryChips({ ids, categories, max = 3 }: { ids: string[] | undefined; categories: MailCategory[] | undefined; max?: number }) {
  const list = (ids ?? []).map((id) => categories?.find((c) => c.id === id)).filter((c): c is MailCategory => !!c)
  if (!list.length) return null
  return (
    <span className="mail-cats" data-test="mail-cats">
      {list.slice(0, max).map((c) => (
        <span key={c.id} className={`mail-cat cat-${c.color}`} title={c.name} data-test="mail-cat">
          {c.name}
        </span>
      ))}
      {list.length > max && (
        <span className="mail-cat more" title={list.slice(max).map((c) => c.name).join(', ')}>
          +{list.length - max}
        </span>
      )}
    </span>
  )
}

export const COLOR_WORDS: Record<CategoryColor, string> = {
  red: 'Red',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  grey: 'Grey'
}

// Categories: rename, recolour, add or take away (taking one away takes it off its emails too).
export function CategoriesModal({
  projectId,
  accountId,
  address,
  categories,
  onClose,
  onSaved
}: {
  projectId: string
  accountId: string
  address: string
  categories: MailCategory[]
  onClose: () => void
  onSaved: (list: MailCategory[]) => void
}) {
  const [list, setList] = useState<MailCategory[]>(() => categories.map((c) => ({ ...c })))
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const set = (i: number, patch: Partial<MailCategory>) => setList((l) => l.map((c, n) => (n === i ? { ...c, ...patch } : c)))
  const save = async () => {
    setBusy(true)
    setProblem('')
    try {
      const clean = list.filter((c) => c.name.trim())
      onSaved(await api.mailSetCategories(projectId, accountId, clean))
      onClose()
    } catch (e) {
      setProblem(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <div className="modal mail-modal mail-cats-modal" role="dialog" aria-modal="true" data-test="mail-cats-modal" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && !busy && onClose()}>
        <h2>Categories</h2>
        <p className="muted small">Colour labels for {address}’s emails. They’re kept on this computer, so other mail apps don’t show them.</p>
        <div className="mail-cats-edit">
          {list.map((c, i) => (
            <div key={c.id} className="mail-cats-line" data-test="mail-cats-line">
              <span className={`mail-cat-dot cat-${c.color}`} aria-hidden="true" />
              <Dictate>
                <input value={c.name} maxLength={40} aria-label="Category name" onChange={(e) => set(i, { name: e.target.value })} data-test="mail-cats-name" />
              </Dictate>
              <select value={c.color} aria-label="Colour" onChange={(e) => set(i, { color: e.target.value as CategoryColor })}>
                {CATEGORY_COLORS.map((k) => (
                  <option key={k} value={k}>
                    {COLOR_WORDS[k]}
                  </option>
                ))}
              </select>
              <button type="button" className="icon-button small" title={`Take “${c.name}” away (and off its emails)`} onClick={() => setList((l) => l.filter((_, n) => n !== i))}>
                ×
              </button>
            </div>
          ))}
        </div>
        {list.length < MAX_CATEGORIES && (
          <button
            type="button"
            className="text-button"
            data-test="mail-cats-add"
            onClick={() => setList((l) => [...l, { id: `cat-${Date.now().toString(36)}`, name: 'New category', color: CATEGORY_COLORS[l.length % CATEGORY_COLORS.length] }])}
          >
            + Add a category
          </button>
        )}
        {problem && <div className="error-line">{problem}</div>}
        <div className="row end">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={busy} onClick={() => void save()} data-test="mail-cats-save">
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}
