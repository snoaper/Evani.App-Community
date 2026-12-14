// "Archive (imported)" under an account's folders in the Mail tab (MailPanel.tsx):
// the imported folder tree with counts, a one-line import progress, and the
// "Import old mail…" link that opens MailImportDialog. Imported mail is kept as
// its own tree rather than merged into the live folders, so it is always clear
// what is on the server and what is the local copy.

import { useEffect, useRef, useState } from 'react'
import { api } from '../util'
import type { MailAccountView } from '../../../shared/mail'
import { ARCHIVE_TREE_NAME, progressLine, type ArchiveFolder, type ImportProgress } from '../../../shared/mailArchive'
import MailImportDialog from './MailImportDialog'
import '../mailArchive.css'

const ICON: Record<string, string> = {
  inbox: '📥',
  sent: '📤',
  drafts: '📝',
  trash: '🗑',
  junk: '⚠',
  archive: '🗄',
  all: '📚',
  flagged: '⭐'
}

const ACTIVE = new Set<ImportProgress['state']>(['planning', 'running', 'paused', 'waiting', 'error'])

interface Props {
  projectId: string
  account: MailAccountView
  selected: string | null // the archive folder shown ('' all of it), or null for live mail
  onPick: (folder: string) => void
}

export default function MailArchiveSide({ projectId, account, selected, onPick }: Props) {
  const [folders, setFolders] = useState<ArchiveFolder[]>([])
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [dialog, setDialog] = useState(false)
  const [open, setOpen] = useState(() => localStorage.getItem(`mail:archiveOpen:${account.id}`) !== '0')
  const lastLoad = useRef(0)

  const loadFolders = async () => {
    lastLoad.current = Date.now()
    try {
      setFolders(await api.mailArchiveFolders(projectId, account.id))
    } catch {
      setFolders([])
    }
  }

  useEffect(() => {
    let live = true
    setFolders([])
    setProgress(null)
    void loadFolders()
    api
      .mailImportStatus(projectId, account.id)
      .then((p) => live && setProgress(p))
      .catch(() => {})
    const off = api.onMailImportProgress((p) => {
      if (p.accountId !== account.id) return
      setProgress(p)
      // New folders and counts while it runs, without asking on every message.
      if (!ACTIVE.has(p.state) || Date.now() - lastLoad.current > 2500) void loadFolders()
    })
    return () => {
      live = false
      off()
    }
  }, [projectId, account.id])

  const toggle = () => {
    localStorage.setItem(`mail:archiveOpen:${account.id}`, open ? '0' : '1')
    setOpen(!open)
  }

  const active = !!progress && ACTIVE.has(progress.state)

  return (
    <div className="mail-archive-side" data-test="mail-archive-side">
      {folders.length > 0 && (
        <>
          <div
            className={`mail-folder mail-archive-head${selected === '' ? ' selected' : ''}`}
            onClick={() => onPick('')}
            title="Your imported mail, kept on this computer"
            data-test="mail-archive-head"
          >
            <button
              className="mail-archive-twisty"
              aria-label={open ? 'Hide imported folders' : 'Show imported folders'}
              aria-expanded={open}
              onClick={(e) => {
                e.stopPropagation()
                toggle()
              }}
            >
              {open ? '▾' : '▸'}
            </button>
            <span className="ellipsis">{ARCHIVE_TREE_NAME}</span>
          </div>
          {open &&
            folders.map((f) => (
              <div
                key={f.path}
                className={`mail-folder${selected === f.path ? ' selected' : ''}`}
                style={{ paddingLeft: 24 + Math.min(f.depth, 4) * 12 }}
                onClick={() => onPick(f.path)}
                title={f.path}
                data-test="mail-archive-folder"
                data-path={f.path}
              >
                <span className="mail-folder-icon" aria-hidden="true">
                  {(f.special && ICON[f.special]) || '📁'}
                </span>
                <span className="ellipsis">{f.name}</span>
                {f.count > 0 && <span className="mail-archive-count">{f.count.toLocaleString('en-GB')}</span>}
              </div>
            ))}
        </>
      )}
      {active && progress && (
        <button className="mail-archive-progress" onClick={() => setDialog(true)} title="See the import" data-test="mail-archive-progress">
          <span className="mail-import-bar small" aria-hidden="true">
            <span
              style={{
                width: `${progress.total ? Math.min(100, (progress.done / progress.total) * 100) : 0}%`
              }}
            />
          </span>
          <span className="muted small">{progressLine(progress)}</span>
        </button>
      )}
      {/* A Cloudflare inbox too: it can take an Outlook data file (the dialog offers only that there). */}
      <button
        className="text-button mail-import-link"
        onClick={() => setDialog(true)}
        title={account.cloudflare ? 'Bring in old mail from an Outlook data file (.pst)' : undefined}
        data-test="mail-import-open"
      >
        {active ? 'Import progress…' : 'Import old mail…'}
      </button>
      {dialog && (
        <MailImportDialog
          projectId={projectId}
          account={account}
          progress={progress}
          onProgress={(p) => {
            setProgress(p)
            void loadFolders()
          }}
          onClose={() => setDialog(false)}
        />
      )}
    </div>
  )
}
