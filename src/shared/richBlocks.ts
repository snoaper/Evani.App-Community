// Richer replies in the chat: what kind of block a code fence is, and the safe forms
// the window shows it in (components/RichBlocks.tsx). Plain helpers, no Electron or
// DOM, so tests/richBlocks.test.mjs runs them in Node.
//
// Nothing a model writes ever runs here:
//   - code is only coloured as text (highlight.js makes spans, never runs it);
//   - a Mermaid diagram is drawn by the Mermaid library in its 'strict' mode, and the
//     drawing is then shown as a picture (an <img>, where nothing can run) as well;
//   - an SVG is shown only as <img src="data:image/svg+xml,…">, never put into the page.

export type FenceKind = 'mermaid' | 'svg' | 'code'

// "language-ts" -> "ts"; '' when there is none.
export function languageOf(className: string | undefined): string {
  const m = /(?:^|\s)language-([^\s]+)/.exec(className ?? '')
  return m ? m[1].toLowerCase() : ''
}

export function fenceKindOf(lang: string): FenceKind {
  const l = lang.trim().toLowerCase()
  if (l === 'mermaid') return 'mermaid'
  if (l === 'svg') return 'svg'
  return 'code'
}

// ---- SVG as a picture ----

export const MAX_SVG_CHARS = 400_000

const SVG_NS = 'http://www.w3.org/2000/svg'

// The part before the <svg> tag may only be an XML line, comments or a doctype.
const SVG_START = /^\s*(?:<\?xml[^>]*\?>\s*|<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*(<svg\b[^>]*>)/i

// A picture's source, ready for an <img>, or null when it isn't one worth showing. The
// root must be <svg> and it needs its namespace (an <img> draws nothing without it).
export function cleanSvg(source: string): string | null {
  if (typeof source !== 'string' || source.length > MAX_SVG_CHARS) return null
  const m = SVG_START.exec(source)
  if (!m) return null
  if (!/<\/svg\s*>\s*$/i.test(source)) return null // unfinished (still being written)
  let text = source.trim()
  if (!/\bxmlns\s*=/.test(m[1])) text = text.replace(/<svg\b/i, `<svg xmlns="${SVG_NS}"`)
  return text
}

// "data:image/svg+xml;charset=utf-8,…" for the <img>, or null.
export function svgDataUrl(source: string): string | null {
  const text = cleanSvg(source)
  return text === null ? null : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`
}

// A size for the picture so it doesn't collapse in an <img>: from width/height, else the viewBox.
export function svgSize(svg: string): { width: number; height: number } | null {
  const tag = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? ''
  const attr = (name: string): number | null => {
    const m = new RegExp(`\\s${name}\\s*=\\s*["']\\s*([0-9.]+)\\s*(?:px)?\\s*["']`, 'i').exec(tag)
    const n = m ? parseFloat(m[1]) : NaN
    return Number.isFinite(n) && n > 0 ? n : null
  }
  const vb = /\sviewBox\s*=\s*["']\s*(-?[0-9.]+)[\s,]+(-?[0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i.exec(tag)
  const vw = vb ? parseFloat(vb[3]) : NaN
  const vh = vb ? parseFloat(vb[4]) : NaN
  const w = attr('width')
  const h = attr('height')
  if (w && h) return { width: w, height: h }
  if (vw > 0 && vh > 0) {
    if (w) return { width: w, height: (w * vh) / vw }
    if (h) return { width: (h * vw) / vh, height: h }
    return { width: vw, height: vh }
  }
  return null
}

// ---- Raw SVG in a reply ----

// A reply that pastes <svg>…</svg> outside any code fence would show nothing (raw HTML is
// never drawn). Turn each such block into an ```svg fence so it is shown as a picture.
// Text inside code fences is left alone.
export function liftRawSvg(text: string): string {
  if (!/<svg\b/i.test(text)) return text
  const lines = text.split('\n')
  const out: string[] = []
  let fence: string | null = null // the opening marker of the code fence we're in
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (f) {
      if (fence === null) fence = f[1]
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s{0,3}[`~]+\s*$/.test(line)) fence = null
      out.push(line)
      continue
    }
    if (fence === null && /^\s{0,3}<svg\b/i.test(line)) {
      // Gather up to the line holding </svg>.
      let j = i
      let found = /<\/svg\s*>/i.test(lines[j])
      while (!found && j + 1 < lines.length) {
        j++
        found = /<\/svg\s*>/i.test(lines[j])
      }
      if (found) {
        const block = lines.slice(i, j + 1).join('\n')
        const end = block.search(/<\/svg\s*>/i)
        const closeLen = /<\/svg\s*>/i.exec(block.slice(end))![0].length
        const svg = block.slice(0, end + closeLen)
        const rest = block.slice(end + closeLen).trim()
        out.push('', '````svg', svg.trim(), '````', '')
        if (rest) out.push(rest)
        i = j
        continue
      }
    }
    out.push(line)
  }
  return out.join('\n')
}

// ---- Mermaid ----

export type SiteTheme = 'dark' | 'light'

export const MERMAID_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'

// Mermaid always runs strict: its own sanitising, no clickable script links, no HTML in labels.
export function mermaidConfig(theme: SiteTheme): Record<string, unknown> {
  const dark = theme === 'dark'
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'base',
    // Spelled out: a picture can't inherit the window's font.
    fontFamily: MERMAID_FONT,
    themeVariables: dark
      ? {
          darkMode: true,
          background: '#181818',
          primaryColor: '#1f3a5a',
          primaryTextColor: '#f2f2f2',
          primaryBorderColor: '#339cff',
          secondaryColor: '#2b2b2b',
          tertiaryColor: '#242424',
          lineColor: '#9b9b9b',
          textColor: '#e6e6e6',
          noteBkgColor: '#33301f',
          noteTextColor: '#f2f2f2',
          noteBorderColor: '#8a7a2e',
          mainBkg: '#1f3a5a',
          nodeBorder: '#339cff',
          clusterBkg: '#202020',
          clusterBorder: '#3a3a3a',
          edgeLabelBackground: '#181818',
          actorBkg: '#1f3a5a',
          actorBorder: '#339cff',
          actorTextColor: '#f2f2f2',
          signalColor: '#cfcfcf',
          signalTextColor: '#e6e6e6'
        }
      : {
          darkMode: false,
          background: '#ffffff',
          primaryColor: '#e3f0ff',
          primaryTextColor: '#1a1a1a',
          primaryBorderColor: '#1a73d9',
          secondaryColor: '#f1f1f1',
          tertiaryColor: '#f7f7f7',
          lineColor: '#5a5a5a',
          textColor: '#1a1a1a',
          noteBkgColor: '#fff6d6',
          noteTextColor: '#1a1a1a',
          noteBorderColor: '#c9a93a',
          mainBkg: '#e3f0ff',
          nodeBorder: '#1a73d9',
          clusterBkg: '#f4f4f4',
          clusterBorder: '#cfcfcf',
          edgeLabelBackground: '#ffffff',
          actorBkg: '#e3f0ff',
          actorBorder: '#1a73d9',
          actorTextColor: '#1a1a1a',
          signalColor: '#3a3a3a',
          signalTextColor: '#1a1a1a'
        }
  }
}

export const MAX_MERMAID_CHARS = 20_000

// A diagram's source worth drawing: some text, not a huge one. Returns it trimmed, or null.
export function mermaidSourceOf(code: string): string | null {
  const t = code.replace(/\n$/, '').trim()
  return t && t.length <= MAX_MERMAID_CHARS ? t : null
}

// ---- Code ----

// Longest code coloured; more is shown plain (colouring a huge paste would freeze the window).
export const MAX_HIGHLIGHT_CHARS = 60_000

// The names a fence may use, mapped to the language the highlighter knows. Others are shown plain.
export const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', javascript: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', typescript: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json',
  sh: 'bash', bash: 'bash', zsh: 'bash', shell: 'bash', console: 'bash',
  ps1: 'powershell', powershell: 'powershell', pwsh: 'powershell',
  bat: 'dos', cmd: 'dos', batch: 'dos',
  py: 'python', python: 'python',
  css: 'css', scss: 'scss',
  html: 'xml', xml: 'xml', svg: 'xml', htm: 'xml', xhtml: 'xml',
  md: 'markdown', markdown: 'markdown',
  yml: 'yaml', yaml: 'yaml',
  sql: 'sql',
  diff: 'diff', patch: 'diff',
  rs: 'rust', rust: 'rust',
  go: 'go', golang: 'go',
  java: 'java',
  kt: 'kotlin', kotlin: 'kotlin',
  swift: 'swift',
  c: 'c', h: 'c',
  cpp: 'cpp', 'c++': 'cpp', cc: 'cpp', hpp: 'cpp',
  cs: 'csharp', csharp: 'csharp',
  php: 'php',
  rb: 'ruby', ruby: 'ruby',
  toml: 'ini', ini: 'ini',
  dockerfile: 'dockerfile', docker: 'dockerfile',
  lua: 'lua',
  graphql: 'graphql', gql: 'graphql'
}

export const highlightLanguageOf = (lang: string): string | null => LANGUAGE_ALIASES[lang.trim().toLowerCase()] ?? null

// What to call the block in its header: "TypeScript", "Bash", or nothing for plain text.
const NICE: Record<string, string> = {
  javascript: 'JavaScript', typescript: 'TypeScript', json: 'JSON', bash: 'Bash', powershell: 'PowerShell', dos: 'Batch', python: 'Python',
  css: 'CSS', scss: 'SCSS', xml: 'HTML', markdown: 'Markdown', yaml: 'YAML', sql: 'SQL', diff: 'Diff', rust: 'Rust', go: 'Go', java: 'Java',
  kotlin: 'Kotlin', swift: 'Swift', c: 'C', cpp: 'C++', csharp: 'C#', php: 'PHP', ruby: 'Ruby', ini: 'Config', dockerfile: 'Dockerfile',
  lua: 'Lua', graphql: 'GraphQL'
}

export function languageLabel(lang: string): string {
  const known = highlightLanguageOf(lang)
  if (known) return NICE[known] ?? known
  const t = lang.trim()
  return t && t.length <= 20 && /^[\w+#.-]+$/.test(t) ? t : ''
}

// ---- Coloured code as plain pieces ----

// highlight.js answers with text holding <span class="hljs-…"> pieces. Rather than put that
// text into the page as HTML, read it back into pieces the window draws as ordinary elements.
export type CodePiece = string | { cls: string; kids: CodePiece[] }

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'", '&#39;': "'" }
const unescapeEntities = (s: string): string => s.replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, (e) => ENTITIES[e])

export function parseHighlighted(html: string): CodePiece[] {
  const root: CodePiece[] = []
  const stack: CodePiece[][] = [root]
  const tag = /<span class="([^"]*)">|<\/span>/g
  let last = 0
  for (const m of html.matchAll(tag)) {
    if (m.index! > last) stack[stack.length - 1].push(unescapeEntities(html.slice(last, m.index)))
    if (m[0] === '</span>') {
      if (stack.length > 1) stack.pop()
    } else {
      const kids: CodePiece[] = []
      // Only highlight.js's own class names are kept.
      const cls = m[1].split(/\s+/).filter((c) => /^hljs-[\w-]+$/.test(c) || /^language-[\w-]+$/.test(c)).join(' ')
      stack[stack.length - 1].push({ cls, kids })
      stack.push(kids)
    }
    last = m.index! + m[0].length
  }
  if (last < html.length) stack[stack.length - 1].push(unescapeEntities(html.slice(last)))
  return root
}

// The text of the pieces, back together (what Copy puts on the clipboard comes from the source, but tests use this).
export const textOfPieces = (pieces: CodePiece[]): string => pieces.map((p) => (typeof p === 'string' ? p : textOfPieces(p.kids))).join('')
