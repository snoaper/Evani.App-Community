// "Send to Evani support": the popup's side in the main process (the logic is
// in supportReportCore.ts, the words and queue in shared/supportReport.ts).
//
//   support:pending   crash and error reports to offer (read only)
//   support:preview   the redacted text "What will be sent" shows
//   support:send      sends it, only ever from the popup's Send / Try again
//   support:done      Not now / Close: that crash report isn't offered again
//
// Sending goes to the Evani server (EvaniPlatformClient.sendSupportReport), which
// emails support@evani.app. It runs in the background: fetch is asynchronous and
// the redaction takes milliseconds, so neither the window nor this process waits.
// State: <userData>/support-reports/state.json (what was answered).

import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { reportsForSupport, supportMeta } from './crashReport'
import { getClient } from './evaniPlatform'
import { redactSecrets } from './secretRedact'
import { createSupportService, type SupportService, type SupportState } from './supportReportCore'
import * as update from './update'
import type { SupportSource } from '../shared/supportReport'

const stateFile = () => path.join(app.getPath('userData'), 'support-reports', 'state.json')

function userName(): string {
  try {
    return os.userInfo().username
  } catch {
    return process.env.USERNAME || process.env.USER || ''
  }
}

let service: SupportService | null = null
function svc(): SupportService {
  service ??= createSupportService({
    updateResult: (id) => {
      const r = update.getUpdateStatus().lastResult
      return r && r.id === id && r.result === 'failed' ? r : null
    },
    updateReport: (id) => update.readUpdateReport(id),
    crashReports: reportsForSupport,
    meta: () => {
      const m = supportMeta()
      return { app: { version: m.app.version, ...(m.app.build ? { build: m.app.build } : {}) }, os: m.os }
    },
    redact: () => ({ home: os.homedir(), username: userName(), vault: redactSecrets }),
    post: (payload) => getClient().sendSupportReport({ ...payload }),
    loadState: () => {
      try {
        return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as SupportState
      } catch {
        return null
      }
    },
    saveState: (s) => {
      try {
        fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
        fs.writeFileSync(`${stateFile()}.tmp`, JSON.stringify(s))
        fs.renameSync(`${stateFile()}.tmp`, stateFile())
      } catch {
        // next time
      }
    },
    now: Date.now
  })
  return service
}

function sourceOf(v: unknown): SupportSource {
  const s = v as { kind?: unknown; id?: unknown } | null
  const id = typeof s?.id === 'string' ? s.id.slice(0, 120) : ''
  if (!id || (s?.kind !== 'update' && s?.kind !== 'crash')) throw new Error('Unknown report.')
  return { kind: s.kind, id }
}

export function registerSupportReport(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('support:pending', () => svc().pending())
  handle('support:preview', (source: unknown) => svc().preview(sourceOf(source)))
  handle('support:send', (source: unknown) => svc().send(sourceOf(source)))
  handle('support:done', (source: unknown, outcome: unknown) => svc().done(sourceOf(source), outcome === 'sent' ? 'sent' : 'dismissed'))
}
