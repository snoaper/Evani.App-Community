// <Dictate> puts the click-to-dictate microphone (DictationButton) inside any
// text field's right edge:
//
//   <Dictate><input value={name} onChange={…} /></Dictate>
//   <Dictate projectId={project.id}><textarea … /></Dictate>
//
// Click the mic (or press Ctrl+Shift+Space in the field), talk, and the words
// are typed at the cursor, over the selection if there is one, as if you'd
// typed them (the field's own onChange runs, Ctrl+Z undoes it). In a password
// field what's heard is never shown and goes in as heard.
//
// It adds no box around the field: the mic is a sibling placed over the
// field's right edge with CSS anchor positioning, so the field keeps its own
// place in the layout (flex, grid, width: 100%…). The field gets a little
// padding on the right so text doesn't run under the mic.
//
// Not for: checkboxes, numbers, ranges and the like (they're passed through
// untouched), the Monaco editor, or the Browser tab's address bar. The audit
// in tests/dictateAudit.test.mjs checks every text field in the window is
// wrapped (or listed there as an exception).

import { cloneElement, isValidElement, useCallback, useId, useRef, type CSSProperties, type ReactElement, type Ref } from 'react'
import DictationButton, { DICTATE_SHORTCUT, type DictationTarget } from './DictationButton'

// Input types that take typed words.
const TEXT_TYPES = new Set(['text', 'search', 'password', 'url', 'email', 'tel'])

export function dictatable(element: ReactElement<{ type?: unknown }>): boolean {
  if (element.type === 'textarea') return true
  if (element.type !== 'input') return false
  const type = element.props.type
  return type === undefined || (typeof type === 'string' && TEXT_TYPES.has(type))
}

interface FieldProps {
  ref?: Ref<DictationTarget>
  style?: CSSProperties
  className?: string
  type?: string
  disabled?: boolean
  readOnly?: boolean
}

interface Props {
  children: ReactElement
  projectId?: string // spell this project's name and glossary terms right
  onChange?: (value: string) => void // only if the field can't take typed input (rare)
}

export default function Dictate({ children, projectId, onChange }: Props) {
  const box = useRef<DictationTarget | null>(null)
  // A CSS name for the field (useId may give characters a CSS ident can't have).
  const anchor = `--dictate-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const child = children as ReactElement<FieldProps>
  const own = isValidElement(child) ? child.props.ref : undefined
  const setRef = useCallback(
    (el: DictationTarget | null) => {
      box.current = el
      if (typeof own === 'function') own(el)
      else if (own && typeof own === 'object') (own as { current: DictationTarget | null }).current = el
    },
    [own]
  )
  if (!isValidElement(child) || !dictatable(child)) return children

  const area = child.type === 'textarea'
  const field = cloneElement(child, {
    ref: setRef,
    className: `${child.props.className ? `${child.props.className} ` : ''}dictate-target${area ? ' area' : ''}`,
    style: { ...child.props.style, anchorName: anchor } as CSSProperties,
    'data-dictation': '',
    'aria-keyshortcuts': 'Control+Shift+Space'
  } as Partial<FieldProps>)
  if (child.props.disabled || child.props.readOnly) return field

  return (
    <>
      {field}
      <DictationButton
        target={box}
        projectId={projectId}
        onChange={onChange}
        secret={child.props.type === 'password'}
        className={`compact dictate-field-mic${area ? ' area' : ''}`}
        style={{ positionAnchor: anchor } as CSSProperties}
        // In the field, Ctrl+Shift+Space does the same; one tab stop per field is enough.
        tabIndex={-1}
      />
    </>
  )
}

export { DICTATE_SHORTCUT }
