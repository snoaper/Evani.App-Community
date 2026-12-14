// A thread's final report in its Threads row, formatted like the chat's
// replies (Markdown), with "Show more" for long ones (src/shared/reportPreview.ts).

import { memo, useMemo, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { reportPreview } from '../../../shared/reportPreview'
import BrowserLink from './BrowserLink'
import { ReplyKey, replyComponentsPlain } from './ReplyBlocks'
import { LocalArtifactScope, artifactUrlTransform, LocalArtifactPicture } from './LocalArtifact'

const links = { img: LocalArtifactPicture, a: ({ href, children }: { href?: string; children?: React.ReactNode }) => <BrowserLink href={href}>{children}</BrowserLink> }
// A worker's update in its thread view: its pictures are shown under it, with their progress notes (ThreadMedia.tsx).
const NoPicture = () => null

// `replyKey`: the thread's message box key (replyStore.ts): with it each part of the report has a Reply button.
// Memoised (all props are plain values): the Threads list re-renders on every activity change,
// and re-parsing each open report's Markdown each time made it slow (perf review 2026-10-21).
// `picturesBelow`: the update's pictures are drawn under it, not in its text. `whole`: never cut to a preview (a
// reviewer's upgrade brief in a Visual review box).
export default memo(function ThreadReport({ text, truncated, replyKey, projectId, projectPath, picturesBelow, whole }: { text: string; truncated?: boolean; replyKey?: string; projectId?: string; projectPath?: string; picturesBelow?: boolean; whole?: boolean }) {
  const [full, setFull] = useState(false)
  const components = useMemo(() => {
    const base = replyKey ? replyComponentsPlain : links
    return picturesBelow ? { ...base, img: NoPicture } : base
  }, [replyKey, picturesBelow])
  const preview = useMemo(() => reportPreview(text, { truncated, ...(whole ? { max: Infinity } : {}) }), [text, truncated, whole])
  const scope = useMemo(() => ({ projectId, projectPath }), [projectId, projectPath])
  return (
    // Clicks inside (links, selecting text, Show more) don't fold the row.
    <div className="thread-detail thread-report markdown" onClick={(e) => e.stopPropagation()}>
      <LocalArtifactScope.Provider value={scope}><ReplyKey.Provider value={replyKey ?? null}>
        <Markdown remarkPlugins={[remarkGfm]} urlTransform={artifactUrlTransform} components={components}>
          {full ? preview.full : preview.text}
        </Markdown>
      </ReplyKey.Provider></LocalArtifactScope.Provider>
      {preview.cut && (
        <button className="text-button thread-report-more" onClick={() => setFull(!full)}>
          {full ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  )
})
