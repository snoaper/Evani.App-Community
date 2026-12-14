// The project side while an earlier web chat with no project is open: one the start-up move into
// Chats (src/main/quickChatsCore.ts) had to leave where it was. It still works; new ones are Chats.
// (The file keeps its old name: tests and the release tools know it by it.)

import { useEffect, useState } from 'react'
import type { AppState } from '../../../shared/types'
import { api, errorText } from '../util'
import { SIDEBAR_TIPS } from '../../../shared/quickChats'

export default function LobbyPanel({ onStateChange }: { onStateChange: (state: AppState) => void }) {
  const [folder, setFolder] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    api.lobbyDir().then(setFolder).catch(() => {})
  }, [])
  return (
    <div className="start-screen lobby-panel">
      <h2>Earlier chat</h2>
      <p className="muted">
        A chat from before Chats, not about one project. It is also at claude.ai/code and in the Claude app on your phone while
        Evani.App is running.
      </p>
      {folder && <p className="muted small">It works in {folder}</p>}
      <p className="muted small">Chats: {SIDEBAR_TIPS.chats.toLowerCase()}.</p>
      {error && <p className="error-line small">{error}</p>}
      <button className="primary" onClick={() => api.createChat().then(onStateChange, (e) => setError(errorText(e)))}>
        Start a new chat
      </button>
    </div>
  )
}
