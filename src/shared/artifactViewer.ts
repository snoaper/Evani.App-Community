// The locked-down artifact viewer (docs/claude-plugins-and-artifacts.md, item 4):
// web pages and React components a model wrote, shown inside Evani.App in a frame
// that has no internet, no logins, no storage and no way out.
//
// This file holds what both sides need and can test in Node:
//   - which HTML pages and React components a reply contains (its Open buttons);
//   - the one narrow message channel from the frame (size and errors only),
//     checked here before the window believes a word of it;
//   - the plain words the viewer shows.
// The origin, its Content-Security-Policy and the React bundling live in
// src/main/artifactViewerCore.ts.

export const ARTIFACT_SCHEME = 'vibedeck-artifact'

export type ArtifactViewKind = 'html' | 'react'

// What to show: a page an agent wrote (a file in the project), or code from a reply.
export type ArtifactViewRequest =
  | { projectId: string; path: string; title?: string; worker?: string } // worker: a helper's page (its kept copy once it is gone)
  | { source: string; kind: ArtifactViewKind; title?: string }

export type ArtifactViewResult =
  | { ok: true; url: string; channel: string; kind: ArtifactViewKind; title: string; canBrowser: boolean }
  | { ok: false; title: string; message: string; detail?: string }

export const MAX_ARTIFACT_SOURCE = 2 * 1024 * 1024

export const isArtifactUrl = (url: unknown): boolean => typeof url === 'string' && url.toLowerCase().startsWith(`${ARTIFACT_SCHEME}://`)

// ---- Artifacts in a reply ----

export interface ReplyArtifact {
  key: string
  kind: ArtifactViewKind
  title: string
  source: string
}

const HTML_LANGS = new Set(['html', 'htm', 'xhtml'])
const REACT_LANGS = new Set(['jsx', 'tsx', 'react', 'js', 'javascript', 'ts', 'typescript'])
const MAX_PER_REPLY = 6

// A short, stable key for the same code (djb2).
function hashOf(text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

// A whole component: it has a default export and draws something.
export function looksLikeReactComponent(code: string): boolean {
  if (!/\bexport\s+default\b/.test(code)) return false
  return /\bfrom\s+['"]react['"]/.test(code) || /<[A-Z][\w.]*[\s/>]|<(?:div|main|section|svg|button|span|h[1-6]|p|ul|form|canvas)\b/.test(code)
}

// A page (or a fragment worth showing): real markup, not one tag in passing.
export function looksLikeHtmlPage(code: string): boolean {
  if (code.trim().length < 40) return false
  return /<!doctype html|<html[\s>]|<body[\s>]/i.test(code) || (/<(?:div|main|section|svg|canvas|h1|table|style|script)\b/i.test(code) && /<\/\w+>/.test(code))
}

function titleOf(kind: ArtifactViewKind, code: string): string {
  if (kind === 'html') {
    const t = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(code)?.[1]?.trim()
    return t || 'Web page'
  }
  const name = /\bexport\s+default\s+(?:function\s+|class\s+)?([A-Z][\w]{0,60})/.exec(code)?.[1]
  return name ? name.replace(/([a-z])([A-Z])/g, '$1 $2') : 'React component'
}

const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag)?.[1]

// The HTML pages and React components in a reply, in the order they come:
// fenced code blocks (```html, ```jsx ...) and Claude.ai's own <antArtifact> tags.
export function artifactsInReply(text: string): ReplyArtifact[] {
  if (!text || text.length > 4 * MAX_ARTIFACT_SOURCE) return []
  const found: { at: number; a: ReplyArtifact }[] = []
  const add = (at: number, kind: ArtifactViewKind, code: string, title?: string) => {
    if (!code.trim() || code.length > MAX_ARTIFACT_SOURCE) return
    const key = `${kind}:${hashOf(code)}`
    if (found.some((f) => f.a.key === key)) return
    found.push({ at, a: { key, kind, title: (title?.trim() || titleOf(kind, code)).slice(0, 80), source: code } })
  }
  // <antArtifact identifier="x" type="application/vnd.ant.react" title="Chart">...</antArtifact>
  const taken: [number, number][] = []
  for (const m of text.matchAll(/<antArtifact\b([^>]*)>([\s\S]*?)<\/antArtifact>/g)) {
    const type = attr(m[1], 'type') ?? ''
    const kind: ArtifactViewKind | null = type === 'text/html' ? 'html' : type === 'application/vnd.ant.react' ? 'react' : null
    taken.push([m.index!, m.index! + m[0].length])
    if (!kind) continue
    // The body may itself be fenced.
    const body = m[2].replace(/^\s*```[\w-]*\s*\n/, '').replace(/\n\s*```\s*$/, '')
    add(m.index!, kind, body.trim(), attr(m[1], 'title'))
  }
  const inside = (at: number) => taken.some(([a, b]) => at >= a && at < b)
  for (const m of text.matchAll(/^([ \t]{0,3})(`{3,}|~{3,})[ \t]*([\w+#.-]*)[^\n]*\n([\s\S]*?)\n[ \t]{0,3}\2[ \t]*$/gm)) {
    if (inside(m.index!)) continue
    const lang = m[3].toLowerCase()
    const code = m[4]
    if (HTML_LANGS.has(lang) && looksLikeHtmlPage(code)) add(m.index!, 'html', code)
    else if (REACT_LANGS.has(lang) && looksLikeReactComponent(code)) add(m.index!, 'react', code)
  }
  return found
    .sort((x, y) => x.at - y.at)
    .slice(0, MAX_PER_REPLY)
    .map((f) => f.a)
}

// ---- The frame's one message channel ----
//
// The frame may only say: it's ready, how tall its page is, that something went
// wrong, or that it tried to reach something it isn't allowed to. Anything else,
// from any other window, or without this view's channel id, is ignored. The
// window never sends anything back.

export const BRIDGE_KEY = 'vibedeckArtifact'

export type BridgeMessage =
  | { type: 'ready' }
  | { type: 'size'; height: number }
  | { type: 'error'; message: string }
  | { type: 'blocked'; what: string }

const MAX_TEXT = 300

// Printable text only, one line, clipped.
export function plainText(raw: unknown, max = MAX_TEXT): string {
  if (typeof raw !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const t = raw.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]+/g, ' ').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

// What a blocked address was: just its host, or the kind of thing.
export function blockedWhat(raw: unknown): string {
  const t = plainText(raw, 200)
  if (!t) return ''
  try {
    const u = new URL(t)
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') return u.host
    return u.protocol.replace(/:$/, '')
  } catch {
    return t.length > 60 ? `${t.slice(0, 59)}…` : t
  }
}

export function readBridgeMessage(data: unknown, channel: string): BridgeMessage | null {
  if (!channel || !data || typeof data !== 'object' || Array.isArray(data)) return null
  const d = data as Record<string, unknown>
  if (d[BRIDGE_KEY] !== channel) return null
  switch (d.type) {
    case 'ready':
      return { type: 'ready' }
    case 'size': {
      const h = d.height
      if (typeof h !== 'number' || !Number.isFinite(h) || h < 0) return null
      return { type: 'size', height: Math.min(Math.round(h), 100_000) }
    }
    case 'error': {
      const message = plainText(d.message)
      return message ? { type: 'error', message } : null
    }
    case 'blocked': {
      const what = blockedWhat(d.what)
      return what ? { type: 'blocked', what } : null
    }
    default:
      return null
  }
}

// ---- Words ----

export const VIEWER_WORDS = {
  notAComponent: 'This code has no component to show. A React component needs an "export default".',
  compileFailed: "This component has a mistake in it, so it can't be shown.",
  badImport: (names: string[], allowed: string[]) =>
    `This component uses ${names.join(', ')}, which the viewer doesn't include. Components here can use ${allowed.join(', ')}.`,
  tooBig: 'This is too big to show here.',
  failed: "That didn't open. Try again in a moment.",
  libraryFailed: "The viewer couldn't get its chart and icon libraries ready.",
  runtime: (message: string) => `Something on this page went wrong: ${message}`,
  blocked: (what: string) => `It tried to reach ${what}. The viewer keeps pages offline; use Open in Browser tab if you trust it.`,
  noBrowserForReply: 'Only pages saved as files can open in the Browser tab.'
} as const
