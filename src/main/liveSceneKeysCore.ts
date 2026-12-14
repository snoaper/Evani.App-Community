// Evani.Live Stream's scene hotkeys (Ctrl+Alt+1…9 by default, src/shared/liveLayout.ts): taken from
// Windows as global shortcuts, so they switch scenes while another app (the game, the browser) has
// the keyboard. Only while a project's Live Stream tab is open or it is live (liveStream.ts says
// which project, `set`); never otherwise, so the keys stay free for other apps.
//
// Evani.App's shell takes a shortcut a moment after it is asked (rust-shell/bridge/shim/native.cjs):
// when another app holds the keys, the shortcut quietly disappears again. `check` (a second later)
// finds those and says so in plain words. Pure: no Electron (tests/liveSceneKeys.test.mjs).

export interface KeyHost {
  register(accel: string, fn: () => void): boolean // false (or a throw): not taken
  unregister(accel: string): void
  isRegistered(accel: string): boolean
}

export interface SceneKeyWant {
  projectId: string
  keys: { sceneId: string; hotkey: string; name: string }[]
}

export interface SceneKeys {
  set(want: SceneKeyWant | null): void
  check(): void // after the shell had a moment: keys another app holds become problems
  problems(projectId: string): string[]
  held(): string[]
  clear(): void
}

export const keyTakenWords = (accel: string, name: string): string => `${accel} is in use by another app, so it can’t switch to “${name}”. Close that app or give the scene another key.`

// The camera and microphone keys use the same core (sceneId is then the hotkey action, "cam:<id>"),
// with their own words for a key another app holds.
export function createSceneKeys(host: KeyHost, onPress: (projectId: string, sceneId: string) => void, takenWords: (accel: string, name: string) => string = keyTakenWords): SceneKeys {
  const held = new Map<string, { projectId: string; sceneId: string; name: string }>()
  const failed = new Map<string, { projectId: string; name: string }>()
  let wanted = new Map<string, { projectId: string; sceneId: string; name: string }>()

  const take = (accel: string, t: { projectId: string; sceneId: string; name: string }) => {
    let ok = false
    try {
      ok = host.register(accel, () => {
        const now = held.get(accel)
        if (now) onPress(now.projectId, now.sceneId)
      })
    } catch {
      ok = false
    }
    if (ok) {
      held.set(accel, t)
      failed.delete(accel)
    } else failed.set(accel, { projectId: t.projectId, name: t.name })
  }

  const drop = (accel: string) => {
    held.delete(accel)
    try {
      host.unregister(accel)
    } catch {
      // gone already
    }
  }

  return {
    set(want) {
      wanted = new Map()
      for (const k of want?.keys ?? []) if (k.hotkey && !wanted.has(k.hotkey)) wanted.set(k.hotkey, { projectId: want!.projectId, sceneId: k.sceneId, name: k.name })
      for (const accel of [...held.keys()]) if (!wanted.has(accel)) drop(accel)
      for (const accel of [...failed.keys()]) if (!wanted.has(accel)) failed.delete(accel)
      for (const [accel, t] of wanted) {
        if (held.has(accel)) held.set(accel, t) // the same key, maybe another scene now: no new registration
        else take(accel, t)
      }
    },
    check() {
      for (const [accel, t] of [...held]) {
        let on = true
        try {
          on = host.isRegistered(accel)
        } catch {
          on = false
        }
        if (!on) {
          held.delete(accel)
          failed.set(accel, { projectId: t.projectId, name: t.name })
        }
      }
    },
    problems(projectId) {
      return [...failed].filter(([, f]) => f.projectId === projectId).map(([accel, f]) => takenWords(accel, f.name))
    },
    held: () => [...held.keys()],
    clear() {
      for (const accel of [...held.keys()]) drop(accel)
      failed.clear()
      wanted = new Map()
    }
  }
}
