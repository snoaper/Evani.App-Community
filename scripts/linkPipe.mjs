// Talking to this user's Evani.Link agent over its pipe, checked on the very connection the token travels on
// (Evani.Link's docs/API.md 1.3). Node built-ins only: Evani.App's main process uses it (src/main/linkPair.ts,
// src/main/linkAgent.ts) and so does the uninstaller's small step (scripts/link-off.mjs, run with the install's
// own node.exe).
//
// Why not Node's own http client: Node opens a named pipe itself, without SECURITY_SQOS_PRESENT, so the program on
// the other end may act as this user, and Node can't ask who serves the pipe. Here one small hidden PowerShell
// (started once, kept while it is used, then let go) does each request on ONE handle:
//   1. it opens the pipe with SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION (the server can't act as us);
//   2. on that same handle, GetNamedPipeServerProcessId: the server must be the agent's own process id (from
//      api-endpoint.json, checked against its fresh heartbeat by the caller), its program must be
//      evani-link-agent.exe (or one exact path), and it must run as this user;
//   3. only then are the request's bytes (with the token) written on that handle, and the answer read back.
// A new connection for every request, so the check runs again for every one: after the agent restarts (a new
// process id) the next request is refused before anything is sent ("agent_changed").
//
// The token goes to the helper on its standard input (never its command line or environment) and back to nobody:
// the helper answers with the agent's reply only. Nothing here logs.

import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

// The agent's program name: evani-link-agent.exe on Windows, evani-link-agent on a Mac (Evani.Link's API.md 1.3).
export const agentExeFor = (platform) => (platform === 'win32' ? 'evani-link-agent.exe' : 'evani-link-agent')
export const AGENT_EXE = agentExeFor(process.platform)
export const MAX_REPLY_BYTES = 1 << 20

// The helper's C#: Call(pipe, exeRule, pid, requestBase64) -> "O\t<reply base64>" (sent and answered),
// "R\t<why>" (the server failed the check: nothing was sent), "P\t<why>" (the server is another process id:
// nothing was sent), "N\t" (no such pipe), "E\t<why>" (anything else).
export const PIPE_CS = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
public static class ElPipe {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool WaitNamedPipe(string name, uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr p, uint flags, StringBuilder name, ref uint size);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadFile(IntPtr h, byte[] buf, uint n, out uint read, IntPtr ov);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool WriteFile(IntPtr h, byte[] buf, uint n, out uint written, IntPtr ov);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static readonly IntPtr BAD = new IntPtr(-1);
  const int MAX = ${MAX_REPLY_BYTES} + 65536;

  static string Who(uint spid, string exeRule) {
    IntPtr p = OpenProcess(0x1000, false, spid);
    if (p == IntPtr.Zero) return "its process can't be looked at";
    try {
      StringBuilder sb = new StringBuilder(1024); uint n = 1024;
      string exe = QueryFullProcessImageName(p, 0, sb, ref n) ? sb.ToString() : "";
      if (exe == "") return "its program can't be read";
      bool exact = exeRule.IndexOf('\\') >= 0;
      bool okExe = exact ? String.Equals(exe, exeRule, StringComparison.OrdinalIgnoreCase) : String.Equals(Path.GetFileName(exe), exeRule, StringComparison.OrdinalIgnoreCase);
      if (!okExe) return "its program is " + Path.GetFileName(exe).Replace("\t", " ");
      IntPtr t;
      if (!OpenProcessToken(p, 0x0008, out t)) return "its user can't be read";
      try { using (WindowsIdentity id = new WindowsIdentity(t)) { if (id.User == null || !id.User.Equals(WindowsIdentity.GetCurrent().User)) return "it runs as another user"; } }
      finally { CloseHandle(t); }
      return "";
    } finally { CloseHandle(p); }
  }

  // Whether buf[0..len) holds a whole HTTP reply (by Content-Length, or the last chunk).
  static bool Whole(byte[] buf, int len) {
    string head = Encoding.ASCII.GetString(buf, 0, Math.Min(len, 16384));
    int end = head.IndexOf("\r\n\r\n");
    if (end < 0) return false;
    string h = head.Substring(0, end).ToLowerInvariant();
    int body = end + 4;
    int i = h.IndexOf("\r\ncontent-length:");
    if (i >= 0) {
      int j = h.IndexOf("\r\n", i + 2); string v = (j < 0 ? h.Substring(i + 17) : h.Substring(i + 17, j - i - 17)).Trim();
      long cl; if (long.TryParse(v, out cl)) return len - body >= cl;
    }
    if (h.IndexOf("\r\ntransfer-encoding:") >= 0 && h.IndexOf("chunked") >= 0) {
      if (len - body < 5) return false;
      string tail = Encoding.ASCII.GetString(buf, Math.Max(body, len - 7), len - Math.Max(body, len - 7));
      return tail.EndsWith("0\r\n\r\n") && (len - body == 5 || tail.EndsWith("\r\n0\r\n\r\n"));
    }
    return false;
  }

  public static string Call(string pipe, string exeRule, uint pid, string b64) {
    IntPtr h = BAD;
    for (int i = 0; i < 3 && h == BAD; i++) {
      // GENERIC_READ | GENERIC_WRITE, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION.
      h = CreateFile(pipe, 0xC0000000, 0, IntPtr.Zero, 3, 0x00100000 | 0x00010000, IntPtr.Zero);
      if (h != BAD) break;
      int err = Marshal.GetLastWin32Error();
      if (err == 2 || err == 3) return "N\t";
      if (err == 231) WaitNamedPipe(pipe, 2000); else return "E\topen " + err;
    }
    if (h == BAD) return "E\tbusy";
    try {
      uint spid = 0;
      if (!GetNamedPipeServerProcessId(h, out spid)) return "R\tthe pipe's server can't be read";
      if (pid != 0 && spid != pid) return "P\tthe pipe is served by process " + spid + ", not " + pid;
      string why = Who(spid, exeRule);
      if (why != "") return "R\t" + why;
      byte[] req = Convert.FromBase64String(b64);
      uint w;
      if (!WriteFile(h, req, (uint)req.Length, out w, IntPtr.Zero) || w != req.Length) return "E\twrite " + Marshal.GetLastWin32Error();
      byte[] buf = new byte[MAX];
      byte[] chunk = new byte[65536];
      int len = 0;
      while (len < MAX) {
        uint got;
        bool ok = ReadFile(h, chunk, (uint)chunk.Length, out got, IntPtr.Zero);
        int err = ok ? 0 : Marshal.GetLastWin32Error();
        if (!ok && err != 234) break; // 109 / 233: the server closed it, the reply is complete
        if (got == 0 && ok) break;
        int take = (int)Math.Min(got, (uint)(MAX - len));
        Buffer.BlockCopy(chunk, 0, buf, len, take);
        len += take;
        if (Whole(buf, len)) break;
      }
      return "O\t" + Convert.ToBase64String(buf, 0, len);
    } finally { CloseHandle(h); }
  }
}
`

// The PowerShell around it: compiles the C# once, says "ready", then answers one line per request line
// ("<pipe>\t<exe rule>\t<pid>\t<request base64>") until its input closes.
export const PIPE_PS =
  "$ErrorActionPreference='Stop'; Add-Type -TypeDefinition $env:EL_PIPE_CS; $T=[char]9; [Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); " +
  'while ($true) { $l = [Console]::In.ReadLine(); if ($l -eq $null) { break }; $p = $l.Split($T); ' +
  "try { $r = [ElPipe]::Call($p[0], $p[1], [uint32]$p[2], $p[3]) } catch { $r = 'E' + $T + 'failed' }; [Console]::Out.WriteLine($r); [Console]::Out.Flush() }"

export function powershellPath(env = process.env) {
  const root = env.SystemRoot || env.windir || 'C:\\Windows'
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function defaultSpawn() {
  const env = { SystemRoot: process.env.SystemRoot, windir: process.env.windir, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA, EL_PIPE_CS: PIPE_CS }
  return spawn(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PIPE_PS], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env })
}

// ---- HTTP over the checked handle ----

export function httpRequest(method, route, token, body) {
  const data = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8')
  const lines = [`${method} ${route} HTTP/1.1`, 'Host: evani-link', `Authorization: Bearer ${token}`, 'Connection: close', `Content-Length: ${data.length}`]
  if (data.length) lines.push('Content-Type: application/json')
  return Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8'), data])
}

// An HTTP/1.1 reply: its status and body text (chunked replies put together), or null when it isn't one.
export function parseHttpReply(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw ?? '')
  const end = buf.indexOf('\r\n\r\n')
  if (end < 0) return null
  const head = buf.subarray(0, end).toString('latin1').split('\r\n')
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(head[0] ?? '')
  if (!m) return null
  const headers = {}
  for (const l of head.slice(1)) {
    const i = l.indexOf(':')
    if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim()
  }
  let body = buf.subarray(end + 4)
  if (/chunked/i.test(headers['transfer-encoding'] ?? '')) {
    const parts = []
    let at = 0
    for (;;) {
      const nl = body.indexOf('\r\n', at)
      if (nl < 0) break
      const size = parseInt(body.subarray(at, nl).toString('latin1').split(';')[0], 16)
      if (!Number.isFinite(size) || size <= 0) break
      parts.push(body.subarray(nl + 2, nl + 2 + size))
      at = nl + 2 + size + 2
    }
    body = Buffer.concat(parts)
  } else if (headers['content-length'] !== undefined) {
    const n = Number(headers['content-length'])
    if (Number.isFinite(n) && n >= 0) body = body.subarray(0, n)
  }
  return { status: Number(m[1]), body: body.subarray(0, MAX_REPLY_BYTES).toString('utf8') }
}

// ---- A Mac: the agent's Unix socket ----
//
// On a Mac the agent serves its API on <settings folder>/run/api.sock (API.md 1.2). Node can't ask a Unix socket who
// serves it (getpeereid), so each request is checked from what only this user can do and what macOS says about the
// process, before the token is written:
//   1. the socket's folder is exactly <...>/run, a real folder (not a link) owned by this user with no access for
//      anyone else (mode 0700), and the socket in it is a socket owned by this user: only this user (or the Mac's
//      administrator) can put a socket there;
//   2. the process the endpoint names (the caller checked it against the fresh heartbeat) runs as this user and its
//      program is evani-link-agent, or the one exact path (`ps -o uid=,comm= -p <pid>`);
//   3. that process has the socket open (`lsof -a -p <pid> -U -F n` names it).
// Then one new connection carries the request, and the reply is read back (at most MAX_REPLY_BYTES). A different
// process on the socket gives 'agent-changed'; any failed check gives 'refused' and nothing is sent. Steps 2 and 3 are
// kept for a few seconds per process id and socket (they start two small programs); step 1 runs for every request.
export const MAC_SOCKET = /^\/[^\t\r\n]{1,900}\/run\/api\.sock$/
const MAC_ID_KEEP_MS = 5_000

function execText(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' } }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') }))
  })
}

export const MAC_DEPS = {
  uid: () => (typeof process.getuid === 'function' ? process.getuid() : -1),
  lstat: (p) => fs.promises.lstat(p),
  ps: (pid, ms) => execText('/bin/ps', ['-o', 'uid=,comm=', '-p', String(pid)], ms),
  lsof: (pid, ms) => execText('/usr/sbin/lsof', ['-a', '-p', String(pid), '-U', '-F', 'n'], ms),
  connect: (sock) => net.createConnection(sock),
  now: () => Date.now()
}

// Step 1, for the log only: '' when the socket and its folder are this user's alone.
export async function macSocketProblem(sock, d = MAC_DEPS) {
  if (!MAC_SOCKET.test(String(sock)) || sock.split('/').includes('..')) return 'not the agent’s socket'
  const uid = d.uid()
  let dir
  let s
  try {
    dir = await d.lstat(path.posix.dirname(sock))
    s = await d.lstat(sock)
  } catch {
    return 'no-socket'
  }
  if (!dir.isDirectory() || dir.isSymbolicLink()) return 'its folder isn’t a real folder'
  if (dir.uid !== uid || (dir.mode & 0o077) !== 0) return 'its folder is open to other users'
  if (!s.isSocket() || s.uid !== uid) return 'it isn’t this user’s socket'
  return ''
}

// Steps 2 and 3: '' when the process is this user's evani-link-agent (or the exact program) and has the socket open.
export async function macServerProblem(sock, exeRule, pid, d = MAC_DEPS, ms = 5_000) {
  const ps = await d.ps(pid, ms)
  const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(ps.out.split('\n').find((l) => l.trim()) ?? '')
  if (!ps.ok || !m) return 'gone'
  if (Number(m[1]) !== d.uid()) return 'it runs as another user'
  const exe = m[2]
  const exact = exeRule.includes('/')
  if (exact ? exe !== exeRule : path.posix.basename(exe) !== exeRule) return `its program is ${path.posix.basename(exe)}`
  const lsof = await d.lsof(pid, ms)
  if (!lsof.ok || !lsof.out.split('\n').some((l) => l === `n${sock}`)) return 'not-serving'
  return ''
}

// Steps 1 to 3, before anything is sent: { kind: 'ok' } | { kind: 'refused' | 'agent-changed' | 'no-pipe' | 'failed', why }.
// macCall runs it for each request; so does src/main/liveLinkCore.ts makeLinkApi on a Mac, before each of its requests,
// event lists and picture streams (security review S1): no route sends the token before it.
export async function macCheck(sock, exeRule, pid, o = {}) {
  const d = o.deps ?? MAC_DEPS
  const timeoutMs = o.timeoutMs ?? 15_000
  const seen = o.seen ?? new Map()
  if (!MAC_SOCKET.test(String(sock)) || /[\t\r\n]/.test(String(exeRule)) || !Number.isInteger(pid) || pid <= 0) return { kind: 'failed', why: 'a bad request' }
  const sp = await macSocketProblem(sock, d)
  if (sp === 'no-socket') return { kind: 'no-pipe', why: 'no such socket' }
  if (sp) return { kind: 'refused', why: sp }
  const key = `${pid}\t${sock}\t${exeRule}`
  const at = seen.get(key)
  if (!(typeof at === 'number' && d.now() - at < MAC_ID_KEEP_MS)) {
    seen.delete(key)
    const why = await macServerProblem(sock, exeRule, pid, d, Math.min(timeoutMs, 5_000))
    if (why === 'gone' || why === 'not-serving') return { kind: 'agent-changed', why: `process ${pid} doesn’t serve the socket` }
    if (why) return { kind: 'refused', why }
    seen.set(key, d.now())
  }
  return { kind: 'ok' }
}

// One request over the socket: { kind: 'ok', raw } | { kind: 'refused' | 'agent-changed' | 'no-pipe' | 'failed', why }.
export async function macCall(sock, exeRule, pid, request, o = {}) {
  const d = o.deps ?? MAC_DEPS
  const timeoutMs = o.timeoutMs ?? 15_000
  const checked = await macCheck(sock, exeRule, pid, { deps: d, timeoutMs, seen: o.seen })
  if (checked.kind !== 'ok') return checked
  return new Promise((resolve) => {
    const parts = []
    let size = 0
    let done = false
    const c = d.connect(sock)
    const finish = (r) => {
      if (done) return
      done = true
      clearTimeout(t)
      try {
        c.destroy()
      } catch {}
      resolve(r)
    }
    const t = setTimeout(() => finish({ kind: 'failed', why: 'no answer in time' }), timeoutMs)
    t.unref?.()
    c.on('connect', () => c.write(request))
    c.on('data', (b) => {
      size += b.length
      if (size > MAX_REPLY_BYTES + 65536) return finish({ kind: 'failed', why: 'the answer is too big' })
      parts.push(b)
    })
    c.on('end', () => finish({ kind: 'ok', raw: Buffer.concat(parts) }))
    c.on('close', () => finish(parts.length ? { kind: 'ok', raw: Buffer.concat(parts) } : { kind: 'failed', why: 'the socket closed' }))
    c.on('error', (e) => finish(e?.code === 'ENOENT' || e?.code === 'ECONNREFUSED' ? { kind: 'no-pipe', why: 'no such socket' } : { kind: 'failed', why: String(e?.code ?? 'error') }))
  })
}

// ---- The helper ----

// o.spawn: a test's own (the default is the hidden PowerShell); o.timeoutMs: one request; o.startMs: the first
// start (it compiles the C#); o.idleMs: let go after this long unused. On a Mac (o.platform, default this computer's)
// no helper program runs: each request is checked and sent from here (macCall; o.macDeps: a test's own).
export function createPipeHelper(o = {}) {
  const platform = o.platform ?? process.platform
  if (platform === 'darwin' && !o.spawn) {
    const seen = new Map()
    const timeoutMs = o.timeoutMs ?? 15_000
    let queue = Promise.resolve()
    const call = (sock, exeRule, pid, request) => {
      const job = queue.then(() => macCall(sock, exeRule, pid, request, { deps: o.macDeps, timeoutMs, seen }))
      queue = job.catch(() => {})
      return job
    }
    return { call, stop: () => seen.clear(), running: () => false }
  }
  const spawnIt = o.spawn ?? defaultSpawn
  const timeoutMs = o.timeoutMs ?? 15_000
  const startMs = o.startMs ?? 60_000
  const idleMs = o.idleMs ?? 60_000
  let child = null
  let ready = null // Promise<void> while starting / started
  let out = ''
  let waiting = [] // resolvers for lines, in order
  let idle = null
  let queue = Promise.resolve()

  function stop() {
    if (idle) clearTimeout(idle)
    idle = null
    const c = child
    child = null
    ready = null
    out = ''
    const w = waiting
    waiting = []
    for (const r of w) r(null)
    if (c) {
      try {
        c.stdin.end()
      } catch {}
      try {
        c.kill()
      } catch {}
    }
  }

  function start() {
    if (ready) return ready
    const c = spawnIt()
    child = c
    ready = new Promise((resolve, reject) => {
      let started = false
      const t = setTimeout(() => {
        if (!started) {
          stop()
          reject(new Error('the check did not start'))
        }
      }, startMs)
      t.unref?.()
      c.stdout.setEncoding('utf8')
      c.stdout.on('data', (s) => {
        out += s
        let i
        while ((i = out.indexOf('\n')) >= 0) {
          const line = out.slice(0, i).replace(/\r$/, '')
          out = out.slice(i + 1)
          if (!started) {
            if (line === 'ready') {
              started = true
              clearTimeout(t)
              resolve()
            }
            continue
          }
          const r = waiting.shift()
          if (r) r(line)
        }
      })
      const gone = () => {
        if (child !== c) return
        clearTimeout(t)
        stop()
        if (!started) reject(new Error('the check stopped'))
      }
      c.on('exit', gone)
      c.on('error', gone)
      c.stdin.on('error', () => {})
    })
    ready.catch(() => {})
    return ready
  }

  function once(line) {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        // No answer in time: this helper is dropped (the next request starts a new one).
        resolve(null)
        stop()
      }, timeoutMs)
      t.unref?.()
      waiting.push((l) => {
        clearTimeout(t)
        resolve(l)
      })
      try {
        child.stdin.write(`${line}\n`)
      } catch {
        resolve(null)
      }
    })
  }

  // One request. Answers { kind: 'ok', raw } | { kind: 'refused' | 'agent-changed' | 'no-pipe' | 'failed', why }.
  function call(pipe, exeRule, pid, request) {
    const job = queue.then(async () => {
      if (process.platform !== 'win32' && !o.spawn) return { kind: 'failed', why: 'the pipe can be checked on Windows only' }
      if (!/^\\\\\.\\pipe\\[A-Za-z0-9._-]{1,200}$/.test(String(pipe)) || /[\t\r\n]/.test(String(exeRule)) || !Number.isInteger(pid) || pid < 0) return { kind: 'failed', why: 'a bad request' }
      if (idle) clearTimeout(idle)
      try {
        await start()
      } catch (e) {
        return { kind: 'failed', why: String(e?.message ?? e) }
      }
      const line = await once(`${pipe}\t${exeRule}\t${pid}\t${Buffer.from(request).toString('base64')}`)
      if (child) {
        idle = setTimeout(stop, idleMs)
        idle.unref?.()
      }
      if (line === null) return { kind: 'failed', why: 'no answer in time' }
      const tab = line.indexOf('\t')
      const tag = tab < 0 ? line : line.slice(0, tab)
      const rest = tab < 0 ? '' : line.slice(tab + 1)
      if (tag === 'O') return { kind: 'ok', raw: Buffer.from(rest, 'base64') }
      if (tag === 'R') return { kind: 'refused', why: rest.slice(0, 200) }
      if (tag === 'P') return { kind: 'agent-changed', why: rest.slice(0, 200) }
      if (tag === 'N') return { kind: 'no-pipe', why: 'no such pipe' }
      return { kind: 'failed', why: rest.slice(0, 200) || 'failed' }
    })
    queue = job.catch(() => {})
    return job
  }

  return { call, stop, running: () => !!child }
}

// ---- Sharing off ----

// The shared mouse and keyboard off through the agent (API.md section 7): this PC's "Share mouse and keyboard" off,
// every linked PC's "may use this PC" off, then any control under way handed back (POST /v1/input/release). The agent
// keeps them in its own settings, so whichever copy of Evani.Link starts next starts with them off. true when the
// agent switched sharing off (or has no shared mouse and keyboard at all: an older agent answers 404).
export async function sharingOff(client) {
  return (await sharingOffKept(client, Date.now(), { identity: false })).ok
}

const PEER_ID = /^[0-9a-f]{64}$/i
const DEVICE_ID = /^[A-Za-z0-9_-]{8,128}$/
const peersOf = (state) => (Array.isArray(state?.peers) ? state.peers : [])
const idsOf = (list) => [...new Set(list.map((x) => String(x ?? '').toLowerCase()).filter((id) => PEER_ID.test(id)))].slice(0, 64)
const allowedIds = (state) => peersOf(state).filter((p) => p?.allowed === true).map((p) => String(p?.id ?? '')).filter((id) => PEER_ID.test(id))

// What was shared just before it was switched off, so switching Evani.Link on again can put exactly that back
// (sharingBack): { v: 2, enabled, allowed: [peer ids], paired: [the PCs paired then], clipboard, device: this PC's
// Evani.Link identity, offAt: when (ms) }. Null when nothing was shared, or the agent has no shared mouse and keyboard.
// Without this PC's identity or a time it could never be put back (security review S2), so it isn't kept either.
export function sharingWas(state, o = {}) {
  if (!state || typeof state !== 'object') return null
  const device = String(o.device ?? '')
  const offAt = Number(o.offAt)
  if (!DEVICE_ID.test(device) || !Number.isFinite(offAt) || offAt <= 0) return null
  const was = {
    v: 2,
    enabled: state.enabled === true,
    allowed: idsOf(allowedIds(state)),
    paired: idsOf(peersOf(state).map((p) => p?.id)),
    clipboard: state.clipboard === true,
    device,
    offAt
  }
  return was.enabled || was.allowed.length ? was : null
}

// A kept record, as read back from Evani.App's own file: only these fields, only ids of the right shape; a note
// without this PC's Evani.Link identity or its time (an older note) is no note at all (security review S2).
export function parseSharingWas(text) {
  try {
    const j = typeof text === 'string' ? JSON.parse(text) : text
    if (!j || typeof j !== 'object' || j.v !== 2) return null
    const device = typeof j.device === 'string' ? j.device : ''
    const offAt = typeof j.offAt === 'number' ? j.offAt : NaN
    if (!DEVICE_ID.test(device) || !Number.isFinite(offAt) || offAt <= 0) return null
    const paired = idsOf(Array.isArray(j.paired) ? j.paired : [])
    // Only PCs that were paired when it was switched off (security review S4).
    const allowed = idsOf(Array.isArray(j.allowed) ? j.allowed : []).filter((id) => paired.includes(id))
    const was = { v: 2, enabled: j.enabled === true, allowed, paired, clipboard: j.clipboard === true, device, offAt }
    return was.enabled || was.allowed.length ? was : null
  } catch {
    return null
  }
}

// sharingOff, also saying what was shared before (sharingWas, with this PC's Evani.Link identity from /v1/status and
// the time `now`): { ok, was }. identity: false (sharingOff, the uninstaller's step): nothing is noted, so no status read.
export async function sharingOffKept(client, now = Date.now(), o = {}) {
  let state
  try {
    state = await client.call('GET', '/v1/input')
  } catch (e) {
    return { ok: e?.status === 404, was: null }
  }
  let device = ''
  if (o.identity !== false) {
    try {
      device = String((await client.call('GET', '/v1/status'))?.device?.id ?? '')
    } catch {}
  }
  const was = sharingWas(state, { device, offAt: now })
  try {
    await client.call('PUT', '/v1/input', { enabled: false })
  } catch {
    return { ok: false, was: null }
  }
  const ids = allowedIds(state)
  let all = true
  for (const id of ids) {
    try {
      await client.call('PUT', '/v1/input', { peers: [{ id, allowed: false }] })
    } catch (e) {
      // A PC no longer paired can't use this one anyway.
      if (e?.code !== 'unknown_peer') all = false
    }
  }
  try {
    await client.call('POST', '/v1/input/release')
  } catch {}
  return { ok: all, was }
}

// Switched on again: the shared mouse and keyboard back as they were before it was switched off (`was`, sharingWas),
// through the agent that runs now. Only on this same PC's Evani.Link (its identity, security review S2), and only while
// the agent has them exactly as Evani.App left them: sharing off, no PC ticked (bar any this routine ticked on an
// earlier try, `o.mine`), "Share what I copy" as it was. Anything else is the owner's own change (security review S1)
// and nothing is changed. Only PCs paired when it went off and still paired now, and not paired again since
// (`paired_unix`), are ticked; nothing else (sides, hotkeys) is touched. `o.check()` is asked before the first change
// and again just before sharing goes on (no pairing under way, security review S3); a no undoes what it ticked. A
// switch-on the agent refuses leaves nothing ticked (security review S7).
// 'done' (back, or nothing to do), 'retry' (the agent didn't answer, or not now: try again at the next look),
// 'refused' (the agent said no, e.g. premium_needed), 'changed' (the owner changed it himself) or 'other-pc' (another
// Evani.Link identity answers): all but 'retry' mean the record goes.
export async function sharingBack(client, was, o = {}) {
  if (!was || (!was.enabled && !was.allowed?.length)) return 'done'
  const mine = o.mine instanceof Set ? o.mine : new Set()
  const check = typeof o.check === 'function' ? o.check : async () => true
  let st
  try {
    st = await client.call('GET', '/v1/status')
  } catch {
    return 'retry'
  }
  if (!was.device || String(st?.device?.id ?? '') !== was.device) return 'other-pc'
  let state
  try {
    state = await client.call('GET', '/v1/input')
  } catch (e) {
    return e?.status === 404 ? 'done' : 'retry'
  }
  if (state?.enabled === true) return 'changed'
  if (peersOf(state).some((p) => p?.allowed === true && !mine.has(String(p?.id ?? '').toLowerCase()))) return 'changed'
  if (typeof state?.clipboard === 'boolean' && typeof was.clipboard === 'boolean' && state.clipboard !== was.clipboard) return 'changed'
  // When each PC was paired (Evani.Link's /v1/peers paired_unix): one paired again after the off is a new link.
  let since = new Map()
  try {
    const list = (await client.call('GET', '/v1/peers'))?.peers
    since = new Map((Array.isArray(list) ? list : []).map((p) => [String(p?.id ?? '').toLowerCase(), Number(p?.paired_unix)]))
  } catch {
    return 'retry'
  }
  const offSec = Number(was.offAt) / 1000
  const listed = new Map(peersOf(state).map((p) => [String(p?.id ?? '').toLowerCase(), p]))
  const wanted = []
  for (const raw of was.allowed ?? []) {
    const id = String(raw).toLowerCase()
    const p = listed.get(id)
    if (!p || !(was.paired ?? []).includes(id) || !since.has(id)) continue
    const at = since.get(id)
    if (Number.isFinite(at) && at > offSec) continue
    wanted.push(p)
  }
  // Undo what this routine ticked, so the agent is left as Evani.App left it; a PC it couldn't untick stays in `mine`.
  const undo = async () => {
    for (const id of [...mine]) {
      try {
        await client.call('PUT', '/v1/input', { peers: [{ id: String(listed.get(id)?.id ?? id), allowed: false }] })
        mine.delete(id)
      } catch (e) {
        if (e?.code === 'unknown_peer') mine.delete(id)
      }
    }
  }
  if (!(await check())) {
    await undo()
    return 'retry'
  }
  let refused = false
  for (const p of wanted) {
    if (p.allowed === true) continue
    const id = String(p.id)
    try {
      await client.call('PUT', '/v1/input', { peers: [{ id, allowed: true }] })
      mine.add(id.toLowerCase())
    } catch (e) {
      if (!e?.status) {
        await undo()
        return 'retry'
      }
      if (e?.code !== 'unknown_peer') refused = true
    }
  }
  if (was.enabled) {
    if (!(await check())) {
      await undo()
      return 'retry'
    }
    try {
      await client.call('PUT', '/v1/input', { enabled: true })
    } catch (e) {
      await undo()
      return e?.status ? 'refused' : 'retry'
    }
  }
  mine.clear()
  return refused ? 'refused' : 'done'
}

// ---- A client for one agent ----

// ep: { address, token, pid } from api-endpoint.json and api-token (the caller checked pid against the fresh
// heartbeat). exeRule: AGENT_EXE, or the one exact program path to accept. Rejects with { status, code, message }:
// status 0 and code 'not_our_agent' (the check failed: nothing sent), 'agent_changed' (another process serves the
// pipe now), 'not_running' (no pipe, no answer).
export function makeCheckedClient(ep, helper, exeRule = AGENT_EXE) {
  return {
    async call(method, route, body) {
      const r = await helper.call(ep.address, exeRule, ep.pid, httpRequest(method, route, ep.token, body))
      if (r.kind === 'refused') throw { status: 0, code: 'not_our_agent', message: '', why: r.why }
      if (r.kind === 'agent-changed') throw { status: 0, code: 'agent_changed', message: '', why: r.why }
      if (r.kind !== 'ok') throw { status: 0, code: 'not_running', message: '', why: r.why }
      const reply = parseHttpReply(r.raw)
      if (!reply) throw { status: 0, code: 'unreadable', message: '' }
      if (reply.status >= 300) {
        try {
          const j = JSON.parse(reply.body)
          throw { status: reply.status, code: String(j?.error?.code ?? ''), message: String(j?.error?.message ?? '').slice(0, 400) }
        } catch (e) {
          if (e && typeof e === 'object' && 'status' in e) throw e
          throw { status: reply.status, code: '', message: '' }
        }
      }
      if (!reply.body) return null
      try {
        return JSON.parse(reply.body)
      } catch {
        throw { status: reply.status, code: 'unreadable', message: '' }
      }
    }
  }
}
