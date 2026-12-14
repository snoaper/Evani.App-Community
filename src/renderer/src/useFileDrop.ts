// Drop files from Windows Explorer on an element. Gives back the props to spread
// on it plus whether a drag is over it now (for the highlight). Paths come from
// Electron's webUtils.getPathForFile (the old File.path is gone).
//   const drop = useFileDrop((files) => ...)
//   <div {...drop.props} className={drop.over ? 'drop-over' : ''}>
// The overlay shows only for drags that carry files, and always clears: on a drop
// anywhere, dragend, a drag leaving the window, blur, Esc, a hidden window, a
// mouse move with no button down, or a drag gone quiet (shared/fileDrag.ts).

import { useEffect, useRef, useState, type DragEvent } from 'react'
import type { DroppedFile } from '../../shared/dropFiles'
import { createFileDrop, watchFileDragEnd } from '../../shared/fileDrag'
import { api } from './util'

export function toDropped(files: File[]): DroppedFile[] {
  return files.map((f) => ({ name: f.name, type: f.type, path: api.pathForFile(f) || '' }))
}

export function useFileDrop(onFiles: (files: File[], dropped: DroppedFile[]) => void) {
  const [over, setOver] = useState(false)
  const latest = useRef(onFiles)
  latest.current = onFiles
  const drop = useRef<ReturnType<typeof createFileDrop<DragEvent, File>>>(undefined)
  if (!drop.current) drop.current = createFileDrop<DragEvent, File>(setOver, (files) => latest.current(files, toDropped(files)))
  const { handlers, reset } = drop.current

  // The safety nets only run while the overlay is shown.
  useEffect(() => {
    if (!over) return
    return watchFileDragEnd(reset, { win: window, doc: document })
  }, [over, reset])
  // Gone from the screen with the overlay up: nothing left to clear.
  useEffect(() => reset, [reset])

  return { over, props: handlers }
}
