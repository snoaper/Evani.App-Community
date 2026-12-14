// Settings > AI & replies > Helpers: "Learn from earlier jobs" (the switch, off unless switched on) and "Lessons in this
// project" (what helpers learned in the open project, each with Delete). src/shared/lessonMemory.ts, docs/lesson-memory.md.
// Lessons are hints only: they never change permissions, tools, approvals or rules.

import { useEffect, useState } from 'react'
import type { Lesson, LessonsView } from '../../../shared/lessonMemory'
import { api, errorText } from '../util'
import { SettingRow, Toggle } from './SettingRow'
import '../lessonMemory.css'

export function LessonMemoryRow({ on, onSave }: { on: boolean; onSave: (on: boolean) => void }) {
  const more = (
    <>
      At the end of each job a helper may write one short lesson (when this happens, do that, and the moment it saw it), or none. Evani.App checks each one, merges
      near-duplicates and keeps at most 30 per project. When a later helper in the same project starts, it gets the few that best match its job as hints, and says
      in its report whether they helped. Lessons that mislead, or go unused for 60 days, are removed. They never reach another project, and they never change
      what helpers may do: permissions, tools, approval cards and rules stay as they are. No job is run twice for this.
    </>
  )
  return (
    <SettingRow id="lessonMemory" more={more}>
      <Toggle id="lessonMemory" checked={on} onChange={onSave} />
    </SettingRow>
  )
}

const when = (t: number): string => {
  try { return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) } catch { return '' }
}

export function LessonListRow({ project, on }: { project?: { id: string; name: string }; on: boolean }) {
  const [view, setView] = useState<LessonsView | null>(null)
  const [note, setNote] = useState('')
  useEffect(() => {
    if (!project) return
    api.lessonsList(project.id).then(setView).catch((e) => setNote(errorText(e)))
  }, [project?.id, on])
  const remove = async (l: Lesson) => {
    if (!project) return
    try {
      setView(await api.lessonsDelete(project.id, l.id))
      setNote('Deleted.')
    } catch (e) {
      setNote(`Couldn’t delete: ${errorText(e)}`)
    }
  }
  const lessons = view?.lessons ?? []
  return (
    <SettingRow id="lessonList" stack labelFor={false}>
      <div className="lm-list" data-test="lesson-list">
        {note && <span className="muted small">{note}</span>}
        {lessons.length === 0 && (
          <p className="muted small">{on ? 'No lessons yet: they appear here as helpers finish jobs in this project.' : 'No lessons. Switch on “Learn from earlier jobs” above to start collecting them.'}</p>
        )}
        {lessons.map((l) => (
          <div key={l.id} className="lm-lesson" data-test="lesson">
            <div className="lm-text">
              <div className="lm-cue" title={l.cue}>
                When {l.cue}
              </div>
              <div className="lm-body">{l.lesson}</div>
              <div className="lm-meta muted small" title={`Seen: ${l.evidence}\nFrom: ${l.from.task || l.from.runId}`}>
                {l.confidence} confidence · helped {l.helped} · misled {l.misled}
                {l.merged ? ` · also learned ${l.merged}×` : ''} · {when(l.createdAt)}
              </div>
            </div>
            <button type="button" className="text-button small lm-delete" title="Delete this lesson: no helper sees it again" onClick={() => void remove(l)}>
              Delete
            </button>
          </div>
        ))}
      </div>
    </SettingRow>
  )
}
