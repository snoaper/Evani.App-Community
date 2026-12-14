// What a crash file (a Crashpad minidump) says about itself, read on this computer at the next
// start (crashReport.ts scanDumpsAtStart): which of Evani.App's processes crashed (Chromium's
// "ptype" crash key, Electron's "process_type"), how (the exception), on which system, and
// whether it ran out of memory. Only these few facts leave the file: the dump itself is sent
// only with "Include crash data", as before.
//
// Why (2026-11-06, @jdholst's three Mac crash reports, signature 7096b426e24d0375): a crash file
// found at the next start was reported as "unknown crashed" because nothing read it. Every one of
// them could only be told apart by the dump, and the dumps never left the Mac.
//
// The format (all little-endian; Crashpad writes it the same on Windows, macOS and Linux):
//   header        'MDMP', version, stream count, directory RVA
//   directory     { type u32, size u32, rva u32 } per stream
//   exception (6) thread id, then ExceptionCode u32, ExceptionFlags u32 ...
//   system (7)    ... PlatformId u32 at 20 (2 Windows, 0x8101 macOS, 0x8201 Linux)
//   Crashpad info (0x43500001) version, report id, client id, simple annotations {size, rva},
//                 module list {size, rva}; each module: list annotations, simple annotations and
//                 annotation objects (where Chromium's crash keys such as "ptype" live)
// Every offset is checked against the file: a cut-short or odd file gives fewer facts, never a throw.
//
// Where it crashed (readCrashWhere, since 0.4.1). Why (2026-11-08, @jdholst's four Mac crashes,
// signature 3432a0cccb6b6011): the report said "the main process, a bad memory access" and nothing
// more, so four crashes looked the same and none could be traced; the owner: "if you need this
// detail in a crash report then the crash report should already have it". Now the report also
// carries the crashing instruction and its callers as module + offset (a frame-pointer walk of the
// crashing thread's stack, which macOS always keeps), the address it reached for, and the debug ids
// of those modules, so Electron's published symbols turn them into function names. Only module file
// names (never their folders), offsets and addresses leave the file:
//   thread list (3)  { id, ..., stack { start u64, size, rva }, context { size, rva } } x 48 bytes
//   module list (4)  { base u64, size, ..., name rva (UTF-16), ..., CodeView { size, rva } } x 108 bytes
//   exception (6)    thread id; code, flags, record u64, address u64 at +24, n, info[15] u64 at +40;
//                    the crashing thread's context { size, rva } at +160
//   context          arm64 (flags 0x00400000): x29 (fp) at 240, x30 (lr) 248, sp 256, pc 264;
//                    x64 (flags 0x00100000 at 0x30): rsp 0x98, rbp 0xA0, rip 0xF8
//
// Not every crash file is a minidump: the Rust shell's background program (Node) leaves Node's own diagnostic report,
// JSON, under a crash-file name (nodeReportCore.ts, crash report 638f7d59). readDumpFacts reads that too.
//
// Electron-free (tests/minidump.test.mjs).

import { nodeReportOom, readNodeReport, type NodeReportFacts } from './nodeReportCore'

export interface DumpFacts {
  platform?: 'windows' | 'mac' | 'linux' | 'other'
  ptype?: string // Chromium's own word: browser, renderer, gpu-process, utility...
  exception?: { code: number; flags: number; name: string }
  oom: boolean // the crash says it ran out of memory (a crash key, or Chromium's OOM exception)
  annotations: Record<string, string> // the few crash keys worth keeping (KEEP_KEYS), short
  where?: CrashWhere // where it crashed (readCrashWhere), when the file says
  node?: NodeReportFacts // the file is Node's own report (the background program's), not a minidump
}

export interface CrashWhere {
  arch: 'arm64' | 'x64'
  // The address it reached for (a bad memory access), in hex, and how: 'invalid address' or 'protection
  // failure' (macOS), 'read', 'write' or 'execute' (Windows).
  address?: string
  access?: string
  // The crashing instruction, then its callers: "<module file> +0x<offset>", or "0x<address>" outside
  // every module. The second may be marked "(lr) " on arm64: the return address the CPU still held.
  frames: string[]
  modules: { name: string; id?: string }[] // the modules in frames, with their debug ids (Breakpad's, for symbols)
}

const MDMP = 0x504d444d
const STREAM_THREAD_LIST = 3
const STREAM_MODULE_LIST = 4
const STREAM_EXCEPTION = 6
const STREAM_SYSTEM = 7
const STREAM_CRASHPAD = 0x43500001
const MAX_ENTRIES = 512 // a sane cap on any list in the file
const MAX_STRING = 4096

// The crash keys kept in the facts (anything else in the file stays in the file).
const KEEP_KEYS = /^(ptype|process_type|prod|ver|plat|electron\.v8-(?:fatal|oom)\.[\w.-]+|oom[\w.-]*|LOG_FATAL)$/i
const OOM_KEY = /(^|[._-])oom([._-]|$)|out[_ -]?of[_ -]?memory/i
const OOM_TEXT = /out of memory|\boom\b|allocation failed|heap limit|reached heap limit/i

// Chromium's own "out of memory" exception code on Windows (base/win/win_util.h kOomExceptionCode).
export const WIN_OOM_CODE = 0xe0000008

const MAC_EXC: Record<number, string> = {
  1: 'EXC_BAD_ACCESS',
  2: 'EXC_BAD_INSTRUCTION',
  3: 'EXC_ARITHMETIC',
  4: 'EXC_EMULATION',
  5: 'EXC_SOFTWARE',
  6: 'EXC_BREAKPOINT',
  7: 'EXC_SYSCALL',
  8: 'EXC_MACH_SYSCALL',
  9: 'EXC_RPC_ALERT',
  10: 'EXC_CRASH',
  11: 'EXC_RESOURCE',
  12: 'EXC_GUARD',
  13: 'EXC_CORPSE_NOTIFY'
}
const WIN_EXC: Record<number, string> = {
  0xc0000005: 'EXCEPTION_ACCESS_VIOLATION',
  0xc0000006: 'EXCEPTION_IN_PAGE_ERROR',
  0xc000001d: 'EXCEPTION_ILLEGAL_INSTRUCTION',
  0xc0000094: 'EXCEPTION_INT_DIVIDE_BY_ZERO',
  0xc00000fd: 'EXCEPTION_STACK_OVERFLOW',
  0xc0000374: 'STATUS_HEAP_CORRUPTION',
  0xc0000409: 'STATUS_STACK_BUFFER_OVERRUN',
  0xc0000017: 'STATUS_NO_MEMORY',
  0xc000012d: 'STATUS_COMMITMENT_LIMIT',
  0x80000003: 'EXCEPTION_BREAKPOINT',
  0xe0000008: 'OUT_OF_MEMORY'
}
const LINUX_SIG: Record<number, string> = { 4: 'SIGILL', 5: 'SIGTRAP', 6: 'SIGABRT', 7: 'SIGBUS', 8: 'SIGFPE', 9: 'SIGKILL', 11: 'SIGSEGV' }

export function exceptionName(platform: DumpFacts['platform'], code: number): string {
  const hex = `0x${(code >>> 0).toString(16).padStart(8, '0')}`
  if (platform === 'mac') return MAC_EXC[code] ?? hex
  if (platform === 'windows') return WIN_EXC[code >>> 0] ?? hex
  if (platform === 'linux') return LINUX_SIG[code] ?? hex
  return MAC_EXC[code] ?? WIN_EXC[code >>> 0] ?? hex
}

function platformOf(id: number): DumpFacts['platform'] {
  if (id === 2) return 'windows'
  if (id === 0x8101) return 'mac'
  if (id === 0x8201 || id === 0x8203) return 'linux'
  return 'other'
}

export function readDumpFacts(buf: Uint8Array): DumpFacts | null {
  const facts: DumpFacts = { oom: false, annotations: {} }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const n = buf.byteLength
  const ok = (at: number, len: number) => Number.isInteger(at) && at >= 0 && len >= 0 && at + len <= n
  const u32 = (at: number): number | null => (ok(at, 4) ? dv.getUint32(at, true) : null)
  const u16 = (at: number): number | null => (ok(at, 2) ? dv.getUint16(at, true) : null)
  const utf8 = (at: number, len: number): string => new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(at, at + Math.min(len, MAX_STRING)))
  // MINIDUMP_UTF8_STRING: length (bytes, no NUL), then the bytes.
  const str = (rva: number | null): string | null => {
    if (rva === null) return null
    const len = u32(rva)
    if (len === null || !ok(rva + 4, Math.min(len, MAX_STRING))) return null
    return utf8(rva + 4, len)
  }
  // MinidumpByteArray: length, then the bytes (an annotation object's value).
  const bytes = str

  if (u32(0) !== MDMP) return nodeFacts(buf)
  const count = u32(8)
  const dir = u32(12)
  if (count === null || dir === null || count > MAX_ENTRIES || !ok(dir, count * 12)) return null
  const streams = new Map<number, { size: number; rva: number }>()
  for (let i = 0; i < count; i++) {
    const at = dir + i * 12
    const type = u32(at)!
    if (!streams.has(type)) streams.set(type, { size: u32(at + 4)!, rva: u32(at + 8)! })
  }

  const sys = streams.get(STREAM_SYSTEM)
  if (sys && ok(sys.rva, 24)) facts.platform = platformOf(u32(sys.rva + 20)!)

  const ex = streams.get(STREAM_EXCEPTION)
  if (ex && ok(ex.rva, 16)) {
    const code = u32(ex.rva + 8)!
    const flags = u32(ex.rva + 12)!
    facts.exception = { code, flags, name: exceptionName(facts.platform, code) }
    if (facts.platform !== 'mac' && facts.platform !== 'linux' && ((code >>> 0) === WIN_OOM_CODE || (code >>> 0) === 0xc0000017 || (code >>> 0) === 0xc000012d)) facts.oom = true
  }

  const keep = (key: string, value: string) => {
    const k = key.trim().slice(0, 80)
    if (!k) return
    const v = value.replace(/\0+$/, '').trim()
    if (OOM_KEY.test(k) || OOM_TEXT.test(v.slice(0, 400))) {
      // V8's and Chromium's OOM keys; a LOG_FATAL that says it ran out of memory.
      if (!/^false$|^0$/i.test(v)) facts.oom = true
    }
    if (KEEP_KEYS.test(k) && !(k in facts.annotations)) facts.annotations[k] = v.slice(0, 200)
    if ((k === 'ptype' || k === 'process_type') && v && !facts.ptype) facts.ptype = v.slice(0, 40)
  }
  // MinidumpSimpleStringDictionary: count, then { key rva, value rva } pairs.
  const dictionary = (rva: number, size: number) => {
    const c = u32(rva)
    if (!size || c === null || c > MAX_ENTRIES || !ok(rva + 4, c * 8)) return
    for (let i = 0; i < c; i++) {
      const k = str(u32(rva + 4 + i * 8))
      const v = str(u32(rva + 8 + i * 8))
      if (k !== null && v !== null) keep(k, v)
    }
  }
  // MinidumpAnnotationList: count, then { name rva, type u16, reserved u16, value rva }. Type 1 is a string.
  const objects = (rva: number, size: number) => {
    const c = u32(rva)
    if (!size || c === null || c > MAX_ENTRIES || !ok(rva + 4, c * 12)) return
    for (let i = 0; i < c; i++) {
      const at = rva + 4 + i * 12
      const name = str(u32(at))
      const type = u16(at + 4)
      const value = type === 1 ? bytes(u32(at + 8)) : null
      if (name !== null && value !== null) keep(name, value)
    }
  }

  const cp = streams.get(STREAM_CRASHPAD)
  if (cp && ok(cp.rva, 52)) {
    dictionary(u32(cp.rva + 40)!, u32(cp.rva + 36)!)
    const listSize = u32(cp.rva + 44)!
    const listRva = u32(cp.rva + 48)!
    const modules = u32(listRva)
    if (listSize && modules !== null && modules <= MAX_ENTRIES && ok(listRva + 4, modules * 12)) {
      for (let i = 0; i < modules; i++) {
        const link = listRva + 4 + i * 12
        const infoSize = u32(link + 4)!
        const info = u32(link + 8)!
        if (!infoSize || !ok(info, 28)) continue
        dictionary(u32(info + 16)!, u32(info + 12)!)
        objects(u32(info + 24)!, u32(info + 20)!)
      }
    }
  }
  try {
    const where = readCrashWhere(buf, streams, facts)
    if (where) facts.where = where
  } catch {
    // An odd file: the other facts stand.
  }
  return facts
}

// Node's report: the main process (the background program is the app's main process), how it stopped, its memory.
function nodeFacts(buf: Uint8Array): DumpFacts | null {
  const node = readNodeReport(buf)
  if (!node) return null
  const oom = nodeReportOom(node)
  return {
    ...(node.platform ? { platform: node.platform } : {}),
    ptype: 'browser',
    // Node ends the program with exit code 134 on a fatal error (its abort); the name says which.
    exception: { code: 134, flags: 0, name: oom ? 'NODE_OUT_OF_MEMORY' : `NODE_${node.trigger.replace(/\W+/g, '_').toUpperCase()}` },
    oom,
    annotations: {},
    node
  }
}

const MAX_FRAMES = 16
const MAX_MODULES_OUT = 6
const ARM64_FLAG = 0x00400000
const AMD64_FLAG = 0x00100000
const ARM64_ADDR_MASK = (1n << 47n) - 1n // a return address with its pointer-authentication bits dropped

const hex = (v: bigint): string => `0x${v.toString(16)}`

// Where it crashed: the crashing thread's instruction pointer and a frame-pointer walk of its stack,
// as module + offset. null when the file has no exception, context or modules to tell.
export function readCrashWhere(buf: Uint8Array, streams: Map<number, { size: number; rva: number }>, facts: Pick<DumpFacts, 'platform' | 'exception'>): CrashWhere | null {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const n = buf.byteLength
  const ok = (at: number, len: number) => Number.isInteger(at) && at >= 0 && len >= 0 && at + len <= n
  const u32 = (at: number): number | null => (ok(at, 4) ? dv.getUint32(at, true) : null)
  const u64 = (at: number): bigint | null => (ok(at, 8) ? dv.getBigUint64(at, true) : null)

  const ex = streams.get(STREAM_EXCEPTION)
  if (!ex || !ok(ex.rva, 168)) return null
  const threadId = u32(ex.rva)!
  const exAddress = u64(ex.rva + 24)!
  const nInfo = Math.min(15, u32(ex.rva + 32) ?? 0)
  const info = (i: number): bigint | null => (i < nInfo ? u64(ex.rva + 40 + i * 8) : null)
  const ctxSize = u32(ex.rva + 160)!
  const ctx = u32(ex.rva + 164)!
  if (!ctxSize || !ok(ctx, Math.min(ctxSize, 272))) return null

  // The modules: where each is loaded, its file name (never its folder) and debug id.
  const modules: { base: bigint; end: bigint; name: string; id?: string }[] = []
  const ml = streams.get(STREAM_MODULE_LIST)
  const mcount = ml ? u32(ml.rva) : null
  if (ml && mcount !== null && mcount <= MAX_ENTRIES * 4 && ok(ml.rva + 4, mcount * 108)) {
    for (let i = 0; i < mcount; i++) {
      const at = ml.rva + 4 + i * 108
      const base = u64(at)!
      const size = u32(at + 8)!
      const nameRva = u32(at + 20)!
      const len = u32(nameRva)
      let name = '?'
      if (len !== null && len <= 2048 && ok(nameRva + 4, len)) name = new TextDecoder('utf-16le').decode(buf.subarray(nameRva + 4, nameRva + 4 + len))
      name = name.split(/[\\/]/).pop()!.slice(0, 80) || '?'
      const cvSize = u32(at + 76)!
      const cvRva = u32(at + 80)!
      let id: string | undefined
      if (cvSize >= 24 && ok(cvRva, 24) && u32(cvRva) === 0x53445352) {
        // 'RSDS': a GUID and an age, written the way Breakpad names a module's symbols.
        const d1 = u32(cvRva + 4)!.toString(16).padStart(8, '0')
        const d2 = dv.getUint16(cvRva + 8, true).toString(16).padStart(4, '0')
        const d3 = dv.getUint16(cvRva + 10, true).toString(16).padStart(4, '0')
        const d4 = Array.from(buf.subarray(cvRva + 12, cvRva + 20), (b) => b.toString(16).padStart(2, '0')).join('')
        id = `${d1}${d2}${d3}${d4}`.toUpperCase() + u32(cvRva + 20)!.toString(16).toUpperCase()
      }
      modules.push({ base, end: base + BigInt(size), name, ...(id ? { id } : {}) })
    }
  }
  const moduleOf = (a: bigint) => modules.find((m) => a >= m.base && a < m.end)

  // The crashing thread's stack, to walk its frames.
  let stack: { start: bigint; size: number; rva: number } | null = null
  const tl = streams.get(STREAM_THREAD_LIST)
  const tcount = tl ? u32(tl.rva) : null
  if (tl && tcount !== null && tcount <= MAX_ENTRIES * 8 && ok(tl.rva + 4, tcount * 48)) {
    for (let i = 0; i < tcount; i++) {
      const at = tl.rva + 4 + i * 48
      if (u32(at) !== threadId) continue
      const start = u64(at + 24)!
      const size = u32(at + 32)!
      const rva = u32(at + 36)!
      if (size && ok(rva, size)) stack = { start, size, rva }
      break
    }
  }
  const word = (a: bigint): bigint | null => {
    if (!stack || a < stack.start || a + 8n > stack.start + BigInt(stack.size)) return null
    return u64(stack.rva + Number(a - stack.start))
  }

  // The registers that matter, by the processor (the system stream says: 9 x64, 12 arm64), else the context's own flags.
  const sys = streams.get(STREAM_SYSTEM)
  const cpu = sys && ok(sys.rva, 2) ? dv.getUint16(sys.rva, true) : 0
  const flags = u32(ctx)!
  const looksArm = cpu === 12 || cpu === 0x8003 || (cpu !== 9 && (flags & ARM64_FLAG) === ARM64_FLAG && (flags & AMD64_FLAG) !== AMD64_FLAG)
  let arch: CrashWhere['arch']
  let pc: bigint, fp: bigint, lr: bigint | null
  if (ctxSize >= 272 && looksArm) {
    arch = 'arm64'
    fp = u64(ctx + 240)!
    lr = u64(ctx + 248)! & ARM64_ADDR_MASK
    pc = u64(ctx + 264)!
  } else if (ctxSize >= 256 && (cpu === 9 || ((u32(ctx + 0x30) ?? 0) & AMD64_FLAG) === AMD64_FLAG)) {
    arch = 'x64'
    fp = u64(ctx + 0xa0)!
    lr = null
    pc = u64(ctx + 0xf8)!
  } else return null

  const name = (a: bigint): string => {
    const m = moduleOf(a)
    return m ? `${m.name} +${hex(a - m.base)}` : hex(a)
  }
  const raw: { a: bigint; lr?: boolean }[] = [{ a: pc }]
  if (lr && lr !== pc && moduleOf(lr)) raw.push({ a: lr, lr: true })
  // Each frame: [fp] is the caller's frame, [fp + 8] the return address into it.
  let f = fp
  for (let i = 0; i < MAX_FRAMES * 2 && raw.length < MAX_FRAMES; i++) {
    if (!f || f % 8n !== 0n) break
    const next = word(f)
    let ret = word(f + 8n)
    if (next === null || ret === null) break
    if (arch === 'arm64') ret &= ARM64_ADDR_MASK
    if (!ret) break
    const last = raw[raw.length - 1]
    if (!(last.lr && last.a === ret)) raw.push({ a: ret })
    else last.lr = false // the return address the CPU held is the first caller: one frame, not two
    if (next <= f) break
    f = next
  }
  const frames = raw.map((r) => `${r.lr ? '(lr) ' : ''}${name(r.a)}`)
  const used: CrashWhere['modules'] = []
  for (const r of raw) {
    const m = moduleOf(r.a)
    if (m && !used.some((u) => u.name === m.name) && used.length < MAX_MODULES_OUT) used.push({ name: m.name, ...(m.id ? { id: m.id } : {}) })
  }

  // What it reached for: macOS puts the address in the exception address (EXC_BAD_ACCESS); Windows in
  // the second piece of information (an access violation), with read, write or execute in the first.
  let address: string | undefined
  let access: string | undefined
  const exName = facts.exception?.name ?? ''
  if (facts.platform === 'mac' && exName === 'EXC_BAD_ACCESS') {
    address = hex(exAddress)
    const kern = facts.exception!.flags
    access = kern === 1 ? 'invalid address' : kern === 2 ? 'protection failure' : undefined
  } else if (/ACCESS_VIOLATION|IN_PAGE_ERROR/.test(exName)) {
    const kind = info(0)
    const at = info(1)
    if (at !== null) address = hex(at)
    access = kind === 0n ? 'read' : kind === 1n ? 'write' : kind === 8n ? 'execute' : undefined
  }
  return { arch, ...(address ? { address } : {}), ...(access ? { access } : {}), frames, modules: used }
}

// A short, plain line about the address: a near-zero one is a missing object, not freed memory.
export function addressHint(address: string | undefined): string {
  if (!address) return ''
  try {
    const a = BigInt(address)
    return a < 0x10000n ? 'an object that wasn’t there (an address near zero)' : 'memory that was already given back or never there'
  } catch {
    return ''
  }
}
