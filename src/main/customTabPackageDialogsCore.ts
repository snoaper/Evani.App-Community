import path from 'node:path'
import type { dialog } from 'electron'
import { CUSTOM_TAB_ID_RE } from '../shared/customTabs'
import type { TabExportResult, TabPackageResult } from '../shared/customTabSharing'

// Pure boundary: production passes Electron's real dialogs, tests pass synthetic
// answers. There is no renderer-supplied filesystem path or activation channel.
export function tabPackageDialogs(deps: { dialogs: Pick<typeof dialog, 'showSaveDialog' | 'showOpenDialog'>; exportZip(id: unknown): Buffer; stage(zip: Buffer, projectId: unknown): TabPackageResult; write(file: string, zip: Buffer): void; read(file: string): Buffer }) {
  return {
    async export(id: unknown): Promise<TabExportResult> {
      if (typeof id !== 'string' || !CUSTOM_TAB_ID_RE.test(id)) throw new Error('Choose an installed custom tab.')
      const result = await deps.dialogs.showSaveDialog({ title: 'Download custom tab ZIP', defaultPath: `${id}.zip`, filters: [{ name: 'Custom tab ZIP', extensions: ['zip'] }] })
      if (result.canceled || !result.filePath) return { cancelled: true }
      deps.write(result.filePath, deps.exportZip(id))
      return { cancelled: false, name: path.basename(result.filePath) }
    },
    async import(projectId: unknown): Promise<TabPackageResult> {
      if (typeof projectId !== 'string' || projectId.length > 200) throw new Error('Choose a project for its review task.')
      const result = await deps.dialogs.showOpenDialog({ title: 'Import custom tab ZIP for review', filters: [{ name: 'Custom tab ZIP', extensions: ['zip'] }], properties: ['openFile'] })
      if (result.canceled || !result.filePaths.length) return { cancelled: true }
      if (result.filePaths.length !== 1) throw new Error('Choose one ZIP at a time.')
      return deps.stage(deps.read(result.filePaths[0]), projectId)
    }
  }
}
