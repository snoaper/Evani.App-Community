// CSS selectors for marks in the Browser tab (see shared/browser.ts): a short,
// stable way to point at the element you marked, so the orchestrator can find
// it in the code. In order of preference:
//
//   #id                     a unique id that doesn't look generated
//   [data-testid="…"]       test ids (data-testid, data-test, data-cy, data-qa…)
//   button[aria-label="…"]  an accessible label
//   input[name="…"]         a form field's name
//   main > ul > li:nth-of-type(3)   the shortest unique path, starting from the
//                           nearest ancestor with a stable id or test id if any
//
// Works on real DOM elements in the page and on plain mock trees in tests:
// `picksOut(selector, node)` says whether a selector matches exactly that one node.

export interface SelectorNode {
  tagName: string
  id: string
  getAttribute(name: string): string | null
  parentElement: SelectorNode | null
  children: ArrayLike<SelectorNode>
}

export type PicksOut = (selector: string, node: SelectorNode) => boolean

export const TEST_ID_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa']
const NAMED = new Set(['input', 'select', 'textarea', 'button', 'form', 'iframe', 'object', 'fieldset', 'output', 'meta'])
const MAX_ATTR = 100

// CSSOM "serialize an identifier" (CSS.escape), so ids with odd characters still work.
export function cssEscape(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    const ch = value.charAt(i)
    if (c === 0) out += '�'
    else if ((c >= 0x1 && c <= 0x1f) || c === 0x7f || (i === 0 && c >= 0x30 && c <= 0x39) || (i === 1 && c >= 0x30 && c <= 0x39 && value.charCodeAt(0) === 0x2d)) {
      out += `\\${c.toString(16)} `
    } else if (i === 0 && c === 0x2d && value.length === 1) out += '\\-'
    else if (c >= 0x80 || c === 0x2d || c === 0x5f || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) out += ch
    else out += `\\${ch}`
  }
  return out
}

// A quoted CSS string for an attribute value.
export function cssString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ').replace(/\r/g, '\\d ')}"`
}

// Ids frameworks generate (React's :r1:, Radix, MUI, Ember, long numbers or
// hashes) change between builds or page loads, so they're no use to find the element later.
export function isStableId(id: string): boolean {
  if (!id || id.length > 64 || /\s/.test(id)) return false
  if (/^\d/.test(id) || /\d{4,}/.test(id)) return false
  if (/^(?::|r:|radix-|headlessui-|mui-|react-|ember\d|ext-gen|yui_|uid-|__|ng-|jsx-|css-|sc-|tw-|svelte-|v-|el-id-|rc_|rc-tabs-)/i.test(id)) return false
  if (/[0-9a-f]{8,}/i.test(id) && /\d/.test(id)) return false
  if (id.length >= 10 && /^[a-z0-9_-]+$/i.test(id) && /\d/.test(id) && /[a-z]/i.test(id) && !/[_-]/.test(id)) return false
  return true
}

// HTML elements' tagName is upper case (and CSS matches them in any case); SVG's
// keep their own case (foreignObject), which CSS needs as written.
export const tagOf = (node: SelectorNode): string => (node.tagName === node.tagName.toUpperCase() ? node.tagName.toLowerCase() : node.tagName)

function attrSelector(name: string, value: string): string {
  return `[${name}=${cssString(value)}]`
}

// An ancestor that can start a path on its own: a stable unique id or test id.
function anchorOf(node: SelectorNode, picksOut: PicksOut): string | null {
  if (node.id && isStableId(node.id)) {
    const s = `#${cssEscape(node.id)}`
    if (picksOut(s, node)) return s
  }
  for (const attr of TEST_ID_ATTRS) {
    const v = node.getAttribute(attr)
    if (v && v.length <= MAX_ATTR) {
      const s = attrSelector(attr, v)
      if (picksOut(s, node)) return s
    }
  }
  return null
}

function segmentOf(node: SelectorNode): string {
  const tag = tagOf(node)
  const parent = node.parentElement
  if (!parent) return tag
  const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName)
  return same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag
}

export function buildSelector(el: SelectorNode, picksOut: PicksOut): string {
  const tag = tagOf(el)
  const isUnique = (s: string) => picksOut(s, el)
  const own = anchorOf(el, picksOut)
  if (own) return own
  for (const attr of TEST_ID_ATTRS) {
    const v = el.getAttribute(attr)
    if (v && v.length <= MAX_ATTR) {
      const s = `${tag}${attrSelector(attr, v)}`
      if (isUnique(s)) return s
    }
  }
  const label = el.getAttribute('aria-label')
  if (label && label.length <= MAX_ATTR) {
    const s = `${tag}${attrSelector('aria-label', label)}`
    if (isUnique(s)) return s
  }
  const name = el.getAttribute('name')
  if (name && name.length <= MAX_ATTR && NAMED.has(tag)) {
    const s = `${tag}${attrSelector('name', name)}`
    if (isUnique(s)) return s
  }

  // The path up to <body>, or to the nearest ancestor that can start one.
  const segments: string[] = []
  let node: SelectorNode | null = el
  while (node) {
    const t = tagOf(node)
    if (node !== el) {
      const anchor = anchorOf(node, picksOut)
      if (anchor) {
        segments.unshift(anchor)
        break
      }
    }
    if (t === 'html' || t === 'body' || t === 'head') {
      segments.unshift(t)
      break
    }
    segments.unshift(segmentOf(node))
    node = node.parentElement
  }
  // The shortest unique tail of that path.
  for (let k = 1; k <= segments.length; k++) {
    const s = segments.slice(-k).join(' > ')
    if (isUnique(s)) return s
  }
  return segments.join(' > ')
}

// A short label for the element under the pointer: tag, id and first class.
export function describeElement(el: SelectorNode): string {
  const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0]
  return `${tagOf(el)}${el.id ? `#${el.id}` : ''}${cls ? `.${cls}` : ''}`.slice(0, 80)
}
