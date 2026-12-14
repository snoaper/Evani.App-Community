// Pictures in a box that talks to an AI: paste (Ctrl+V), drop from Explorer and
// the + picker, the thumbnails with their × and a plain error line for anything
// left out. Every AI box uses this (and ImageAttach.tsx for the look), so the
// limits are the same everywhere: src/shared/imageAttach.ts.
//
//   const attach = useImageAttach()
//   <div {...attach.drop.props}>
//     <ImageThumbs attach={attach} />
//     <textarea onPaste={attach.onPaste} />
//     <ImagePickButton attach={attach} />
//   </div>
//   send(text, attach.payload()); attach.clear()

import { useCallback, useRef, useState, type ClipboardEvent } from 'react'
import { addRefs, cleanAttachItems, MAX_REFERENCES, type FileRef } from '../../shared/attachRule'
import { MAX_IMAGES, pictureType, planAdd } from '../../shared/imageAttach'
import type { ImageAttachment } from '../../shared/types'
import { prepareImage, type PreparedImage } from './imageShrink'
import { toDropped, useFileDrop } from './useFileDrop'
import { api } from './util'

export type { PreparedImage }

// A small picture picked from the Open box, as a File the picture code can shrink and show.
function pictureFile(name: string, mediaType: string, base64: string): File {
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new File([bytes], name, { type: mediaType })
}

export interface ImageAttach {
  images: PreparedImage[]
  // Files linked by their path (references: true boxes): everything except small pictures (src/shared/attachRule.ts).
  references: boolean
  refs: FileRef[]
  // A box's own words for its chips, its + button and a drag (a box that sends a copy of each file, not a link to it).
  refNote?: string
  pickTitle?: string
  dropWords?: string
  removeRef(index: number): void
  snapshotRefs(): FileRef[]
  addLinked(list: FileRef[]): void // linked files handed back (a send that failed)
  pick(): Promise<void> // the + button's native Open box (references: true boxes)
  error: string
  adding: boolean
  max: number
  disabled?: string // why pictures can't go from this box (the picker shows greyed out with it)
  add(files: File[]): Promise<void>
  addAttachments(list: ImageAttachment[]): void // pictures handed over from elsewhere (already prepared)
  remove(index: number): void
  snapshot(): PreparedImage[] // stable identities for a submission awaiting acceptance
  clear(submitted?: PreparedImage[], submittedRefs?: FileRef[]): void // omitted: all; supplied: only those pictures (and those linked files)
  setError(text: string): void
  onPaste(e: ClipboardEvent): void
  drop: ReturnType<typeof useFileDrop>
  payload(): ImageAttachment[] // what to send
}

export function useImageAttach(
  options: {
    scope?: string
    max?: number
    initial?: PreparedImage[]
    initialRefs?: FileRef[]
    references?: boolean
    disabled?: string
    onOther?: (files: File[]) => boolean
    // Files with a place on the disk stay as they are, pictures too: nothing is shrunk, only pasted pictures go in the box.
    keepOriginals?: boolean
    checkFile?: (file: FileRef) => string | null // why this file can't go (it isn't added, and the box says so)
    refNote?: string
    pickTitle?: string
    dropWords?: string
  } = {}
): ImageAttach {
  const max = options.max ?? MAX_IMAGES
  const references = !!options.references
  const [refs, setRefsState] = useState<FileRef[]>(options.initialRefs ?? [])
  const refsNow = useRef(refs)
  refsNow.current = refs
  const setRefs = (next: FileRef[]) => {
    refsNow.current = next
    setRefsState(next)
  }
  const [images, setImagesState] = useState<PreparedImage[]>(options.initial ?? [])
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(0)
  const now = useRef(images)
  now.current = images
  const scope = options.scope ?? ''
  const currentScope = useRef(scope)
  const scopes = useRef(new Map<string, PreparedImage[]>())
  if (currentScope.current !== scope) {
    scopes.current.set(currentScope.current, now.current)
    currentScope.current = scope
    now.current = scopes.current.get(scope) ?? []
    setImagesState(now.current)
  }
  const pending = useRef(0) // pictures being prepared, counted against the limit
  const setImages = (next: PreparedImage[], targetScope = scope) => {
    scopes.current.set(targetScope, next)
    if (currentScope.current !== targetScope) return
    now.current = next
    setImagesState(next)
  }
  const disabled = options.disabled
  const onOther = options.onOther
  const keepOriginals = !!options.keepOriginals
  const checkFile = options.checkFile

  // Pictures into the box (shrunk if big); `earlier` are errors already found for the same files.
  const addPictures = useCallback(
    async (files: File[], earlier: string[] = []) => {
      if (!files.length) {
        setError(earlier.join(' '))
        return
      }
      const plan = planAdd(now.current.length + pending.current, files, max)
      const errors = [...earlier, ...plan.errors]
      pending.current += plan.take.length
      setAdding((n) => n + 1)
      try {
        const results = await Promise.allSettled(plan.take.map((t) => prepareImage(files[t.index], t.mediaType, files[t.index].name)))
        const ok: PreparedImage[] = []
        for (const r of results) {
          if (r.status === 'fulfilled') ok.push(r.value)
          else errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason))
        }
        if (ok.length) setImages([...(currentScope.current === scope ? now.current : scopes.current.get(scope) ?? []), ...ok].slice(0, max))
      } finally {
        pending.current -= plan.take.length
        setAdding((n) => n - 1)
      }
      setError(errors.join(' '))
    },
    [max, scope]
  )

  // Linked files into the chips, once per path, up to the limit; says in plain words what didn't fit.
  const addReferences = (added: FileRef[]): string[] => {
    const refused = checkFile ? added.flatMap((f) => checkFile(f) ?? []) : []
    const r = addRefs(refsNow.current, checkFile ? added.filter((f) => !checkFile(f)) : added, MAX_REFERENCES)
    if (r.list.length !== refsNow.current.length) setRefs(r.list)
    return [...refused, ...(r.dropped ? [`Only ${MAX_REFERENCES} files can go with one message, so ${r.dropped} ${r.dropped === 1 ? 'wasn’t' : 'weren’t'} added.`] : [])]
  }

  const add = useCallback(
    async (files: File[]) => {
      if (!files.length) return
      if (disabled) {
        setError(disabled)
        return
      }
      if (references) {
        // Any file goes: small pictures into the message, the rest by their path (sorted in the main process by fs.stat and the name; nothing is read).
        const dropped = toDropped(files)
        const found = new Map<string, ReturnType<typeof cleanAttachItems>[number]>()
        const paths = dropped.map((d) => d.path).filter(Boolean)
        if (paths.length) {
          try {
            for (const item of cleanAttachItems(await api.attachClassify(paths))) found.set(item.path, item)
          } catch {
            setError('Evani.App couldn’t check those files, so they weren’t added.')
            return
          }
        }
        const pictures: File[] = []
        const linked: FileRef[] = []
        const errors: string[] = []
        files.forEach((file, i) => {
          const item = dropped[i].path ? found.get(dropped[i].path) : undefined
          if (item?.kind === 'reference') linked.push({ path: item.path, name: item.name, size: item.size, ...(item.dir ? { dir: true } : {}) })
          else if (item?.kind === 'inline' && keepOriginals) linked.push({ path: item.path, name: item.name, size: item.size })
          else if (item?.kind === 'missing') errors.push(`“${item.name}” wasn’t added. ${item.error}`)
          // Pasted pictures have no path on disk: they go in the message as before.
          else if (pictureType(file)) pictures.push(file)
          else errors.push(`Evani.App couldn’t read where “${file.name || 'that file'}” is on the disk, so it wasn’t added.`)
        })
        errors.push(...addReferences(linked))
        return addPictures(pictures, errors)
      }
      // A box can take other files itself (the main chat adds them by their path).
      const others = onOther ? files.filter((f) => !pictureType(f)) : []
      if (others.length && onOther!(others)) files = files.filter((f) => pictureType(f))
      if (!files.length) return
      return addPictures(files)
    },
    [disabled, onOther, references, keepOriginals, addPictures]
  )

  // The + button: Windows' own Open box showing every file; small pictures come back with their bytes, everything else by its path.
  const pick = async () => {
    if (disabled) return setError(disabled)
    setAdding((n) => n + 1)
    try {
      const items = cleanAttachItems(await api.attachPick())
      const pictures: File[] = []
      const linked: FileRef[] = []
      const errors: string[] = []
      for (const item of items) {
        if (item.kind === 'inline' && item.data && !keepOriginals) pictures.push(pictureFile(item.name, item.mediaType, item.data))
        else if (item.kind === 'inline' || item.kind === 'reference') linked.push({ path: item.path, name: item.name, size: item.size, ...(item.kind === 'reference' && item.dir ? { dir: true } : {}) })
        else errors.push(`“${item.name}” wasn’t added. ${item.error}`)
      }
      errors.push(...addReferences(linked))
      await addPictures(pictures, errors)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The files couldn’t be added.')
    } finally {
      setAdding((n) => n - 1)
    }
  }

  const addAttachments = (list: ImageAttachment[]) => {
    if (!list.length) return
    const room = Math.max(0, max - now.current.length)
    const taken = list.slice(0, room).map((i, n) => ({ ...i, name: `picture ${now.current.length + n + 1}`, url: `data:${i.mediaType};base64,${i.data}` }))
    // Long-lived compose listeners intentionally target the currently shown project.
    setImages([...now.current, ...taken], currentScope.current)
    if (list.length > room) setError(`Only ${max} pictures can go with one message, so ${list.length - room} ${list.length - room === 1 ? 'wasn’t' : 'weren’t'} added.`)
  }

  const drop = useFileDrop((files) => void add(files))

  return {
    images,
    references,
    refs,
    refNote: options.refNote,
    pickTitle: options.pickTitle,
    dropWords: options.dropWords,
    removeRef: (index) => {
      setRefs(refsNow.current.filter((_, i) => i !== index))
      setError('')
    },
    snapshotRefs: () => refsNow.current,
    addLinked: (list) => void addReferences(list),
    pick,
    error,
    adding: adding > 0,
    max,
    disabled,
    add,
    addAttachments,
    remove: (index) => {
      setImages(now.current.filter((_, i) => i !== index))
      setError('')
    },
    snapshot: () => now.current,
    clear: (submitted, submittedRefs) => {
      const next = submitted ? now.current.filter((image) => !submitted.includes(image)) : []
      if (next.length !== now.current.length) setImages(next)
      const nextRefs = submitted ? refsNow.current.filter((r) => !submittedRefs?.includes(r)) : []
      if (nextRefs.length !== refsNow.current.length) setRefs(nextRefs)
      setError('')
    },
    setError,
    // Pasted files: pictures are attached; plain text pastes as usual.
    onPaste: (e) => {
      const files = [...(e.clipboardData?.files ?? [])]
      if (!files.length) return
      e.preventDefault()
      void add(files)
    },
    drop,
    payload: () => now.current.map(({ mediaType, data }) => ({ mediaType, data }))
  }
}
