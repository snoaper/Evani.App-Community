// A synced project's mail domains and their sign-ins, on every PC it is synced with (SAFE-45, docs/sync-with.md
// section 12). The work is mailSyncCore.ts; this wires it to the mail store (mail.ts), the sync engine
// (projectSync.ts) and the chat. What both PCs agreed on is kept in mail-data/sync-state.bin, encrypted with Windows'
// own encryption as the mail secrets are (its hashes cover the sign-ins); agents can't reach mail-data
// (dataGuardCore.ts). A test copy (headless) never talks to Evani.Link, so this does nothing there.

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { app, BrowserWindow } from 'electron'
import * as chat from './chat'
import { headless } from './health'
import { getState } from './store'
import { writeFileAtomicSync } from './atomicWriteCore'
import { mailForSync } from './mail'
import { setMailReceiver, syncEngineForMail } from './projectSync'
import { createMailSync, type MailSync } from './mailSyncCore'

const CHECK_MS = 30_000
let sync: MailSync | null = null
let timer: ReturnType<typeof setInterval> | null = null

const stateFile = (): string => path.join(mailForSync.dir(), 'sync-state.bin')

export function registerMailSync(): void {
  if (sync || headless) return
  const engine = syncEngineForMail()
  sync = createMailSync({
    store: mailForSync.store(),
    me: () => engine.mailMe(),
    peers: (projectId) => engine.mailPeers(projectId),
    projects: () => engine.mailProjects(),
    bound: (projectId) => engine.mailBound(projectId),
    send: (pc, projectId, body) => engine.mailSend(pc, projectId, body),
    load: () => {
      if (!mailForSync.canEncrypt()) throw new Error('not ready yet') // read again at the next look
      try {
        if (!fs.existsSync(stateFile())) return null
        return JSON.parse(mailForSync.decrypt(fs.readFileSync(stateFile())))
      } catch {
        return null // unreadable: start afresh (the PCs simply agree again)
      }
    },
    save: (v) => {
      if (!mailForSync.canEncrypt()) throw new Error('this PC can’t encrypt it')
      fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
      writeFileAtomicSync(stateFile(), mailForSync.encrypt(JSON.stringify(v)))
    },
    now: Date.now,
    newId: () => randomBytes(16).toString('hex'),
    notify: (projectId, key, text) => {
      if (!chat.chatHasItem(projectId, key)) chat.postItem(projectId, { kind: 'notice', id: key, text, tone: 'info' })
    },
    mask: (values) => mailForSync.mask(values),
    applied: (projectId) => mailForSync.applied(projectId),
    changed: (projectId) => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('projectSync:changed', projectId)
    },
    closeAccount: (accountId) => mailForSync.closeAccount(accountId),
    projectName: (projectId) => getState().projects.find((p) => p.id === projectId)?.name ?? null,
    // The owner's own card in the project's chat (opened quietly when it isn't open); only his click answers it.
    offerRemove: async (projectId, words) => {
      const r = await chat.askOwnerChoiceInChat(projectId, {
        agentId: 'orchestrator',
        label: words.label,
        detail: words.detail,
        step: { tool: 'mail-sync-copied', category: 'irreversible', why: 'It removes mail sign-ins from this PC' },
        allowLabel: 'Remove them',
        declineLabel: 'Keep them',
        userOnly: true,
        suggest: { pick: 'decline', why: 'Keeping them changes nothing; remove them if this PC is no longer yours to use' }
      })
      if (r.by !== 'user') return 'unseen'
      return r.choice === 'no' ? 'no' : 'yes'
    },
    // The owner's card when both PCs changed the same mail item (SAFE-45): his one click picks the PC whose version
    // both use. Taken away (the clash was settled on the other PC): the card leaves the chat, nobody's answer.
    askWhich: async (projectId, words, signal) => {
      let itemId = ''
      const r = await chat.askOwnerChoiceInChat(
        projectId,
        {
          agentId: 'orchestrator',
          label: words.label,
          detail: words.detail,
          step: { tool: 'mail-sync-both-changed', category: 'irreversible', why: 'It replaces one PC’s mail settings with the other’s' },
          allowLabel: `Use ${words.theirs}’s`,
          declineLabel: 'Use this PC’s',
          allowedLabel: `Using ${words.theirs}’s on both`,
          declinedLabel: 'Using this PC’s on both',
          userOnly: true,
          // Only when this PC's own evidence shows its copy is older is the other PC's suggested; otherwise neither
          // is (the card names when each PC last changed its copy, and he picks).
          ...(words.recommend === 'theirs' ? { suggest: { pick: 'allow' as const, why: `This PC’s copy looks older, restored from a backup; ${words.theirs}’s is likely the newer one` } } : {})
        },
        signal,
        (id) => void (itemId = id)
      )
      if (signal.aborted && itemId) chat.removeChatItem(projectId, itemId)
      if (r.by !== 'user') return 'unseen'
      return r.choice === 'no' ? 'mine' : 'theirs'
    },
    log: (line) => console.log(`[mail] ${line}`)
  })
  const s = sync
  setMailReceiver({ receive: (from, projectId, body) => s.receive(from, projectId, body), view: (projectId, pc) => s.view(projectId, pc) })
  app.whenReady().then(() => {
    mailForSync.onSaved(() => s.storeSaved())
    const look = (): void => void s.check().catch((e) => console.error(`[mail] sync check failed: ${(e as Error)?.message ?? e}`))
    // A first look straight away, before the owner or an agent can change any mail: an older copy of the mail list
    // put back while Evani.App was closed is noted as older, and a change made after the start is a change (SAFE-45).
    look()
    timer = setInterval(look, CHECK_MS)
    timer.unref?.()
  })
}

export function mailSyncOnQuit(): void {
  if (timer) clearInterval(timer)
  timer = null
  sync?.stop()
}
