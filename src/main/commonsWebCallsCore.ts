// Evani.commons research (TOOL-41, the owner's words of 2026-11-28: research is a must in at least a column's first round):
// what a helper really looked up on the web, read from Evani.App's own record of its session, never from its own word.
//
//   sessionWebCalls(file, provider, since)   the web calls of a session file at or after `since` (ms): how many answered,
//                                            and every web address they found or opened (commonsResearch.ts WebSeen)
//   webSeenOf(lines, provider, since)        the same reading of lines held in memory (tests)
//   webKindOf(name, server)                  which web tool a tool call is (or null)
//
// What counts, for a Claude Code session and a Codex rollout alike (a result marked as an error never counts):
// - a web search or page fetch: Claude's WebSearch and WebFetch; Codex's own web search (a web_search_call item and its
//   web_search_end event, counted once) and its web.run tool (web__run); an MCP search connector's web tools (search_service
//   web_run and the like), whether the record has the call as a response item or as an mcp_tool_call_end event (once, by its call id);
// - a visit in the Browser tab: browser_act "go" or "newTab" to a real web address (this PC's own pages never count).
// The addresses are a fetch's or visit's own URL and every web address in a search's results. Only what the session's own
// record shows counts, never what the helper wrote of it. (Why Codex seats were refused, 3 Dec 2026: only a web_search_call
// item was read; a Codex seat that searched with web.run or an MCP connector, or opened pages in the Browser tab, showed no call.)
// Newer Codex (0.17x, its "code mode", 4 Dec 2026, Evani.Dev columns 216, 218 and 230 refused at every try): the model calls one
// tool, `exec`, whose script calls tools.web__run(...), tools.mcp__search_service__web_run(...) or
// tools.mcp__vibedeck__browser_act(...). The record then holds the `exec` call (never counted: a script can do anything) and,
// for each tool it called, an item_completed event: {type: "Extension", kind: "web.search", action, results} for its own web
// search or page opened, {type: "McpToolCall", server, tool, arguments, status, result} for an MCP tool. Those count as the
// calls above (a failed one never), each once by its id.
// A session file is read in pieces, one line at a time, at any length up to the far limit (commonsAttestCore.ts
// MAX_SESSION_FILE_BYTES); a line too long is skipped, never the whole reading.
// tests/commonsFlow/researchMust.test.mjs.
import fs from 'node:fs'
import { isRealWebLink, type WebSeen } from '../shared/commonsResearch'

export const WEB_TOOLS = new Set(['WebSearch', 'WebFetch'])
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_LINE_BYTES = 64 * 1024 * 1024
const PIECE = 1024 * 1024
// The two clocks (the session's and Evani.App's) may differ by this much.
const CLOCK_SLACK_MS = 5_000
const MAX_LINKS = 5_000
const URL_RE = /https?:\/\/[^\s"'<>()\[\]{}\\`]+/g

const timeOf = (v: unknown): number | null => {
  const t = typeof v === 'string' && v.length <= 40 ? Date.parse(v) : NaN
  return Number.isFinite(t) ? t : null
}
const trimUrl = (u: string): string => u.replace(/[.,;:!?*]+$/, '')

interface Scan {
  feed(line: string): void
  result(): WebSeen
}

// Which web tool a call is, by its tool name (and the MCP server's, when the record names it). 'search': a tool that looks
// something up or opens a page on the web; 'browser': the Browser tab's browser_act (it counts only when it goes to a web
// address). Anything else (the Browser tab's reading tools, custom_tab_call, a shell): null.
export type WebKind = 'search' | 'browser'
const WEB_TOOL_RE = /(?:^|_)web_(?:run|search|fetch|open|open_page|browse)$/
export function webKindOf(name: string, server?: string | null): WebKind | null {
  let srv = typeof server === 'string' ? server.toLowerCase() : ''
  let tool = name.trim()
  const m = /^mcp__(.+?)__(.+)$/.exec(tool)
  if (m) {
    srv = srv || m[1].toLowerCase()
    tool = m[2]
  }
  if (WEB_TOOLS.has(tool)) return 'search'
  tool = tool.toLowerCase().replace(/[.\-]/g, '_').replace(/__+/g, '_')
  if (tool === 'browser_act') return 'browser'
  if (WEB_TOOL_RE.test(tool)) return 'search'
  // A search connector's own tools (a server named for search or the web): its search, fetch, open or run tools.
  if (/search|web/.test(srv) && /(?:^|_)(?:search|fetch|open|browse|run|query)(?:_|$)/.test(tool)) return 'search'
  return null
}
const objectOf = (v: unknown): Record<string, any> => {
  if (typeof v === 'string') {
    try {
      const j = JSON.parse(v)
      return j && typeof j === 'object' ? j : {}
    } catch {
      return {}
    }
  }
  return v && typeof v === 'object' ? (v as Record<string, any>) : {}
}
const textOfAny = (c: unknown, depth = 0): string => {
  if (typeof c === 'string') return c
  if (depth > 4 || c === null || typeof c !== 'object') return ''
  if (Array.isArray(c)) return c.map((x) => textOfAny(x, depth + 1)).join('\n')
  const o = c as Record<string, unknown>
  return ['text', 'content', 'output', 'Ok', 'result'].map((k) => textOfAny(o[k], depth + 1)).filter(Boolean).join('\n')
}
// What a web call's arguments name. A browser_act is a visit only when it goes ("go", "newTab") to a real web address (null:
// not a visit); any other web tool names the addresses in its arguments (a fetch's URL).
function argLinks(kind: WebKind, args: Record<string, any>): string[] | null {
  if (kind === 'browser') {
    const act = typeof args.action === 'string' ? args.action : ''
    return (act === 'go' || act === 'newTab') && typeof args.url === 'string' && isRealWebLink(args.url) ? [args.url] : null
  }
  return JSON.stringify(args).match(URL_RE) ?? []
}
// The addresses a Codex web search action names (an opened page's URL, the sources it listed).
function searchActionLinks(a: unknown): string[] {
  const o = objectOf(a)
  const out: string[] = []
  for (const u of [o.url, ...(Array.isArray(o.sources) ? o.sources.map((s: any) => s?.url) : [])]) if (typeof u === 'string' && /^https?:\/\//.test(u)) out.push(u)
  return out
}
// The pages a Codex web search item lists as its results (item_completed, kind "web.search": [{url, title, ...}]).
function resultLinks(results: unknown): string[] {
  if (!Array.isArray(results)) return []
  return results.map((r: any) => r?.url).filter((u: unknown): u is string => typeof u === 'string' && /^https?:\/\//.test(u))
}
const jsonOf = (v: unknown): string => {
  try {
    return v === undefined || v === null ? '' : JSON.stringify(v)
  } catch {
    return ''
  }
}
// Whether a Codex item_completed tool item failed: its status, an error of its own, or a result marked as an error.
const itemFailed = (it: Record<string, any>): boolean =>
  (typeof it.status === 'string' && it.status !== 'completed') || (it.error !== undefined && it.error !== null) || (!!it.result && typeof it.result === 'object' && it.result.isError === true)

function scanOf(provider: 'claude' | 'codex', since: number): Scan {
  const links = new Set<string>()
  let calls = 0
  const add = (u: string): void => {
    if (links.size < MAX_LINKS) links.add(trimUrl(u))
  }
  const inWindow = (t: number | null): boolean => t !== null && t >= since - CLOCK_SLACK_MS
  if (provider === 'codex') {
    // Codex records a call as response items (a function call and its output; a web_search_call) and an MCP call again as an
    // event (mcp_tool_call_end: the server, the tool, its arguments and result). A call is counted once, by its call id.
    const pending = new Map<string, { kind: WebKind; links: string[] }>()
    const done = new Set<string>()
    let others = 0
    let searchItems = 0
    let searchEnds = 0
    // Web searches seen as an item_completed Extension item (exec's own), and the ids of every search already counted.
    let searchExt = 0
    const searchIds = new Set<string>()
    return {
      feed(line) {
        let e: any
        try {
          e = JSON.parse(line)
        } catch {
          return
        }
        const p = e?.payload
        if (!p || typeof p !== 'object') return
        const when = timeOf(e.timestamp)
        const callId = typeof p.call_id === 'string' ? p.call_id : typeof p.id === 'string' ? p.id : null
        if (e.type === 'response_item') {
          if (p.type === 'web_search_call') {
            if (!inWindow(when)) return
            searchItems += 1
            if (callId !== null) searchIds.add(callId)
            for (const u of searchActionLinks(p.action)) add(u)
          } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
            if (!inWindow(when) || callId === null || typeof p.name !== 'string') return
            const ns = typeof p.namespace === 'string' ? p.namespace : null
            const kind = webKindOf(p.name, ns) ?? (ns !== null ? webKindOf(`${ns}__${p.name}`) : null)
            if (kind === null) return
            const l = argLinks(kind, objectOf(p.arguments ?? p.input))
            if (l !== null) pending.set(callId, { kind, links: l })
          } else if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && callId !== null) {
            const u = pending.get(callId)
            if (u === undefined) return
            pending.delete(callId)
            const out = p.output
            if (done.has(callId) || p.success === false || (out && typeof out === 'object' && (out as any).success === false)) return
            done.add(callId)
            others += 1
            for (const l of u.links) add(l)
            if (u.kind === 'search') for (const m of textOfAny(out).match(URL_RE) ?? []) add(m)
          }
          return
        }
        if (e.type !== 'event_msg') return
        if (p.type === 'web_search_end') {
          if (!inWindow(when)) return
          searchEnds += 1
          if (callId !== null) searchIds.add(callId)
          for (const u of searchActionLinks(p.action)) add(u)
        } else if (p.type === 'mcp_tool_call_end') {
          const inv = p.invocation
          if (!inWindow(when) || !inv || typeof inv !== 'object' || typeof inv.tool !== 'string') return
          const kind = webKindOf(inv.tool, typeof inv.server === 'string' ? inv.server : null)
          if (kind === null || (callId !== null && done.has(callId))) return
          const r = p.result
          if (r && typeof r === 'object' && ('Err' in r || r.Ok?.isError === true || r.isError === true)) return
          const l = argLinks(kind, objectOf(inv.arguments))
          if (l === null) return
          if (callId !== null) {
            done.add(callId)
            pending.delete(callId)
          }
          others += 1
          for (const x of l) add(x)
          if (kind === 'search') for (const m of textOfAny(r).match(URL_RE) ?? []) add(m)
        } else if (p.type === 'item_completed') {
          // A tool `exec`'s script called (or a direct call, recorded again as an item): see the top of this file.
          const it = p.item
          if (!inWindow(when) || !it || typeof it !== 'object' || itemFailed(it)) return
          const id = typeof it.id === 'string' ? it.id : null
          if (it.type === 'Extension' && it.kind === 'web.search') {
            if (id !== null && searchIds.has(id)) return
            if (id !== null) searchIds.add(id)
            searchExt += 1
            for (const u of [...searchActionLinks(it.action), ...resultLinks(it.results)]) add(u)
          } else if (it.type === 'McpToolCall' && typeof it.tool === 'string') {
            const kind = webKindOf(it.tool, typeof it.server === 'string' ? it.server : null)
            if (kind === null || (id !== null && done.has(id))) return
            const l = argLinks(kind, objectOf(it.arguments))
            if (l === null) return
            if (id !== null) {
              done.add(id)
              pending.delete(id)
            }
            others += 1
            for (const x of l) add(x)
            // Its results as text and as structured data (a connector such as codex_apps' search_service_web_run may give either).
            if (kind === 'search') for (const m of [...(textOfAny(it.result).match(URL_RE) ?? []), ...(jsonOf(it.result?.structuredContent).match(URL_RE) ?? [])]) add(m)
          }
        }
      },
      // A web search is both a response item and an event: the larger count of the two, never both.
      result: () => ({ calls: others + Math.max(searchItems, searchEnds) + searchExt, links: [...links], exact: links.size > 0 })
    }
  }
  const uses = new Map<string, { kind: WebKind; links: string[] }>()
  return {
    feed(line) {
      let e: any
      try {
        e = JSON.parse(line)
      } catch {
        return
      }
      const content = e?.message?.content
      if (!Array.isArray(content)) return
      if (e.type === 'assistant') {
        if (!inWindow(timeOf(e.timestamp))) return
        for (const c of content) {
          if (c?.type !== 'tool_use' || typeof c.name !== 'string' || typeof c.id !== 'string') continue
          const kind = webKindOf(c.name)
          if (kind === null) continue
          const input = objectOf(c.input)
          // WebFetch names its own URL; a Browser tab visit its own; a search only what its results list.
          const l = c.name === 'WebFetch' ? (typeof input.url === 'string' ? [input.url] : []) : kind === 'browser' ? argLinks(kind, input) : []
          if (l !== null) uses.set(c.id, { kind, links: l })
        }
        return
      }
      if (e.type === 'user') {
        for (const c of content) {
          if (c?.type !== 'tool_result' || typeof c.tool_use_id !== 'string') continue
          const u = uses.get(c.tool_use_id)
          if (u === undefined || c.is_error === true) continue
          uses.delete(c.tool_use_id)
          calls += 1
          for (const l of u.links) add(l)
          if (u.kind === 'search') for (const m of textOfAny(c.content).match(URL_RE) ?? []) add(m)
        }
      }
    },
    result: () => ({ calls, links: [...links], exact: true })
  }
}

export function webSeenOf(lines: string | readonly string[], provider: 'claude' | 'codex', since: number): WebSeen {
  const s = scanOf(provider, since)
  for (const l of typeof lines === 'string' ? lines.split('\n') : lines) if (l.trim()) s.feed(l)
  return s.result()
}

// The web calls of every session file of one helper's carry-on line at or after `since` (3 Dec 2026, Evani.Dev column 219: its
// Browser tab visits counted for build/1 and not for build/2: a carried-on or resumed turn is a run and a session file of its
// own, and only the newest one was read). Each file once (a resumed Codex rollout may be the same file); a file that can't be
// read is left out while another is read; none readable: why. The line's runs are Evani.App's own records (carryLine).
export async function sessionsWebCalls(files: readonly { file: string; provider: 'claude' | 'codex' }[], since: number, limits: { fileBytes?: number; lineBytes?: number } = {}): Promise<WebSeen | { why: string }> {
  const once = [...new Map(files.map((f) => [f.file, f])).values()]
  let calls = 0
  let exact = true
  const links = new Set<string>()
  let why = ''
  let read = 0
  for (const f of once) {
    const r = await sessionWebCalls(f.file, f.provider, since, limits)
    if ('why' in r) {
      why = why || r.why
      continue
    }
    read += 1
    calls += r.calls
    for (const l of r.links) if (links.size < MAX_LINKS) links.add(l)
    if (r.calls > 0 && !r.exact) exact = false
  }
  if (read === 0) return { why: why || 'its session can’t be read' }
  return { calls, links: [...links], exact }
}

export async function sessionWebCalls(file: string, provider: 'claude' | 'codex', since: number, limits: { fileBytes?: number; lineBytes?: number } = {}): Promise<WebSeen | { why: string }> {
  const fileMax = Math.min(MAX_FILE_BYTES, limits.fileBytes ?? MAX_FILE_BYTES)
  const lineMax = Math.min(MAX_LINE_BYTES, limits.lineBytes ?? MAX_LINE_BYTES)
  let fh: fs.promises.FileHandle
  try {
    fh = await fs.promises.open(file, 'r')
  } catch {
    return { why: 'its session can’t be read' }
  }
  try {
    const size = (await fh.stat()).size
    if (size > fileMax) return { why: 'its session is too big to read' }
    const scan = scanOf(provider, since)
    const piece = Buffer.alloc(Math.min(PIECE, Math.max(1, size)))
    let rest: Buffer[] = []
    let restBytes = 0
    let skipping = false
    let pos = 0
    while (pos < size) {
      const { bytesRead } = await fh.read(piece, 0, Math.min(piece.length, size - pos), pos)
      if (bytesRead === 0) break
      pos += bytesRead
      const got = piece.subarray(0, bytesRead)
      let from = 0
      for (let nl = got.indexOf(10, from); nl !== -1; nl = got.indexOf(10, from)) {
        const tail = got.subarray(from, nl)
        if (!skipping && restBytes + tail.length <= lineMax) scan.feed((restBytes ? Buffer.concat([...rest, tail]) : tail).toString('utf8'))
        rest = []
        restBytes = 0
        skipping = false
        from = nl + 1
      }
      if (from < got.length && !skipping) {
        restBytes += got.length - from
        if (restBytes > lineMax) {
          // A line too long to read (a picture's bytes): skipped to its end, the rest of the session still read.
          skipping = true
          rest = []
          restBytes = 0
        } else rest.push(Buffer.from(got.subarray(from)))
      }
    }
    if (restBytes && !skipping) scan.feed(Buffer.concat(rest).toString('utf8'))
    return scan.result()
  } catch {
    return { why: 'its session can’t be read' }
  } finally {
    await fh.close().catch(() => undefined)
  }
}
