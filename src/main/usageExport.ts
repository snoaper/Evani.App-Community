// Settings > Usage value > Export CSV: daily and weekly totals per model, with
// the plan readings and value per 1% (see shared/usageHistory.ts historyCsv).

import { app, dialog, type BrowserWindow } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { usageHistoryCsv } from './usageHistory'

// Returns the file written, or null if you cancelled. `account`: whose history (default Account 1).
export async function exportUsageCsv(win: BrowserWindow | null, account?: string): Promise<string | null> {
  const csv = await usageHistoryCsv(account)
  const day = new Date().toISOString().slice(0, 10)
  const options = {
    title: 'Export usage history',
    defaultPath: path.join(app.getPath('documents'), `claude-usage-${account && account !== 'default' ? `${account}-` : ''}${day}.csv`),
    filters: [{ name: 'CSV', extensions: ['csv'] }]
  }
  const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return null
  await fs.promises.writeFile(result.filePath, csv, 'utf8')
  return result.filePath
}
