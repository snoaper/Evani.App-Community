// The project's optional goal (src/shared/projectGoal.ts), at the top of the
// Threads tab: one or two lines (click "more" to expand), "Edit" to change it,
// or "Add a goal (optional)" when there's none. With `editorOnly` (the slim
// Threads header, whose ⋯ menu has Edit goal) only the editor shows, while editing. Editing is a multiline box
// with the dictation mic, a character count and plain helper text.
//
// The project's right-click menu in the sidebar opens the editor here with
// the 'vibedeck:edit-goal' event ({ projectId }).

import { useEffect, useRef, useState } from 'react'
import type { AppState, Project } from '../../../shared/types'
import { GOAL_HELPER, GOAL_MAX_CHARS, GOAL_PLACEHOLDER, goalOf, normalizeGoal } from '../../../shared/projectGoal'
import { api, errorText } from '../util'
import Dictate from './Dictate'

export const EDIT_GOAL_EVENT = 'vibedeck:edit-goal'

interface Props {
  project: Project
  onStateChange: (state: AppState) => void
  // Only the editor, while editing (the slim Threads header shows the goal itself).
  editorOnly?: boolean
}

export default function ProjectGoal({ project, onStateChange, editorOnly }: Props) {
  const goal = goalOf(project)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [long, setLong] = useState(false)
  const textRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLTextAreaElement>(null)

  const startEdit = () => {
    setDraft(goal)
    setError('')
    setEditing(true)
  }

  // From the sidebar's right-click menu.
  useEffect(() => {
    const onEdit = (e: Event) => {
      if ((e as CustomEvent<{ projectId: string }>).detail?.projectId === project.id) startEdit()
    }
    window.addEventListener(EDIT_GOAL_EVENT, onEdit)
    return () => window.removeEventListener(EDIT_GOAL_EVENT, onEdit)
  })

  // A different project: close the editor and fold the goal.
  useEffect(() => {
    setEditing(false)
    setExpanded(false)
  }, [project.id])

  useEffect(() => {
    if (editing) boxRef.current?.focus()
  }, [editing])

  // Show "more" only when the goal doesn't fit in two lines.
  useEffect(() => {
    const el = textRef.current
    if (!el || expanded) return
    setLong(el.scrollHeight > el.clientHeight + 1)
  }, [goal, expanded, editing])

  const save = async (value: string) => {
    setSaving(true)
    try {
      onStateChange(await api.setProjectGoal(project.id, normalizeGoal(value)))
      setEditing(false)
      setError('')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  if (editing) {
    const left = GOAL_MAX_CHARS - draft.length
    return (
      <div className="project-goal editing">
        <label className="project-goal-label" htmlFor={`goal-${project.id}`}>
          Project goal
        </label>
        <Dictate projectId={project.id}>
          <textarea
            id={`goal-${project.id}`}
            ref={boxRef}
            rows={3}
            maxLength={GOAL_MAX_CHARS}
            value={draft}
            placeholder={GOAL_PLACEHOLDER}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditing(false)
              else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save(draft)
            }}
          />
        </Dictate>
        <p className="muted small project-goal-help">{GOAL_HELPER}</p>
        {error && <p className="error-line">{error}</p>}
        <div className="row project-goal-actions">
          <button className="primary" disabled={saving} onClick={() => save(draft)}>
            Save
          </button>
          <button disabled={saving} onClick={() => setEditing(false)}>
            Cancel
          </button>
          {goal && (
            <button className="text-button" disabled={saving} title="Remove the goal (you can add one again any time)" onClick={() => save('')}>
              Clear goal
            </button>
          )}
          <span className="spacer" />
          <span className={`muted small${left < 50 ? ' warn' : ''}`}>{left} characters left</span>
        </div>
      </div>
    )
  }

  if (editorOnly) return null

  if (!goal) {
    return (
      <div className="project-goal empty">
        <button className="link-button" title="What this project is for and what done looks like. The agent uses it to plan and rank next steps." onClick={startEdit}>
          Add a goal (optional)
        </button>
      </div>
    )
  }

  return (
    <div className="project-goal">
      <span className="project-goal-label">Goal</span>
      <div ref={textRef} className={expanded ? 'project-goal-text expanded' : 'project-goal-text'} title={expanded ? undefined : goal}>
        {goal}
      </div>
      <span className="project-goal-buttons">
        {(long || expanded) && (
          <button className="link-button" onClick={() => setExpanded(!expanded)}>
            {expanded ? 'less' : 'more'}
          </button>
        )}
        <button className="link-button" title="Change or clear the project goal" onClick={startEdit}>
          Edit
        </button>
      </span>
    </div>
  )
}
