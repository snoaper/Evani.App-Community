// Where a safety-check stop (or a model-switch note) came from, under the notice or on
// its card: "From “<job>”: “<first words>”". The job's name opens its thread; the words
// jump to the stopped message in this chat (ChatMessages listens for the event). Then,
// plainly, whether you need to do anything (src/shared/noticeSource.ts).

import type { NoticeSource } from '../../../shared/noticeSource'

export const SHOW_CHAT_ITEM = 'vibedeck:show-chat-item'

export default function NoticeSourceLine({ source, next, projectId }: { source?: NoticeSource; next?: string; projectId?: string }) {
  if (!source && !next) return null
  const openThread = source?.threadId && projectId ? () => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId, agentId: source.threadId } })) : undefined
  const showItem = source?.itemId && projectId ? () => window.dispatchEvent(new CustomEvent(SHOW_CHAT_ITEM, { detail: { projectId, itemId: source.itemId } })) : undefined
  return (
    <div className="notice-source" data-test="notice-source">
      {source && (
        <span>
          From{' '}
          {openThread ? (
            <button type="button" className="notice-source-link" title="Open this job’s thread" onClick={openThread} data-test="notice-source-thread">
              “{source.label}”
            </button>
          ) : (
            <span>“{source.label}”</span>
          )}
          {source.words && (
            <>
              {': '}
              {showItem ? (
                <button type="button" className="notice-source-link" title="Show the message it stopped" onClick={showItem} data-test="notice-source-message">
                  “{source.words}”
                </button>
              ) : (
                <span>“{source.words}”</span>
              )}
            </>
          )}
          {!source.words && showItem && (
            <>
              {' '}
              <button type="button" className="notice-source-link" onClick={showItem} data-test="notice-source-message">
                (show the message)
              </button>
            </>
          )}
        </span>
      )}
      {next && <span className="notice-source-next"> {next}</span>}
    </div>
  )
}
