// ASK-22 (src/shared/cardChange.ts): an update or deploy approval card's "What changes" line, above its choices, and its
// Before and After side by side in one expandable viewer inside the chat thread. The viewer is the chat's own
// (ChatEmbedView.tsx, the one show_in_chat uses), not a second one: closed it is one "Open here" row naming Before and
// After; a click opens both right there in the chat, each with its own Open full size. Technical detail never shows here
// (it is under the card's closed Details).

import type { CardChange } from '../../../shared/cardChange'
import { CHANGE_WORDS } from '../../../shared/cardChange'
import ChatEmbedView from './ChatEmbedView'

export default function CardChangeView({ projectId, change }: { projectId: string; change: CardChange }) {
  return (
    <div className="ask-card-change" data-test="ask-change">
      <div className="ask-card-summary ask-card-change-line" data-test="ask-change-line">
        <strong>{CHANGE_WORDS.label}:</strong> {change.summary}
      </div>
      {change.embed ? (
        <div className="ask-card-change-viewer" data-test="ask-change-viewer">
          <ChatEmbedView projectId={projectId} embed={change.embed} />
        </div>
      ) : (
        // Kept nowhere (an older card, or its pictures couldn't be kept): the two lines, side by side.
        <div className="ask-card-change-sides" data-test="ask-change-sides">
          {(['before', 'after'] as const).map((which) => (
            <div key={which} className="ask-card-change-side">
              <strong>{which === 'before' ? CHANGE_WORDS.before : CHANGE_WORDS.after}</strong>
              <span>{change[which].text ?? '—'}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
