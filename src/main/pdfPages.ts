// One page of a PDF as a phone-sized picture, for a card's PDF on the paired phone (src/shared/phoneMedia.ts; the owner,
// 2026-11-17: every card answerable on the phone). A phone's browser and the Android app can't draw a PDF inside the
// page, so the PC draws one page at a time with Windows' own PDF reader (Windows.Data.Pdf), in a hidden PowerShell with
// no window, and sends the picture over the sealed link.
//
// - One page is drawn at a time, whoever asks (a queue): a long PDF never runs several drawers side by side.
// - Each drawing stops after DRAW_TIMEOUT_MS (its own process, stopped by its PID).
// - The last few pages drawn are kept in memory (keyed by the file's path, size, date and the page) so paging back and
//   forth doesn't draw again; nothing is written to disk.
// - Where Windows can't draw it (another system, a damaged or locked PDF), the answer is null: the phone then fetches
//   the PDF's bytes to keep instead.
// The file's path goes to PowerShell in an environment variable, never inside the script text.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_PDF_PAGE_BYTES } from '../shared/phoneMedia'

const DRAW_TIMEOUT_MS = 30_000
const KEEP = 8

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$m = [System.WindowsRuntimeSystemExtensions].GetMethods()
$asOp = ($m | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
$asAct = ($m | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
function AwaitOp($op, [type]$t) { $k = $asOp.MakeGenericMethod($t).Invoke($null, @($op)); [void]$k.Wait(-1); $k.Result }
function AwaitAct($op) { $k = $asAct.Invoke($null, @($op)); [void]$k.Wait(-1) }
[void][Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
[void][Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
[void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$file = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:EVANI_PDF_FILE)) ([Windows.Storage.StorageFile])
$doc = AwaitOp ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
$n = [int]$env:EVANI_PDF_PAGE
[Console]::Out.WriteLine('PAGES ' + $doc.PageCount)
if ($n -ge $doc.PageCount) { exit 0 }
$page = $doc.GetPage($n)
$s = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
$o = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
$o.DestinationWidth = [uint32]$env:EVANI_PDF_WIDTH
AwaitAct ($page.RenderToStreamAsync($s, $o))
$r = [Windows.Storage.Streams.DataReader]::new($s.GetInputStreamAt(0))
[void](AwaitOp ($r.LoadAsync([uint32]$s.Size)) ([uint32]))
$b = New-Object byte[] $s.Size
$r.ReadBytes($b)
[Console]::Out.WriteLine('PNG ' + [Convert]::ToBase64String($b))
`
const ENCODED = Buffer.from(SCRIPT, 'utf16le').toString('base64')

type Drawn = { pages: number; png: Buffer }
const kept = new Map<string, Drawn>()
let queue: Promise<unknown> = Promise.resolve()

function drawOnce(file: string, page: number, width: number): Promise<Drawn | null> {
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      // (Windows' reader wants a full path with back slashes.)
      env: { ...process.env, EVANI_PDF_FILE: path.resolve(file), EVANI_PDF_PAGE: String(page), EVANI_PDF_WIDTH: String(width) }
    })
    const finish = (v: Drawn | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(v)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // already gone
      }
      finish(null)
    }, DRAW_TIMEOUT_MS)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      out += d
      if (out.length > MAX_PDF_PAGE_BYTES * 2) {
        child.kill()
        finish(null)
      }
    })
    child.on('error', () => finish(null))
    child.on('close', () => {
      const pages = Number(/^PAGES (\d+)\s*$/m.exec(out)?.[1] ?? NaN)
      const png = /^PNG ([A-Za-z0-9+/=]+)\s*$/m.exec(out)?.[1]
      if (!Number.isInteger(pages) || pages < 1) return finish(null)
      finish({ pages, png: png ? Buffer.from(png, 'base64') : Buffer.alloc(0) })
    })
  })
}

// One page (from 0), drawn `width` pixels wide; null where Windows can't draw it. `pages` is the PDF's page count.
export async function pdfPage(file: string, page: number, width: number): Promise<Drawn | null> {
  if (process.platform !== 'win32') return null
  const st = await fs.promises.stat(file)
  const id = `${file}|${st.size}|${st.mtimeMs}|${page}|${width}`
  const hit = kept.get(id)
  if (hit) {
    kept.delete(id)
    kept.set(id, hit)
    return hit
  }
  const run = queue.then(() => drawOnce(file, page, width))
  queue = run.catch(() => undefined)
  const drawn = await run
  if (!drawn) return null
  if (drawn.png.length) {
    kept.set(id, drawn)
    while (kept.size > KEEP) kept.delete(kept.keys().next().value as string)
  }
  return drawn
}
