// Where the registry's shadow lines go (src/shared/toolsShadow.ts): Evani.App's logs/tools-shadow.jsonl, one JSON
// line per served tool list that differs from or matches the one list (names only), rolled over at 256 KB.
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { setToolsShadowSink, type CapabilityShadowNote, type ChainNote, type CodexRuntimeShadowNote, type DeskShadowNote, type DirectShadowNote, type PacketShadowNote, type ReportsShadowNote, type ShadowLine, type StartShadowNote, type ConformanceShadowNote, type FormatBridgeShadowNote } from '../shared/toolsShadow'

export function registerToolsShadowLog(): void {
  setToolsShadowSink((line: ShadowLine | ChainNote | DeskShadowNote | DirectShadowNote | CapabilityShadowNote | PacketShadowNote | CodexRuntimeShadowNote | StartShadowNote | ReportsShadowNote | ConformanceShadowNote | FormatBridgeShadowNote) => {
    try {
      const file = path.join(app.getPath('userData'), 'logs', 'tools-shadow.jsonl')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl'))
      fs.appendFileSync(file, JSON.stringify(line) + '\n')
    } catch {
      // A log line is never worth a failed session.
    }
  })
}
