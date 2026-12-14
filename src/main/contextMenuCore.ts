// What the main window's right-click menu holds (contextMenu.ts shows it).
// This is the Electron app's menu: the Mac app is still Electron (codemagic.yaml),
// so it is the Mac menu; the Windows Rust shell builds its own
// (rust-shell/shell/src/native/page_menu.rs), and this one keeps its labels
// and order. One path for every platform: macOS's two-finger click and
// Ctrl-click raise the same 'context-menu' event as a right-click.
// Pure: no Electron imports, so tests can load it.

export type MenuParams = {
  isEditable: boolean
  misspelledWord: string
  dictionarySuggestions: string[]
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean }
  /** Selected text under the click (Electron's params.selectionText). */
  selectionText?: string
  /** 'image' on a picture (Electron's params.mediaType). */
  mediaType?: string
  /** The picture has loaded pixels to copy (Electron's params.hasImageContents). */
  hasImageContents?: boolean
  /** The click was on the main page, not in a frame (a custom tab, an artifact, an email). */
  mainFrame?: boolean
  /** The chat message's full text under the click, from the page (contextTarget.ts). */
  message?: string
  /** The code editor (Monaco keeps its own menu), from the page. */
  editor?: boolean
}

export type MenuAction = 'suggestion' | 'addToDictionary' | 'cut' | 'copy' | 'paste' | 'selectAll' | 'copyMessage' | 'copyImage' | 'screenshot'

export type MenuEntry =
  | { kind: 'separator' }
  | { kind: 'item'; action: MenuAction; label: string; enabled: boolean; word?: string }

export const MAX_SUGGESTIONS = 5

// Empty means no menu at all (the code editor, or a frame with nothing to copy).
export function buildContextMenu(p: MenuParams): MenuEntry[] {
  const main = p.mainFrame !== false
  if (p.editor && main) return []
  const selected = !!(p.selectionText ?? '').trim()
  if (!p.isEditable) {
    const out: MenuEntry[] = []
    const image = p.mediaType === 'image'
    // A frame: Copy (and Copy image) at most, as the Windows menu has it.
    if (selected) out.push({ kind: 'item', action: 'copy', label: 'Copy', enabled: true })
    else if (main && p.message && p.message.trim()) out.push({ kind: 'item', action: 'copyMessage', label: 'Copy message', enabled: true })
    if (image) {
      out.push({ kind: 'separator' })
      out.push({ kind: 'item', action: 'copyImage', label: 'Copy image', enabled: p.hasImageContents !== false })
    }
    if (main) {
      out.push({ kind: 'separator' })
      out.push({ kind: 'item', action: 'screenshot', label: 'Screenshot', enabled: true })
    }
    return tidy(out)
  }
  const out: MenuEntry[] = []
  const word = (p.misspelledWord ?? '').trim()
  if (word) {
    const seen = new Set<string>()
    for (const s of p.dictionarySuggestions ?? []) {
      if (typeof s !== 'string' || !s || seen.has(s)) continue
      seen.add(s)
      out.push({ kind: 'item', action: 'suggestion', label: s, enabled: true, word: s })
      if (seen.size >= MAX_SUGGESTIONS) break
    }
    if (!seen.size) out.push({ kind: 'item', action: 'suggestion', label: 'No suggestions', enabled: false })
    out.push({ kind: 'separator' })
    out.push({ kind: 'item', action: 'addToDictionary', label: 'Add to dictionary', enabled: true, word })
    out.push({ kind: 'separator' })
  }
  const f = p.editFlags ?? { canCut: false, canCopy: false, canPaste: false, canSelectAll: false }
  out.push({ kind: 'item', action: 'cut', label: 'Cut', enabled: !!f.canCut })
  out.push({ kind: 'item', action: 'copy', label: 'Copy', enabled: !!f.canCopy })
  out.push({ kind: 'item', action: 'paste', label: 'Paste', enabled: !!f.canPaste })
  out.push({ kind: 'item', action: 'selectAll', label: 'Select all', enabled: !!f.canSelectAll })
  return out
}

// No separator first, last or twice in a row.
function tidy(items: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = []
  for (const it of items) {
    if (it.kind === 'separator' && (!out.length || out[out.length - 1].kind === 'separator')) continue
    out.push(it)
  }
  while (out.length && out[out.length - 1].kind === 'separator') out.pop()
  return out
}

/** The page's answer to window.__evaniContextTarget() (contextTarget.ts), or nothing. */
export function readPageTarget(v: unknown): { message?: string; editor: boolean } {
  if (!v || typeof v !== 'object') return { editor: false }
  const o = v as { zone?: unknown; message?: unknown }
  return { editor: o.zone === 'editor', message: typeof o.message === 'string' ? o.message : undefined }
}

export type Rect = { x: number; y: number; width: number; height: number }

/** A dragged area (page pixels) -> the area to capture (window pixels), inside the page; null if too small. */
export function captureRect(r: Rect | null | undefined, zoom: number, view: { width: number; height: number }): Rect | null {
  if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite)) return null
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const x = Math.max(0, Math.round(r.x * z))
  const y = Math.max(0, Math.round(r.y * z))
  const right = Math.min(view.width, Math.round((r.x + r.width) * z))
  const bottom = Math.min(view.height, Math.round((r.y + r.height) * z))
  const width = right - x
  const height = bottom - y
  return width >= 4 && height >= 4 ? { x, y, width, height } : null
}

// Screenshot: a drag-to-select layer over the page (Esc, a right-click or a
// tiny drag cancels). Resolves with the area in page pixels once the layer is
// gone and the page has painted without it, or null.
export const REGION_PICK_JS = `new Promise((done) => {
  const old = document.getElementById('evani-region-pick'); if (old) old.remove();
  const layer = document.createElement('div');
  layer.id = 'evani-region-pick';
  layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,.18);user-select:none';
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;display:none;border:2px solid #4c8dff;background:rgba(76,141,255,.12);pointer-events:none';
  const tip = document.createElement('div');
  tip.textContent = 'Drag to choose the area to copy. Esc cancels.';
  tip.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);padding:6px 12px;border-radius:6px;background:rgba(20,20,20,.85);color:#fff;font:13px system-ui,sans-serif;pointer-events:none';
  layer.append(box, tip);
  let start = null;
  const finish = (rect) => {
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', onBlur);
    layer.remove();
    requestAnimationFrame(() => requestAnimationFrame(() => done(rect)));
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); } };
  const onBlur = () => finish(null);
  const area = (e) => ({ x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY), width: Math.abs(e.clientX - start.x), height: Math.abs(e.clientY - start.y) });
  layer.addEventListener('contextmenu', (e) => { e.preventDefault(); finish(null); });
  layer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) { finish(null); return; }
    start = { x: e.clientX, y: e.clientY };
    try { layer.setPointerCapture(e.pointerId); } catch {}
  });
  layer.addEventListener('pointermove', (e) => {
    if (!start) return;
    const r = area(e);
    Object.assign(box.style, { display: 'block', left: r.x + 'px', top: r.y + 'px', width: r.width + 'px', height: r.height + 'px' });
  });
  layer.addEventListener('pointerup', (e) => {
    if (!start) return;
    const r = area(e);
    finish(r.width >= 4 && r.height >= 4 ? r : null);
  });
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', onBlur);
  document.body.appendChild(layer);
})`

// Spell-check languages: the system's, else English (UK, then US), among those supported.
export function pickSpellLanguages(system: string[], available: string[]): string[] {
  const has = new Set(available)
  const chosen = system.filter((l) => has.has(l))
  if (chosen.length) return chosen
  const en = ['en-GB', 'en-US'].filter((l) => has.has(l))
  return en.length ? en.slice(0, 1) : []
}
