// The lessons you taught "I'm away" (src/shared/awayLessons.ts), kept so that
// only your own clicks in Evani.App's window add them.
//
// Agents run with shell access and can edit any file in Evani.App's data folder,
// so the file isn't trusted by itself: it's signed with the same key as your
// safety settings (src/main/safety.ts). A file changed outside Evani.App isn't
// used (no lessons apply) and Settings says so. Nothing here is reachable from
// Claude's tools or EVANI AI: only the window's own calls (askUserControl.ts).
//
// No Electron here, so tests run it in Node (tests/awayLessons.test.mjs).

import { cleanLessons, type AwayLesson } from '../shared/awayLessons'

export interface LessonStoreDeps {
  read(): string | null // the file's text, or null when there's none
  write(text: string): void
  seal(data: string): string // HMAC of `data`
  now(): number
}

export const MAX_LESSONS = 200

export function createLessonStore(d: LessonStoreDeps) {
  let cache: AwayLesson[] | null = null
  let changedOutside = false

  function load(): AwayLesson[] {
    if (cache) return cache
    changedOutside = false
    const text = d.read()
    if (text === null) return (cache = [])
    try {
      const file = JSON.parse(text) as { body?: unknown; seal?: unknown }
      if (typeof file.body !== 'string' || typeof file.seal !== 'string' || file.seal !== d.seal(file.body)) {
        changedOutside = true
        return (cache = [])
      }
      return (cache = cleanLessons((JSON.parse(file.body) as { lessons?: unknown }).lessons))
    } catch {
      changedOutside = true
      return (cache = [])
    }
  }

  function save(next: AwayLesson[]): AwayLesson[] {
    const body = JSON.stringify({ v: 1, lessons: next, savedAt: d.now() })
    d.write(JSON.stringify({ body, seal: d.seal(body) }, null, 2))
    cache = next
    changedOutside = false
    return [...next]
  }

  return {
    list: (): AwayLesson[] => [...load()],
    changedOutside: (): boolean => (load(), changedOutside),
    add(lesson: AwayLesson): AwayLesson[] {
      const [clean] = cleanLessons([lesson])
      if (!clean) throw new Error('That lesson can’t be kept.')
      // A newer lesson for the same kinds, place and asker replaces the old one.
      const same = (l: AwayLesson) =>
        l.kinds.join() === clean.kinds.join() && (l.projectId ?? '') === (clean.projectId ?? '') && (l.who ?? '') === (clean.who ?? '')
      return save([...load().filter((l) => !same(l)), clean].slice(-MAX_LESSONS))
    },
    remove(id: string): AwayLesson[] {
      return save(load().filter((l) => l.id !== id))
    },
    // A project was removed: its own lessons go.
    forgetProject(projectId: string): void {
      const list = load()
      if (list.some((l) => l.projectId === projectId)) save(list.filter((l) => l.projectId !== projectId))
    },
    reload: () => void (cache = null)
  }
}

export type LessonStore = ReturnType<typeof createLessonStore>
