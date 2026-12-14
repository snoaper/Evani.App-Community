// Settings > Chat & agents > Research first: the go-to sources the research
// worker checks first, per topic (src/shared/research.ts). One list for every
// project (the defaults until you change it, e.g. three.js: x.com/threejs, the
// examples, the forum, mrdoob/three.js, pmndrs), and the open project's own
// topics on top. Saved with the Save list button; chats that start after it use it.

import { useEffect, useState } from 'react'
import type { ResearchSourcesView, SourceTopic } from '../../../shared/research'
import { api, errorText } from '../util'
import { SettingRow, controlId } from './SettingRow'
import Dictate from './Dictate'
import '../research.css'

interface Row {
  topic: string
  match: string // comma separated
  sources: string // one per line
}

const toRows = (topics: SourceTopic[]): Row[] =>
  topics.map((t) => ({
    topic: t.topic,
    match: t.match.join(', '),
    sources: t.sources.join('\n')
  }))
const fromRows = (rows: Row[]): SourceTopic[] =>
  rows.map((r) => ({
    topic: r.topic,
    match: r.match
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
    sources: r.sources
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean)
  }))

export default function ResearchSourcesSettings({ project }: { project?: { id: string; name: string } }) {
  const [scope, setScope] = useState<'general' | 'project'>('general')
  const [view, setView] = useState<ResearchSourcesView | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [dirty, setDirty] = useState(false)
  const [note, setNote] = useState('')

  const show = (v: ResearchSourcesView, s = scope) => {
    setView(v)
    setRows(toRows(s === 'project' ? (v.project ?? []) : v.general))
    setDirty(false)
  }

  useEffect(() => {
    api
      .researchSources(project?.id)
      .then((v) => show(v))
      .catch((e) => setNote(errorText(e)))
  }, [project?.id])

  const pickScope = (s: 'general' | 'project') => {
    setScope(s)
    if (view) show(view, s)
  }
  const edit = (i: number, change: Partial<Row>) => {
    setRows(rows.map((r, j) => (j === i ? { ...r, ...change } : r)))
    setDirty(true)
    setNote('')
  }
  const save = async (topics: SourceTopic[] | null) => {
    try {
      const target = scope === 'project' && project ? project.id : 'general'
      const v = await api.researchSetSources(target, topics)
      show(scope === 'project' && project ? v : { ...v, project: view?.project })
      setNote('Saved. Chats that start from now on use it.')
    } catch (e) {
      setNote(`Couldn’t save: ${errorText(e)}`)
    }
  }

  const more = (
    <>
      Before building something new, the research worker looks for what others have already made. For a topic below it checks these sources first, in order, then searches widely
      (GitHub, Reddit, X, Hacker News, blogs). “Matches” are the words that mean a task is about the topic. X posts are read through this project’s signed-in X tab when there is
      one (read only: nothing is ever liked, followed or posted), otherwise through web search. A project’s own topics are added to the general list; one with the same name
      replaces it there.
    </>
  )

  return (
    <SettingRow id="researchSources" more={more} stack labelFor={false}>
      <div className="rs-sources">
        <div className="row">
          <select id={controlId('researchSources')} value={scope} onChange={(e) => pickScope(e.target.value as 'general' | 'project')}>
            <option value="general">Every project</option>
            {project && <option value="project">Only {project.name}</option>}
          </select>
          {scope === 'general' && view?.custom && (
            <button type="button" className="text-button small" onClick={() => void save(null)} title="Back to the built-in list (three.js and friends)">
              Reset to defaults
            </button>
          )}
          <span className="spacer" />
          {note && <span className="muted small">{note}</span>}
        </div>
        {rows.length === 0 && (
          <p className="muted small">{scope === 'project' ? 'No topics of its own: it uses the list for every project.' : 'No topics: the research worker searches widely.'}</p>
        )}
        {rows.map((r, i) => (
          <div key={i} className="rs-topic">
            <div className="row">
              <Dictate>
                <input aria-label="Topic" placeholder="Topic, e.g. three.js, WebGL and WebGPU" value={r.topic} onChange={(e) => edit(i, { topic: e.target.value })} />
              </Dictate>
              <button
                type="button"
                className="text-button small"
                title="Remove this topic"
                onClick={() => {
                  setRows(rows.filter((_, j) => j !== i))
                  setDirty(true)
                }}
              >
                Remove
              </button>
            </div>
            <Dictate>
              <input aria-label="Matches" placeholder="Matches: three, webgl, shader…" value={r.match} onChange={(e) => edit(i, { match: e.target.value })} />
            </Dictate>
            <Dictate>
              <textarea
                aria-label="Sources"
                rows={Math.min(8, Math.max(2, r.sources.split('\n').length))}
                placeholder={'One source per line, e.g.\nhttps://x.com/threejs\nhttps://threejs.org/examples'}
                value={r.sources}
                onChange={(e) => edit(i, { sources: e.target.value })}
              />
            </Dictate>
          </div>
        ))}
        <div className="row">
          <button
            type="button"
            className="text-button small"
            onClick={() => {
              setRows([...rows, { topic: '', match: '', sources: '' }])
              setDirty(true)
            }}
          >
            + Add topic
          </button>
          <span className="spacer" />
          <button type="button" className="primary" disabled={!dirty} onClick={() => void save(fromRows(rows))}>
            Save list
          </button>
        </div>
      </div>
    </SettingRow>
  )
}
