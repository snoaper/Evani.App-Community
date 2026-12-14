// Making email HTML safe to show, and turning it into plain text (our own,
// no libraries). The reading pane shows the result in a locked-down frame (no
// scripts, its own origin, a strict content policy), so this is one of two
// layers:
//
//   sanitizeMailHtml  rebuilds the HTML from an allow-list of tags and
//                     attributes. Scripts, styles that load things, event
//                     handlers, forms, frames, objects, <base>, <meta>
//                     refreshes and javascript: links are dropped. Remote
//                     pictures (and tracking pixels) are held back unless the
//                     caller passes them in already downloaded (Load images).
//                     Links are pointed at a stand-in address the main process
//                     catches, so they open in your browser only after you say
//                     yes.
//   mailHtmlToText    what the orchestrator gets with Attach to chat: the
//                     words, links written out as text, hidden text dropped.
//
// No Electron here, so tests run it in Node (tests/mailHtml.test.mjs).

// ---- Entities ----

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„', bull: '•', middot: '·', euro: '€', pound: '£', yen: '¥', cent: '¢',
  sect: '§', para: '¶', deg: '°', plusmn: '±', times: '×', divide: '÷', laquo: '«', raquo: '»', shy: '­', zwnj: '‌', zwj: '‍',
  ensp: ' ', emsp: ' ', thinsp: ' ', iexcl: '¡', iquest: '¿', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  agrave: 'à', egrave: 'è', ograve: 'ò', auml: 'ä', euml: 'ë', iuml: 'ï', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  ccedil: 'ç', ntilde: 'ñ', acirc: 'â', ecirc: 'ê', ocirc: 'ô', aring: 'å', oslash: 'ø', aelig: 'æ', Eacute: 'É', rarr: '→', larr: '←', hearts: '♥'
}

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);?/g, (m, body: string) => {
    if (body[0] === '#') {
      const n = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '�'
      return String.fromCodePoint(n)
    }
    const v = NAMED[body]
    return v === undefined ? m : v
  })
}

const escText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escAttr = (s: string) => escText(s).replace(/"/g, '&quot;')

// ---- Tokens ----

export type HtmlToken =
  | { type: 'text'; text: string } // raw (entities not decoded yet)
  | { type: 'start'; name: string; attrs: [string, string][]; selfClosing: boolean } // attribute values decoded
  | { type: 'end'; name: string }

// Elements whose content is text up to their end tag.
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext'])

export function* tokenize(html: string): Generator<HtmlToken> {
  const s = String(html ?? '')
  let i = 0
  let textStart = 0
  const n = s.length
  while (i < n) {
    const lt = s.indexOf('<', i)
    if (lt < 0) break
    const next = s[lt + 1]
    if (!next || !/[A-Za-z/!?]/.test(next)) {
      i = lt + 1
      continue
    }
    if (lt > textStart) yield { type: 'text', text: s.slice(textStart, lt) }
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      textStart = i
      continue
    }
    if (next === '!' || next === '?') {
      const end = s.indexOf('>', lt)
      i = end < 0 ? n : end + 1
      textStart = i
      continue
    }
    if (next === '/') {
      const m = /^<\/([A-Za-z][^\s/>]*)[^>]*>?/.exec(s.slice(lt, lt + 300))
      if (m) {
        yield { type: 'end', name: m[1].toLowerCase() }
        i = lt + m[0].length
      } else {
        const end = s.indexOf('>', lt)
        i = end < 0 ? n : end + 1
      }
      textStart = i
      continue
    }
    // A start tag: name, then attributes.
    let j = lt + 1
    while (j < n && !/[\s/>]/.test(s[j])) j++
    const name = s.slice(lt + 1, j).toLowerCase()
    const attrs: [string, string][] = []
    let selfClosing = false
    while (j < n) {
      while (j < n && /\s/.test(s[j])) j++
      if (s[j] === '>') {
        j++
        break
      }
      if (s[j] === '/') {
        if (s[j + 1] === '>') {
          selfClosing = true
          j += 2
          break
        }
        j++
        continue
      }
      let k = j
      while (k < n && !/[\s=>]/.test(s[k]) && !(s[k] === '/' && s[k + 1] === '>')) k++
      const an = s.slice(j, k).toLowerCase()
      j = k
      while (j < n && /\s/.test(s[j])) j++
      let value = ''
      if (s[j] === '=') {
        j++
        while (j < n && /\s/.test(s[j])) j++
        const q = s[j]
        if (q === '"' || q === "'") {
          const end = s.indexOf(q, j + 1)
          value = s.slice(j + 1, end < 0 ? n : end)
          j = end < 0 ? n : end + 1
        } else {
          let k2 = j
          while (k2 < n && !/[\s>]/.test(s[k2])) k2++
          value = s.slice(j, k2)
          j = k2
        }
      }
      if (an && !attrs.some((a) => a[0] === an)) attrs.push([an, decodeEntities(value)])
      if (!an) j++
    }
    yield { type: 'start', name, attrs, selfClosing }
    i = j
    textStart = i
    if (RAW_TEXT.has(name) && !selfClosing) {
      const re = new RegExp(`</${name}[\\s>/]`, 'i')
      const rest = s.slice(i)
      const m = re.exec(rest)
      const endAt = m ? i + m.index : n
      if (endAt > i) yield { type: 'text', text: s.slice(i, endAt) }
      yield { type: 'end', name }
      const close = m ? s.indexOf('>', endAt) : -1
      i = close < 0 ? n : close + 1
      textStart = i
    }
  }
  if (textStart < n) yield { type: 'text', text: s.slice(textStart) }
}

// ---- What's allowed ----

const VOID = new Set(['br', 'hr', 'img', 'wbr', 'col', 'area', 'input', 'meta', 'link', 'base', 'source', 'track', 'embed', 'param', 'keygen'])

// Dropped together with everything inside them.
const DROP_WITH_CONTENT = new Set([
  'script', 'iframe', 'object', 'embed', 'applet', 'frame', 'frameset', 'noscript', 'noembed', 'noframes', 'template', 'svg', 'math',
  'title', 'select', 'textarea', 'button', 'audio', 'video', 'canvas', 'portal', 'xmp', 'plaintext', 'datalist', 'option', 'object'
])

const ALLOWED = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'big', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col',
  'colgroup', 'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'font', 'footer', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'pre', 'q', 's', 'samp', 'section', 'small',
  'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'tt', 'u', 'ul', 'var', 'wbr'
])

const ALLOWED_ATTRS = new Set([
  'align', 'valign', 'width', 'height', 'bgcolor', 'color', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'dir', 'lang',
  'title', 'alt', 'face', 'size', 'start', 'type', 'span', 'scope', 'headers', 'summary', 'nowrap', 'class', 'style', 'href', 'src', 'name',
  'cite', 'datetime', 'open', 'reversed', 'abbr', 'hspace', 'vspace'
])

// A URL's scheme once entities, spaces and control characters are gone ("jav&#x61;script:" → "javascript").
const schemeOf = (url: string): string => (url.replace(/[\x00-\x20 ​-‏﻿]+/g, '').match(/^([A-Za-z][A-Za-z0-9+.-]*):/)?.[1] ?? '').toLowerCase()

const SAFE_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i

// CSS that can't load anything or run anything.
export function sanitizeCss(css: string, cssUrl?: (url: string) => string | null): string {
  let s = String(css ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
  // Escapes ("\75 rl(") could spell url( or expression(: refuse anything with them.
  s = s.replace(/\\[0-9a-fA-F]{1,6}\s?/g, '').replace(/\\/g, '')
  s = s.replace(/@import[^;]*;?/gi, '').replace(/@font-face\s*\{[^}]*\}/gi, '')
  s = s.replace(/url\s*\(([^)]*)\)/gi, (_m, inner: string) => {
    const u = inner.trim().replace(/^['"]|['"]$/g, '')
    if (SAFE_DATA_IMAGE.test(u)) return `url("${u.replace(/"/g, '')}")`
    // mail safety: a picture from the internet goes through our own proxy (mailImageCore.ts)
    const via = cssUrl && /^https?:\/\//i.test(u) ? cssUrl(u) : null
    return via ? `url("${via.replace(/"/g, '')}")` : 'none'
  })
  s = s.replace(/expression\s*\(/gi, 'none(').replace(/behavior\s*:/gi, 'x-behavior:').replace(/-moz-binding/gi, 'x-binding').replace(/javascript\s*:/gi, '')
  s = s.replace(/position\s*:\s*fixed/gi, 'position:static')
  return s.replace(/<\/?\s*style/gi, '')
}

export interface SanitizeOptions {
  linkBase: string // links become linkBase + encodeURIComponent(url)
  images?: Map<string, string> // remote picture URL → a data: URL already downloaded (Load images)
  cid?: Map<string, string> // Content-ID → data: URL for pictures inside the message
  // mail safety (mailImageCore.ts): pictures are shown through our own proxy instead of being held back.
  picture?: (attrs: [string, string][], url: string) => string // the address to use for a picture on the internet (a blank one for a tracker)
  cssUrl?: (url: string) => string | null // the same for a CSS url(); null leaves it out
  cidUrl?: (contentId: string) => string | undefined // an address for a picture inside the message
  link?: (url: string) => string // a link's address, tracking tags cut
}

export interface SanitizeResult {
  html: string // the body's content, with the email's own <style> sheets first
  blocked: number // remote pictures held back
  remoteImages: string[] // their addresses (for Load images)
}

export function sanitizeMailHtml(input: string, opts: SanitizeOptions): SanitizeResult {
  let out = ''
  const styles: string[] = []
  const stack: string[] = []
  let skip: { name: string; depth: number } | null = null
  let inStyle = false
  let blocked = 0
  const remote: string[] = []
  for (const t of tokenize(input)) {
    if (skip) {
      if (t.type === 'start' && t.name === skip.name && !t.selfClosing && !VOID.has(t.name)) skip.depth++
      if (t.type === 'end' && t.name === skip.name && --skip.depth === 0) skip = null
      continue
    }
    if (inStyle) {
      if (t.type === 'text') styles.push(sanitizeCss(t.text, opts.cssUrl))
      if (t.type === 'end' && t.name === 'style') inStyle = false
      continue
    }
    if (t.type === 'text') {
      out += escText(decodeEntities(t.text))
      continue
    }
    if (t.type === 'start') {
      if (t.name === 'style') {
        if (!t.selfClosing) inStyle = true
        continue
      }
      if (DROP_WITH_CONTENT.has(t.name)) {
        if (!t.selfClosing && !VOID.has(t.name)) skip = { name: t.name, depth: 1 }
        continue
      }
      if (!ALLOWED.has(t.name)) continue // unknown or unwrapped (html, body, head, form, input, meta, base, link...): tag dropped, content kept
      let attrs = ''
      let altText = ''
      for (const [name, value] of t.attrs) {
        if (!ALLOWED_ATTRS.has(name)) continue // every on* handler, srcset, background, formaction, ...
        if (name === 'style') {
          const css = sanitizeCss(value, opts.cssUrl)
          if (css.trim()) attrs += ` style="${escAttr(css)}"`
          continue
        }
        if (name === 'href') {
          if (t.name !== 'a') continue
          const scheme = schemeOf(value)
          if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') {
            const shown = opts.link ? opts.link(value.trim()) : value.trim() // mail safety: tracking tags cut
            attrs += ` href="${escAttr(opts.linkBase + encodeURIComponent(shown))}" title="${escAttr(shown.slice(0, 500))}"`
          }
          continue
        }
        if (name === 'src') {
          if (t.name !== 'img') continue
          const v = value.trim()
          const scheme = schemeOf(v)
          if (SAFE_DATA_IMAGE.test(v)) attrs += ` src="${escAttr(v)}"`
          else if (scheme === 'cid') {
            const cidKey = v.slice(4).replace(/^<|>$/g, '')
            const data = opts.cidUrl?.(cidKey) ?? opts.cid?.get(cidKey)
            if (data) attrs += ` src="${escAttr(data)}"`
          } else if (scheme === 'http' || scheme === 'https') {
            const data = opts.images?.get(v)
            if (data && SAFE_DATA_IMAGE.test(data)) attrs += ` src="${escAttr(data)}"`
            else if (opts.picture) attrs += ` src="${escAttr(opts.picture(t.attrs, v))}"` // mail safety: through the proxy, or a blank for a tracker
            else {
              blocked++
              if (!remote.includes(v)) remote.push(v)
              attrs += ' data-blocked="1"'
            }
          }
          continue
        }
        if (name === 'title' && t.name === 'a') continue // the link's own address is its title
        if (name === 'alt') altText = value
        attrs += ` ${name}="${escAttr(value)}"`
      }
      void altText
      if (VOID.has(t.name) || t.selfClosing) {
        if (VOID.has(t.name)) out += `<${t.name}${attrs}>`
        else out += `<${t.name}${attrs}></${t.name}>`
        continue
      }
      out += `<${t.name}${attrs}>`
      stack.push(t.name)
      continue
    }
    // An end tag: close back to the matching open one, ignore strays.
    const at = stack.lastIndexOf(t.name)
    if (at < 0) continue
    while (stack.length > at) out += `</${stack.pop()}>`
  }
  while (stack.length) out += `</${stack.pop()}>`
  const sheet = styles.join('\n').trim()
  return { html: (sheet ? `<style>${sheet}</style>` : '') + out, blocked, remoteImages: remote }
}

// The whole page for the reading pane's frame: its own strict content policy
// (only pictures already inside the page, no scripts, nothing fetched), on a
// white sheet like a printed letter.
export function mailFrameDocument(bodyHtml: string, viaProxy = false): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    // mail safety: with the picture proxy, pictures may also come from mailimg: (our own address, answered by the main process)
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:${viaProxy ? ' mailimg:' : ''}; style-src 'unsafe-inline'; font-src data:; form-action 'none'">` +
    '<style>html{background:#fff}body{margin:14px 16px;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f1f1f;background:#fff;overflow-wrap:anywhere}' +
    'img{max-width:100%;height:auto}img[data-blocked]{display:inline-block;min-width:16px;min-height:16px;background:#eee;outline:1px dashed #bbb}' +
    'table{max-width:100%}pre{white-space:pre-wrap}a{color:#0b57d0}blockquote{margin:0 0 0 .8ex;border-left:2px solid #ccc;padding-left:1ex;color:#555}</style>' +
    `</head><body>${bodyHtml}</body></html>`
  )
}

// Plain text in a frame (no HTML version): escaped, kept as written.
export function textFrameBody(text: string): string {
  return `<pre style="font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;margin:0">${escText(text)}</pre>`
}

// ---- HTML to plain text ----

const BLOCK = new Set([
  'p', 'div', 'br', 'tr', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'hr', 'section', 'article', 'header',
  'footer', 'main', 'nav', 'aside', 'pre', 'address', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'center', 'tbody', 'thead', 'tfoot', 'caption', 'details', 'summary'
])

// Hidden on purpose (preheaders, tracking text, invisible prompts aimed at AI readers).
export function isHiddenStyle(style: string): boolean {
  const s = style.toLowerCase().replace(/\s+/g, '')
  return (
    /(^|;)display:none/.test(s) ||
    /(^|;)visibility:hidden/.test(s) ||
    /(^|;)opacity:0(\.0*)?(;|$)/.test(s) ||
    /(^|;)font-size:0(px|pt|em|rem|%)?(;|$)/.test(s) ||
    /(^|;)font-size:[01]px(;|$)/.test(s) ||
    /(^|;)mso-hide:all/.test(s) ||
    (/(^|;)max-height:0/.test(s) && /overflow:hidden/.test(s)) ||
    (/(^|;)height:0/.test(s) && /overflow:hidden/.test(s)) ||
    /(^|;)(width|height):0(px)?;.*(width|height):0(px)?(;|$)/.test(s)
  )
}

export function mailHtmlToText(input: string): string {
  let out = ''
  let skip: { name: string; depth: number } | null = null
  let pre = 0
  const links: { href: string; start: number }[] = []
  const drop = new Set([...DROP_WITH_CONTENT, 'style', 'head'])
  for (const t of tokenize(input)) {
    if (skip) {
      if (t.type === 'start' && t.name === skip.name && !t.selfClosing && !VOID.has(t.name)) skip.depth++
      if (t.type === 'end' && t.name === skip.name && --skip.depth === 0) skip = null
      continue
    }
    if (t.type === 'text') {
      let text = decodeEntities(t.text).replace(/[​-‍⁠﻿­͏]/g, '')
      if (!pre) text = text.replace(/[\s ]+/g, ' ')
      out += text
      continue
    }
    if (t.type === 'start') {
      const attr = (n: string) => t.attrs.find((a) => a[0] === n)?.[1] ?? ''
      if (drop.has(t.name) || t.attrs.some((a) => a[0] === 'hidden') || isHiddenStyle(attr('style'))) {
        if (!t.selfClosing && !VOID.has(t.name)) skip = { name: t.name, depth: 1 }
        continue
      }
      if (t.name === 'pre') pre++
      if (t.name === 'li') out += '\n- '
      else if (t.name === 'td' || t.name === 'th') out += ' '
      else if (t.name === 'hr') out += '\n----\n'
      else if (BLOCK.has(t.name)) out += '\n'
      if (t.name === 'img') {
        const alt = attr('alt').trim()
        if (alt) out += `[picture: ${alt}]`
      }
      if (t.name === 'a') {
        const href = attr('href').trim()
        const scheme = schemeOf(href)
        if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') links.push({ href, start: out.length })
        else links.push({ href: '', start: out.length })
      }
      continue
    }
    if (t.name === 'pre' && pre) pre--
    if (t.name === 'a') {
      const link = links.pop()
      if (link?.href) {
        const words = out.slice(link.start).trim()
        const shown = link.href.replace(/^mailto:/i, '')
        if (!words) out += shown
        else if (words !== shown && words !== link.href) out += ` (${link.href})`
      }
    } else if (BLOCK.has(t.name)) out += '\n'
  }
  return out
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, '').replace(/^[ \t]+/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
