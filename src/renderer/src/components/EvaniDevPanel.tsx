// The Evani.dev tab (every project, right after Evani.app): the live game engine
// (src/main/evaniDev.ts draws its page over the placeholder below) with
// Evani.App's own chat strip under it. The chat key (default `) or mouse button
// (default Mouse 4), pressed in the game or anywhere in this tab, opens the
// strip; what you type there talks to the AI directly (one Claude session of its
// own, src/main/evaniDevAiCore.ts: no orchestrator, worker or thread) and its
// reply streams in here. Esc hides the strip and gives the keyboard back to the
// game (the session stays); × or the Talk button closes the session.
//
// Only what you type in this strip is ever sent. Text typed in the engine's own
// chat panel arrives as a draft you can use or drop; it never goes by itself.
// Keys typed in the strip stay in it: no Evani.App shortcut sees them.

//
// Pictures: paste (Ctrl+V), drop or attach images into the strip, or press Screenshot to add
// what the tab shows now (a copy is saved in the engine project's screenshots folder). They
// show as thumbnails you can remove, and go with the message like the project chat's pictures.
//
// Asset view: Assets lists the running game's assets; picking one shows it on its own
// (turntable or orbit) and what you send is labelled for that asset only. Back to game
// returns. An engine without the asset view says so in plain words (evaniDevAssets.ts).
//
// Full screen (shared/evaniDevFullscreen.ts): F11 anywhere in Evani.App while this tab is on
// screen, F11 in the game, or the toolbar's "Full screen (F11)" button. The panel then covers
// the whole window (only the game, and the chat strip when it's open) and the window goes full
// screen; F11 again or Esc puts both back. Leaving the tab ends it.

import { useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { ImageAttachment, Project } from '../../../shared/types'
import { EngineProgress, EngineRetry, RequirementsCard, UpgradeCard } from './EvaniDevEngineCards'
import { ASSET_VIEW_MODES, ASSET_VIEW_NEEDS_UPDATE, DEV_IMAGE_TYPES, MAX_DEV_IMAGES, MAX_DEV_IMAGE_BYTES, filterAssets, type AssetViewMode, type DevAsset } from '../../../shared/evaniDevAssets'
import {
  DEFAULT_DEV_SETTINGS,
  MAX_DEV_MESSAGE,
  MOUSE_BUTTONS,
  buttonMatches,
  engineUrl,
  hotkeyFromKey,
  hotkeyLabel,
  hotkeyMatches,
  BUILD_FAILED_NOTE,
  FRESH_START_NOTE,
  buildFixText,
  engineUpdateText,
  devWorkerLabel,
  devWorkerSwitched,
  parseDevSettings,
  LIVE_API_SUPPORTED,
  liveApiTitle,
  type DevMouseButton,
  type DevGames,
  type DevSettings,
  type DevView
} from '../../../shared/evaniDev'
import { FULLSCREEN_BUTTON, fullscreenKey } from '../../../shared/evaniDevFullscreen'
import { KILL_LABEL, STOPPED_HINT, STOPPED_TEXT, envControls } from '../../../shared/evaniDevToolbar'
import { OPENING_MATERIALS_TEXT, PREPARING_MATERIALS_TEXT, libraryStatus, materialsButton, materialsOn } from '../../../shared/evaniDevMaterials'
import type { LibraryView } from '../../../shared/evaniLibrary'
import { api, errorText } from '../util'
import { useViewSlot } from '../viewSlot'
import Dictate from './Dictate'
import EvaniDevLab from './EvaniDevLab'
import GameServerPanel from './GameServerPanel'
import '../browser.css'
import '../evaniDev.css'

const STORE = 'evaniDev:settings'

function loadSettings(): DevSettings {
  try {
    const raw = localStorage.getItem(STORE)
    return raw ? parseDevSettings(JSON.parse(raw)) : DEFAULT_DEV_SETTINGS
  } catch {
    return DEFAULT_DEV_SETTINGS
  }
}

function saveSettings(s: DevSettings): void {
  try {
    localStorage.setItem(STORE, JSON.stringify(s))
  } catch {
    // Not saved: it still applies until Evani.App closes.
  }
}

const inTextBox = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))

// A picture in the strip: what goes with the message, its preview, and where it came from.
interface Pic extends ImageAttachment {
  id: number
  url: string
  label: string
}
let picIds = 0

function readPicture(file: File): Promise<Pic> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result)
      resolve({ id: ++picIds, mediaType: file.type, data: url.slice(url.indexOf(',') + 1), url, label: file.name || 'Pasted picture' })
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

const hasFiles = (e: ReactDragEvent) => [...e.dataTransfer.types].includes('Files')

const WAITING_TEXT: Record<string, string> = {
  idle: 'Opening the engine…',
  checking: 'Looking for the engine…',
  starting: 'Starting the engine. This can take up to a minute…',
  loading: 'Loading the engine…'
}

// The Publish build's time: "0:42", "12:05".
const clock = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export default function EvaniDevPanel({ project, visible }: { project: Project; visible: boolean }) {
  const pid = project.id
  const [v, setV] = useState<DevView | null>(null)
  const [settings, setSettings] = useState<DevSettings>(loadSettings)
  const [showSettings, setShowSettings] = useState(false)
  const [capturing, setCapturing] = useState(false)
  const [keyNote, setKeyNote] = useState('')
  const [urlDraft, setUrlDraft] = useState(settings.url)
  const [folderDraft, setFolderDraft] = useState(settings.folder)
  const [chatOpen, setChatOpen] = useState(false)
  const pickedRef = useRef<string | null>(null) // the toolbar picker's worker, for the AI's session
  const [text, setText] = useState('')
  const [sendNote, setSendNote] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [pics, setPics] = useState<Pic[]>([])
  const [dragging, setDragging] = useState(false)
  const [assetsOpen, setAssetsOpen] = useState(false)
  const [gamesOpen, setGamesOpen] = useState(false) // the shared game server's Loaded / Running panel
  const [assetList, setAssetList] = useState<DevAsset[] | null>(null)
  const [assetQuery, setAssetQuery] = useState('')
  const [assetNote, setAssetNote] = useState('')
  const [assetMode, setAssetMode] = useState<AssetViewMode>('turntable')
  const panel = useRef<HTMLDivElement>(null)
  const slot = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const lines = useRef<HTMLDivElement>(null)
  // The engine note in the toolbar: hidden (its tooltip keeps it) when the toolbar leaves it too
  // little room to say anything, instead of showing a cut-off letter or two.
  const [noteTight, setNoteTight] = useState(false)
  const noteObs = useRef<ResizeObserver | null>(null)
  const noteRef = useCallback((el: HTMLSpanElement | null) => {
    noteObs.current?.disconnect()
    noteObs.current = null
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setNoteTight(el.clientWidth < 72))
    ro.observe(el)
    noteObs.current = ro
  }, [])

  // The shared page's state: only this project's view counts here.
  useEffect(() => {
    const off = api.onEvaniDevUpdate((next) => {
      if (next.projectId === pid) setV(next)
    })
    void api.evaniDevView(pid).then(setV).catch(() => {})
    return off
  }, [pid])
  // Coming on screen (e.g. a tab opened in the background earlier), it reads the page's state
  // afresh, so it never waits on an old "Checking…" while the page is already up (and blank).
  useEffect(() => {
    if (!visible) return
    void api
      .evaniDevView(pid)
      .then((next) => next.projectId === pid && setV(next))
      .catch(() => {})
  }, [visible, pid])

  // The Publish button (docs/one-click-publish.md): the engine's games, listed afresh when the engine changes.
  const [games, setGames] = useState<DevGames | null>(null)
  const [game, setGame] = useState('')
  const [pubNote, setPubNote] = useState('')
  const [, setTick] = useState(0)
  const engineKey = v?.engine ? `${v.engine.root}|${v.engine.game ?? ''}` : ''
  useEffect(() => {
    if (!visible || !engineKey) return
    let gone = false
    void api
      .evaniDevListGames(pid)
      .then((g) => {
        if (gone) return
        setGames(g)
        setGame((cur) => (g.games.includes(cur) ? cur : (g.pick ?? '')))
      })
      .catch(() => {})
    return () => {
      gone = true
    }
  }, [pid, visible, engineKey])
  const pub = v?.publish
  const running = pub?.state === 'running'
  const elsewhere = v?.publishBusy // a build for another engine: Publish waits for it
  // The build's clock, once a second while it runs.
  useEffect(() => {
    if (!running || !visible) return
    const t = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [running, visible])
  const publishGame = async (mode: 'publish' | 'check' | 'cancel' | 'dismiss') => {
    setPubNote('')
    try {
      const r = await api.evaniDevPublishGame(pid, game, mode)
      if (!r.ok) setPubNote(r.message)
    } catch (e) {
      setPubNote(errorText(e))
    }
  }

  // Opening the tab finds or starts the engine (with your saved settings); nothing else does
  // (src/main/evaniDevIdleCore.ts: a worker's start, and the stop once it's unused).
  useEffect(() => {
    if (!visible) return
    void api
      .evaniDevOpen(pid, settings)
      .then(setV)
      .catch((e) => setError(errorText(e)))
    // Leaving the tab stops the engine watch (opening it again starts it again); unused for a
    // while after that, the engine stops.
    return () => void api.evaniDevClosed(pid).catch(() => {})
  }, [visible, pid])

  // Opening the strip starts the AI's own session (no model call until you send).
  const openChat = () => {
    setChatOpen(true)
    setSendNote('')
    void api
      .evaniDevAiOpen(pid, pickedRef.current)
      .then((next) => next.projectId === pid && setV(next))
      .catch(() => {})
    requestAnimationFrame(() => input.current?.focus())
  }
  // Esc: hide the strip, back to the game (the session stays open).
  const closeChat = () => {
    setChatOpen(false)
    void api.evaniDevFocusGame().catch(() => {})
  }
  // × or the Talk button: the session ends too (its process, stream and keep-warm timers).
  const closeAi = () => {
    closeChat()
    void api.evaniDevAiClose(pid).catch(() => {})
  }
  // The panel going (a project switch): its session ends.
  useEffect(() => () => void api.evaniDevAiClose(pid, 'project').catch(() => {}), [pid])

  // The chat key or mouse button pressed in the game (the page reports it).
  useEffect(
    () =>
      api.onEvaniDevEvent((projectId, event) => {
        if (projectId !== pid || !visible) return
        if (event.type === 'hotkey' || event.type === 'focus-chat') openChat()
      }),
    [pid, visible]
  )

  // The same key or button pressed in this tab (its toolbar, the strip): only
  // while the tab is on screen and the focus is inside it.
  useEffect(() => {
    if (!visible) return
    const inside = (t: EventTarget | null) => t instanceof Node && !!panel.current?.contains(t)
    const onKey = (e: KeyboardEvent) => {
      if (capturing || !inside(e.target)) return
      if (!hotkeyMatches(settings.hotkey, e, inTextBox(e.target))) return
      e.preventDefault()
      e.stopPropagation()
      if (chatOpen && document.activeElement === input.current) closeChat()
      else openChat()
    }
    const onMouse = (e: MouseEvent) => {
      if (!inside(e.target) || !buttonMatches(settings.mouseButton, e.button)) return
      e.preventDefault()
      openChat()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('mousedown', onMouse, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('mousedown', onMouse, true)
    }
  }, [visible, settings, capturing, chatOpen])

  // Full screen: F11 anywhere in Evani.App while this tab is on screen (not while a key is
  // being picked); Esc leaves it, except in a text box (the chat strip's Esc closes the strip).
  const fullOn = visible && !!v?.fullscreen
  // The material library (shared/evaniDevMaterials.ts): while it is opening or open it holds the page slot,
  // in the game's place, whether or not the engine is up. Full screen is the game's, so F11 waits meanwhile.
  const libOn = materialsOn(v?.materials)
  // The shared Evani Library's state (src/main/evaniLibrary.ts): read once, then live as it changes. Plain
  // reads of what Evani.App already knows; no model is asked. Refresh checks evani.app at once.
  const [library, setLibrary] = useState<LibraryView | null>(null)
  const [libRefreshing, setLibRefreshing] = useState(false)
  useEffect(() => {
    let live = true
    void api
      .evaniLibraryGet()
      .then((lv) => live && setLibrary(lv))
      .catch(() => {})
    const off = api.onEvaniLibrary((lv) => setLibrary(lv))
    return () => {
      live = false
      off()
    }
  }, [])
  const refreshLibrary = () => {
    setLibRefreshing(true)
    void api
      .evaniLibraryRefresh()
      .then(setLibrary)
      .catch(() => {})
      .finally(() => setLibRefreshing(false))
  }
  const libStatus = libraryStatus(library, libRefreshing)
  useEffect(() => {
    if (!visible) return
    const onKey = (e: KeyboardEvent) => {
      if (capturing || e.defaultPrevented) return
      const act = fullscreenKey(e, { on: fullOn, locked: false })
      if (!act || (act === 'leave' && inTextBox(e.target))) return
      if (libOn && act !== 'leave') return
      e.preventDefault()
      e.stopPropagation()
      void api
        .evaniDevFullscreen(pid, act)
        .then((next) => next.projectId === pid && setV(next))
        .catch(() => {})
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [visible, capturing, fullOn, pid, libOn])
  // Leaving the tab (or the tab going away) ends full screen.
  const wasFull = useRef(false)
  wasFull.current = !!v?.fullscreen
  useEffect(() => {
    if (!visible && wasFull.current) void api.evaniDevFullscreen(pid, 'leave').catch(() => {})
  }, [visible, pid])
  useEffect(() => () => void (wasFull.current && api.evaniDevFullscreen(pid, 'leave').catch(() => {})), [pid])
  const toggleFullscreen = () =>
    void api
      .evaniDevFullscreen(pid, 'toggle')
      .then((next) => next.projectId === pid && setV(next))
      .catch((e) => setError(errorText(e)))

  // The newest line in view.
  useEffect(() => {
    if (lines.current) lines.current.scrollTop = lines.current.scrollHeight
  }, [v?.chat.length, chatOpen])

  const up = v?.state === 'up'
  useViewSlot(slot, visible && (up || libOn), pid, (rect) => void api.evaniDevBounds(pid, rect).catch(() => {}))

  const apply = (next: DevSettings) => {
    setSettings(next)
    saveSettings(next)
    void api
      .evaniDevSettings(next)
      .then((view) => view.projectId === pid && setV(view))
      .catch((e) => setError(errorText(e)))
  }

  const run = async (label: string, fn: () => Promise<DevView | void>) => {
    setBusy(label)
    setError('')
    try {
      const r = await fn()
      if (r && r.projectId === pid) setV(r)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  const send = async () => {
    const t = text.trim()
    if ((!t && !pics.length) || busy === 'send') return
    setBusy('send')
    setSendNote('')
    try {
      // Straight to the AI's own session (another provider: the orchestrator, decided in main).
      const r = await api.evaniDevAiSend(
        pid,
        t,
        picked,
        pics.map(({ mediaType, data }) => ({ mediaType, data }))
      )
      if (r.ok) {
        setText('')
        setPics([])
        if (r.dropped?.length) setSendNote(r.dropped.join(' '))
      } else setSendNote(r.error)
    } catch (e) {
      setSendNote(errorText(e))
    } finally {
      setBusy('')
      input.current?.focus()
    }
  }

  // ---- Pictures: paste, drop, attach, Screenshot ----

  const addPics = (next: Pic[]) => {
    if (!next.length) return
    setPics((cur) => {
      const all = [...cur, ...next]
      if (all.length > MAX_DEV_IMAGES) setSendNote(`Only ${MAX_DEV_IMAGES} pictures go with one message.`)
      return all.slice(0, MAX_DEV_IMAGES)
    })
  }
  const addFiles = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith('image/'))
    if (!images.length) return
    const ok = images.filter((f) => (DEV_IMAGE_TYPES as readonly string[]).includes(f.type) && f.size <= MAX_DEV_IMAGE_BYTES)
    if (ok.length < images.length) setSendNote('Pictures must be PNG, JPEG, GIF or WebP and under 5 MB; the others were left out.')
    else setSendNote('')
    if (!chatOpen) openChat()
    try {
      addPics(await Promise.all(ok.map(readPicture)))
    } catch (e) {
      setSendNote(errorText(e))
    }
  }
  const removePic = (id: number) => setPics((cur) => cur.filter((p) => p.id !== id))

  const takeShot = async () => {
    if (busy === 'shot') return
    setBusy('shot')
    setError('')
    try {
      const r = await api.evaniDevScreenshot()
      if (!r.ok) return setError(r.error)
      if (!chatOpen) openChat()
      addPics([{ id: ++picIds, ...r.image, url: `data:${r.image.mediaType};base64,${r.image.data}`, label: r.asset ? `Screenshot of ${r.asset}` : 'Screenshot of the game' }])
      setSendNote(r.file ? 'Screenshot added. A copy is saved in the project’s screenshots folder.' : 'Screenshot added.')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
      input.current?.focus()
    }
  }

  const onDragOver = (e: ReactDragEvent) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!dragging) setDragging(true)
  }
  const onDrop = (e: ReactDragEvent) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    setDragging(false)
    void addFiles([...e.dataTransfer.files])
  }

  // ---- The asset view ----

  const loadAssets = async () => {
    setAssetNote('')
    try {
      const r = await api.evaniDevAssets()
      if (r.view.projectId === pid) setV(r.view)
      if (r.ok) {
        setAssetList(r.assets)
        if (!r.assets.length) setAssetNote('This game doesn’t list any assets yet.')
      } else {
        setAssetList(null)
        setAssetNote(r.error)
      }
    } catch (e) {
      setAssetNote(errorText(e))
    }
  }
  const toggleAssets = () => {
    if (assetsOpen) return setAssetsOpen(false)
    setAssetsOpen(true)
    setAssetQuery('')
    void loadAssets()
  }
  const showAsset = async (id: string, mode: AssetViewMode) => {
    setBusy('asset')
    setAssetNote('')
    try {
      const r = await api.evaniDevFocusAsset(id, mode)
      if (r.view.projectId === pid) setV(r.view)
      if (r.ok) {
        setAssetsOpen(false)
        setAssetMode(mode)
      } else {
        // The bar's Turntable/Orbit buttons have no list open: show the reason in the list.
        if (!assetsOpen) setAssetsOpen(true)
        if (r.stale) await loadAssets()
        setAssetNote(r.error)
      }
    } catch (e) {
      setAssetNote(errorText(e))
    } finally {
      setBusy('')
    }
  }
  const backToGame = async () => {
    setBusy('asset')
    try {
      const r = await api.evaniDevClearAsset()
      if (r.view.projectId === pid) setV(r.view)
      if (!r.ok) setError(r.error)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  // Only on the click: the build error goes to the engine project's orchestrator.
  const sendBuildError = async (error: string) => {
    if (!error || busy === 'send') return
    setBusy('send')
    try {
      const r = await api.evaniDevSend(pid, buildFixText(error), picked)
      if (!r.ok) setError(r.error)
      else openChat()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  // Only on the click: the "Update the engine." message goes to the engine project's orchestrator.
  const sendEngineUpdate = async (text: string) => {
    if (!text || busy === 'send') return
    setBusy('send')
    try {
      const r = await api.evaniDevSend(pid, text, picked)
      if (!r.ok) setError(r.error)
      else openChat()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
    }
  }

  // Keys in the strip stay in the strip (no app shortcut sees them).
  const onStripKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // ...except the voice-typing shortcut, which the mic button listens for on the window.
    if (!(e.ctrlKey && e.shiftKey && e.code === 'Space')) e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      closeChat()
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void send()
    }
  }

  // Settings: the next key you press becomes the chat key.
  const onCaptureKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!capturing) return
    e.preventDefault()
    e.stopPropagation()
    if (e.key === 'Escape') {
      setCapturing(false)
      setKeyNote('')
      return
    }
    const r = hotkeyFromKey(e.nativeEvent)
    if (/^(Shift|Control|Alt)/.test(e.code)) return // wait for the key itself
    if (!r.ok) {
      setKeyNote(r.reason)
      return
    }
    setCapturing(false)
    setKeyNote('')
    apply({ ...settings, hotkey: r.hotkey })
  }

  const saveAddress = () => {
    const url = engineUrl(urlDraft)
    if (!url) {
      setKeyNote('The engine’s address must be a page on this computer, like http://localhost:8096/')
      return
    }
    setKeyNote('')
    apply({ ...settings, url, folder: folderDraft.trim() })
  }

  if (!v) return <p className="muted padded">Loading Evani.dev…</p>
  // Requests always go to the engine folder's project orchestrator, so its workers are the choices.
  const target = v.target ?? null
  const focus = v.focus ?? null // the asset shown on its own (null: the whole game)
  const workerOptions = target?.options ?? []
  // A saved pick switched off in Settings > Models shows the worker used instead, and says so.
  const switchedPick = devWorkerSwitched(settings.worker, workerOptions)
  const picked = settings.worker && workerOptions.some((o) => o.name === settings.worker) ? settings.worker : (switchedPick?.name ?? null)
  pickedRef.current = picked
  const ai = v.ai ?? null
  const direct = ai?.mode !== 'orchestrator'
  const pickWorker = (name: string) => {
    const next = parseDevSettings({ ...settings, worker: name === 'auto' ? null : name })
    setSettings(next)
    saveSettings(next)
  }
  const key = hotkeyLabel(settings.hotkey)
  const button = MOUSE_BUTTONS.find((m) => m.value === settings.mouseButton)
  // Environment group: Load shows the picked environment (and starts the dev-server first if it is stopped);
  // Kill Dev-server stops it at once. Picking in the list alone loads nothing.
  const envUi = envControls({ state: v.state, started: v.started }, { busy, picked: game })
  const loadEnvironment = () =>
    run('load', async () => {
      const r = await api.evaniDevLoad(pid, game)
      if (!r.ok) setError(r.error)
      return r.view
    })
  const killServer = () =>
    run('kill', async () => {
      const r = await api.evaniDevKill(pid)
      if (!r.ok) setError(r.error)
      return r.view
    })
  // The material library's one toggle: Open loads it in the game's place, Close unloads it completely.
  const libButton = materialsButton(v.materials, busy, libStatus.title)
  const toggleMaterials = () => run('materials', () => api.evaniDevMaterials(pid, libOn ? 'close' : 'open'))
  const libOff = libOn ? ' (the material library is open: close it to use this)' : ''

  return (
    <div
      className={`browser-panel evanidev-panel${dragging ? ' dragging' : ''}${fullOn ? ' fullscreen' : ''}`}
      data-fullscreen={fullOn ? 'on' : undefined}
      ref={panel}
      onDragOver={onDragOver}
      onDragLeave={(e) => {
        if (!panel.current?.contains(e.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={onDrop}
    >
      <div className="browser-toolbar evanidev-strip" data-test="evanidev-toolbar">
        <div className="evanidev-group view" role="group" aria-label="View" data-test="evanidev-group-view">
        <button className="icon-button" disabled={!!busy} onClick={() => void run('reload', () => api.evaniDevReload())} title="Reload the engine" aria-label="Reload">
          ↻
        </button>
        <span className="evanidev-name" title={liveApiTitle(v.liveApi ? v.liveApi.engine : undefined)}>
          Evani.dev
        </span>
        <span className={v.liveApi?.note ? 'evanidev-api legacy' : 'evanidev-api'} title={`${liveApiTitle(v.liveApi ? v.liveApi.engine : undefined)}${v.lookGuard ? `\n${v.lookGuard}.` : ''}`} data-test="evanidev-api">
          {v.liveApi?.note ? `Live API v${LIVE_API_SUPPORTED.join(', v')} · engine: not reported` : `Live API v${LIVE_API_SUPPORTED.join(', v')}`}
        </span>
        <button
          className={assetsOpen || focus ? 'evanidev-tool on' : 'evanidev-tool'}
          disabled={!up || libOn}
          onClick={toggleAssets}
          title={(v.assets === 'needs-update' ? ASSET_VIEW_NEEDS_UPDATE : 'Show one of the game’s assets on its own and give feedback on it only') + libOff}
          aria-expanded={assetsOpen}
          data-test="evanidev-assets-btn"
        >
          Assets
        </button>
        <button className="evanidev-tool" disabled={!up || libOn || busy === 'shot'} onClick={() => void takeShot()} title={(focus ? `Capture ${focus.name} into the message box` : 'Capture the game into the message box') + libOff} data-test="evanidev-shot">
          Screenshot
        </button>
        <button
          className={fullOn ? 'evanidev-tool on' : 'evanidev-tool'}
          disabled={!up || libOn}
          onClick={toggleFullscreen}
          title={'Make the game fill the whole screen. Press F11 or Esc to come back.' + libOff}
          aria-pressed={fullOn}
          data-test="evanidev-fullscreen"
        >
          {FULLSCREEN_BUTTON}
        </button>
        <button
          className={libButton.on ? 'evanidev-tool evanidev-matlib on' : 'evanidev-tool evanidev-matlib'}
          disabled={libButton.disabled}
          onClick={() => void toggleMaterials()}
          title={libButton.title}
          aria-label={libButton.label}
          aria-pressed={libButton.on}
          data-test="evanidev-matlib-btn"
        >
          <span className="ellipsis">{libButton.label}</span>
        </button>
        <span className="evanidev-lib" data-test="evanidev-lib">
          <span className={`evanidev-libstatus ${libStatus.tone}`} title={libStatus.title} role="status" data-test="evanidev-lib-status">
            {libStatus.line}
          </span>
          <button className="text-button small evanidev-librefresh" disabled={libRefreshing} onClick={refreshLibrary} title="Check evani.app for a newer Evani Library now (it downloads straight away if there is one)" data-test="evanidev-lib-refresh">
            Refresh
          </button>
        </span>
        </div>
        <div className={v.buildIssue ? 'evanidev-notice has-issue' : 'evanidev-notice'} data-test="evanidev-notice">
        <span className={noteTight ? 'evanidev-note ellipsis tight' : 'evanidev-note ellipsis'} ref={noteRef} title={v.engineNote ?? (up ? 'The engine is running. Changes show here as soon as they’re built.' : '')} data-test="evanidev-engine-note">
          {v.engineNote ?? (up ? 'The engine is running. Changes show here as soon as they’re built.' : '')}
        </span>
        {v.buildIssue && (
          <span className="evanidev-buildissue" data-test="evanidev-buildissue" title={v.buildIssue.kind === 'failed' ? v.buildIssue.error : FRESH_START_NOTE}>
            <span className="ellipsis">{v.buildIssue.kind === 'failed' ? BUILD_FAILED_NOTE : FRESH_START_NOTE}</span>
            {v.buildIssue.kind === 'failed' ? (
              <button className="text-button small" disabled={busy === 'send'} onClick={() => void sendBuildError(v.buildIssue?.kind === 'failed' ? v.buildIssue.error : '')} data-test="evanidev-fix">
                {target ? `Send to ${target.name} to fix` : 'Send to fix'}
              </button>
            ) : (
              <button className="text-button small" disabled={!!busy} onClick={() => void run('reload', () => api.evaniDevReload())} data-test="evanidev-fresh-reload">
                Reload
              </button>
            )}
          </span>
        )}
        </div>
        <div className="evanidev-group environment" role="group" aria-label="Environment" data-test="evanidev-group-environment">
        {games && games.games.length > 1 && (
          <select className="evanidev-model" value={game} disabled={running} onChange={(e) => setGame(e.target.value)} title="Which environment Load shows, and which game the Publish button builds. Picking one here loads nothing until you press Load." aria-label="Environment" data-test="evanidev-game">
            {games.games.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        )}
        <button className="evanidev-tool" disabled={envUi.load.disabled} onClick={() => void loadEnvironment()} title={envUi.load.title} data-test="evanidev-load-btn">
          {envUi.load.label}
        </button>
        <button className="evanidev-tool evanidev-kill" disabled={envUi.kill.disabled} onClick={() => void killServer()} title={envUi.kill.title} data-test="evanidev-kill-btn">
          {KILL_LABEL}
        </button>
        <button className={gamesOpen ? 'evanidev-tool on' : 'evanidev-tool'} onClick={() => setGamesOpen((o) => !o)} title="The game server: which games are loaded and running, with Stop" aria-expanded={gamesOpen} data-test="evanidev-games-btn">
          Games
        </button>
        </div>
        <div className="evanidev-group ship" role="group" aria-label="Ship" data-test="evanidev-group-ship">
        <button
          className="evanidev-tool"
          disabled={running || !!elsewhere || !game}
          onClick={() => void publishGame('publish')}
          title={games?.error ?? `Build ${game || 'the game'} and get it ready for the Evani library. A card then shows what changed; only your Publish click on it uploads.`}
          data-test="evanidev-publish-btn"
        >
          Publish
        </button>
        <button className="evanidev-tool" disabled={running || !!elsewhere || !game} onClick={() => void publishGame('check')} title="Build and check the game without changing anything or raising a card" data-test="evanidev-check-btn">
          Check only
        </button>
        </div>
        <div className="evanidev-group ai" role="group" aria-label="AI" data-test="evanidev-group-ai">
        <select
          className="evanidev-model"
          value={picked ?? 'auto'}
          onChange={(e) => pickWorker(e.target.value)}
          title={
            direct
              ? picked
                ? `Talk to the AI uses ${devWorkerLabel(picked)}. A change applies from your next message. Higher effort answers more slowly.`
                : 'Auto: Talk to the AI uses Sonnet · medium. Choose a model and effort to use it instead.'
              : picked
                ? `Messages from here ask for the ${devWorkerLabel(picked)} worker. Choose Auto to let the orchestrator pick.`
                : 'Auto: the orchestrator picks the worker. Choose one to use it for everything you send from here.'
          }
          aria-label="Model for work asked from Evani.dev"
          data-test="evanidev-model"
        >
          <option value="auto">Auto</option>
          {workerOptions.map((o) => (
            <option key={o.name} value={o.name}>
              {o.label}
            </option>
          ))}
        </select>
        {switchedPick && (
          <span className="evanidev-note muted" data-test="evanidev-model-switched">
            {switchedPick.note}
          </span>
        )}
        <span className="evanidev-target muted" title={target ? (direct ? `Talk to the AI works on the ${target.name} project's game, straight to the AI. The build-fix buttons still go to its orchestrator.` : `Requests go to the ${target.name} project's orchestrator`) :'No project uses the engine folder in this tab’s settings, so nothing can be sent'} data-test="evanidev-target">
          → {target?.name ?? 'no project for this folder'}
        </span>
        <button className={chatOpen ? 'evanidev-talk on' : 'evanidev-talk'} onClick={() => (chatOpen ? closeAi() : openChat())} title={`Talk to this project’s AI (${key}${button?.value != null ? ` or ${button.label}` : ''})`} data-test="evanidev-talk">
          Talk to the AI ({key})
        </button>
        </div>
        <div className="evanidev-group settings" role="group" aria-label="Settings">
        <button className={showSettings ? 'icon-button on' : 'icon-button'} onClick={() => setShowSettings((s) => !s)} title="Settings" aria-label="Settings" aria-expanded={showSettings}>
          ⚙
        </button>
        </div>
      </div>
      {elsewhere && !pub && (
        <div className="evanidev-publish-busy muted small" role="status" data-test="evanidev-publish-busy">
          {elsewhere} Publish and Check only are off for now; press them again when it is done.
        </div>
      )}
      {(pub || pubNote) && (
        <div className={`evanidev-publish ${pub?.state === 'running' ? 'running' : (pub?.tone ?? (pubNote ? 'warn' : 'ok'))}`} role="status" data-test="evanidev-publish">
          <div className="evanidev-publish-head">
            {pub?.state === 'running' ? (
              <span className="ellipsis">
                {pub.mode === 'check' ? 'Checking' : 'Publishing'} {pub.game}: {pub.phase}… {clock(Date.now() - pub.startedAt)}
              </span>
            ) : pub ? (
              <span className="evanidev-publish-msg">
                <b>{pub.mode === 'check' ? 'Check only' : 'Publish'} · {pub.game}</b>
                {pub.endedAt ? ` (${clock(pub.endedAt - pub.startedAt)})` : ''}: {pub.message}
              </span>
            ) : null}
            {pubNote && <span className="evanidev-publish-msg">{pubNote}</span>}
            {pub?.state === 'running' ? (
              <button className="text-button small" onClick={() => void publishGame('cancel')} data-test="evanidev-publish-stop">
                Stop
              </button>
            ) : (
              <button
                className="text-button small"
                onClick={() => {
                  setPubNote('')
                  if (pub) void publishGame('dismiss')
                }}
                data-test="evanidev-publish-dismiss"
              >
                Dismiss
              </button>
            )}
          </div>
          {pub?.state !== 'running' && !!pub?.lines?.length && (
            <ul className="evanidev-publish-lines">
              {pub.lines.filter((l) => !pub.message?.startsWith(l.text)).map((l, i) => (
                <li key={i} className={l.tone}>
                  {l.text}
                  {l.fix && <div className="evanidev-publish-fix">Fix: {l.fix}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {showSettings && (
        <div className="evanidev-settings" data-test="evanidev-settings">
          <label className="evanidev-field">
            <span>Chat key</span>
            <button className={capturing ? 'evanidev-keycap on' : 'evanidev-keycap'} onClick={() => setCapturing(true)} onKeyDown={onCaptureKey} onBlur={() => setCapturing(false)} title="Click, then press the key you want">
              {capturing ? 'Press a key…' : key}
            </button>
          </label>
          <label className="evanidev-field">
            <span>Mouse button</span>
            <select value={settings.mouseButton === null ? 'none' : String(settings.mouseButton)} onChange={(e) => apply({ ...settings, mouseButton: e.target.value === 'none' ? null : (Number(e.target.value) as DevMouseButton) })}>
              {MOUSE_BUTTONS.map((m) => (
                <option key={String(m.value)} value={m.value === null ? 'none' : String(m.value)}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <label className="evanidev-field grow">
            <span>Engine address</span>
            <input data-test="evanidev-url" value={urlDraft} onChange={(e) => setUrlDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && saveAddress()} spellCheck={false} />
          </label>
          <label className="evanidev-field grow">
            <span>Engine folder</span>
            <input data-test="evanidev-folder" value={folderDraft} placeholder={`Auto (from the open project)${v.engine && v.engine.via !== 'settings' ? `: ${v.engine.root}` : ''}`} title="Leave empty to find the engine from the open project’s evani.toml. Type a folder to always use that engine." onChange={(e) => setFolderDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && saveAddress()} spellCheck={false} />
          </label>
          <button onClick={saveAddress} disabled={urlDraft === settings.url && folderDraft.trim() === settings.folder}>
            Save
          </button>
          <button
            className="text-button small"
            onClick={() => {
              setUrlDraft(DEFAULT_DEV_SETTINGS.url)
              setFolderDraft(DEFAULT_DEV_SETTINGS.folder)
              apply({ ...DEFAULT_DEV_SETTINGS, worker: settings.worker })
            }}
          >
            Reset
          </button>
          {keyNote && <span className="error-line evanidev-keynote">{keyNote}</span>}
        </div>
      )}
      {gamesOpen && <GameServerPanel />}
      {assetsOpen && (
        <div className="evanidev-assets" data-test="evanidev-assets">
          {assetList ? (
            <>
              <Dictate projectId={pid}>
                <input
                  className="evanidev-assets-search"
                  value={assetQuery}
                  placeholder="Search the game’s assets"
                  onChange={(e) => setAssetQuery(e.target.value)}
                  onKeyUp={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    e.stopPropagation()
                    if (e.key === 'Escape') setAssetsOpen(false)
                    else if (e.key === 'Enter') {
                      const first = filterAssets(assetList, assetQuery)[0]
                      if (first) void showAsset(first.id, assetMode)
                    }
                  }}
                  autoFocus
                  spellCheck={false}
                  data-test="evanidev-assets-search"
                />
              </Dictate>
              <div className="evanidev-assets-list">
                {filterAssets(assetList, assetQuery)
                  .slice(0, 200)
                  .map((a) => (
                    <button key={a.id} className={focus?.id === a.id ? 'evanidev-asset on' : 'evanidev-asset'} disabled={busy === 'asset'} onClick={() => void showAsset(a.id, assetMode)} title={a.path || a.id} data-test="evanidev-asset">
                      <b>{a.name}</b>
                      {a.kind && <span className="muted"> · {a.kind}</span>}
                    </button>
                  ))}
                {assetQuery && !filterAssets(assetList, assetQuery).length && <span className="muted small">No asset matches “{assetQuery}”.</span>}
              </div>
            </>
          ) : (
            !assetNote && <span className="muted small">Asking the game for its assets…</span>
          )}
          {assetNote && (
            <span className={v.assets === 'needs-update' ? 'evanidev-assets-note' : 'evanidev-assets-note error-line'} data-test="evanidev-assets-note">
              {assetNote}
            </span>
          )}
          <button className="icon-button small" onClick={() => setAssetsOpen(false)} title="Close" aria-label="Close the asset list">
            ×
          </button>
        </div>
      )}
      {focus && (
        <div className="evanidev-focus" data-test="evanidev-focus">
          <span className="ellipsis">
            Asset view: <b>{focus.name}</b>
            {focus.path && <span className="muted"> · {focus.path}</span>}
            {focus.view === 'orbit' && <span className="muted"> · drag in the view to turn around it, the wheel zooms</span>}
          </span>
          <span className="spacer" />
          <span className="evanidev-modes" role="group" aria-label="How the asset is shown">
            {ASSET_VIEW_MODES.map((m) => (
              <button key={m.value} className={focus.view === m.value ? 'on' : ''} disabled={busy === 'asset'} title={m.title} onClick={() => focus.view !== m.value && void showAsset(focus.id, m.value)}>
                {m.label}
              </button>
            ))}
          </span>
          <button className="primary small" disabled={busy === 'asset'} onClick={() => void backToGame()} data-test="evanidev-back">
            Back to game
          </button>
        </div>
      )}
      <div className={up && busy === 'reload' ? 'browser-loading on' : 'browser-loading'} />
      {error && (
        <div className="error-line row">
          <span>{error}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" onClick={() => setError('')}>
            ×
          </button>
        </div>
      )}
      {v.materials?.state === 'error' && (
        <div className="error-line row" role="alert" data-test="evanidev-matlib-error">
          <span>{v.materials.error}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" onClick={() => void run('materials', () => api.evaniDevMaterials(pid, 'close'))}>
            ×
          </button>
        </div>
      )}
      {v.materials?.state === 'unavailable' && (
        <div className="info-line row evanidev-matlib-note" role="status" data-test="evanidev-matlib-note">
          <span>{v.materials.note}</span>
          <span className="spacer" />
          <button className="icon-button small" title="Dismiss" onClick={() => void run('materials', () => api.evaniDevMaterials(pid, 'close'))}>
            ×
          </button>
        </div>
      )}
      <RequirementsCard view={v} />
      <div className="browser-body">
        <div className="browser-slot evanidev-slot" ref={slot} data-test="evanidev-slot">
          {libOn && (
            <div className="start-screen evanidev-down evanidev-matlib-wait" data-test="evanidev-matlib-wait" role="status">
              <h2>Material library</h2>
              <p className="muted">{v.materials?.preparing ? PREPARING_MATERIALS_TEXT : OPENING_MATERIALS_TEXT}</p>
              {v.materials?.preparing && (
                <p className="muted ellipsis" title={libStatus.title} data-test="evanidev-matlib-progress">
                  {libStatus.line}
                </p>
              )}
            </div>
          )}
          {!up && !libOn && (
            <div className="start-screen evanidev-down" data-test={`evanidev-${v.state}`}>
              {v.state === 'error' && v.errorKind === 'upgrade' && v.upgrade?.offer ? (
                <UpgradeCard view={v} />
              ) : v.state === 'error' && v.errorKind === 'engine' ? (
                <>
                  <h2>Evani’s game engine isn’t ready</h2>
                  <p className="error-line">{v.error}</p>
                  {v.fix && (
                    <p className="evanidev-fixline">
                      <b>Fix:</b> {v.fix}
                    </p>
                  )}
                  <div className="row wrap">
                    <EngineRetry />
                  </div>
                </>
              ) : v.state !== 'error' && v.enginePack ? (
                <EngineProgress view={v} />
              ) : v.state === 'error' ? (
                <>
                  <h2>{v.errorKind === 'version' ? 'Evani.App and the engine don’t match' : v.errorKind === 'held' ? 'Another program is using the engine’s address' : 'The engine didn’t start'}</h2>
                  <p className="error-line">{v.error ?? 'Evani.App couldn’t open the engine.'}</p>
                  {v.fix && (
                    <p className="evanidev-fixline" data-test="evanidev-fixline">
                      <b>Fix:</b> {v.fix}
                    </p>
                  )}
                  <p className="muted small">Evani.App keeps checking and connects by itself once this is sorted.</p>
                  <div className="row wrap">
                    {v.action === 'update-app' && (
                      <button className="primary" onClick={() => window.dispatchEvent(new Event('vibedeck:open-restart'))} data-test="evanidev-update-app">
                        Restart &amp; update
                      </button>
                    )}
                    {v.errorKind === 'version' && engineUpdateText(v.liveApi?.engine) && (
                      <button className="primary" disabled={busy === 'send'} onClick={() => void sendEngineUpdate(engineUpdateText(v.liveApi?.engine) ?? '')} data-test="evanidev-update-engine">
                        {target ? `Send to ${target.name} to fix` : 'Send to fix'}
                      </button>
                    )}
                    <button className={v.action === 'update-app' || (v.errorKind === 'version' && engineUpdateText(v.liveApi?.engine)) ? '' : 'primary'} disabled={!!busy} onClick={() => void run('retry', () => api.evaniDevRetry())} data-test="evanidev-retry">
                      {busy === 'retry' ? 'Trying…' : 'Try again'}
                    </button>
                    <button disabled={!!busy} onClick={() => setShowSettings(true)}>
                      Settings
                    </button>
                  </div>
                </>
              ) : v.stopped ? (
                <>
                  <h2 data-test="evanidev-stopped">{STOPPED_TEXT}</h2>
                  <p className="muted small">{STOPPED_HINT}</p>
                </>
              ) : (
                <p className="muted" data-test="evanidev-waiting-line">{v.preparing ?? WAITING_TEXT[v.state] ?? 'Opening the engine…'}</p>
              )}
              {v.liveApi?.note && (
                <p className="muted small" data-test="evanidev-api-note">
                  {v.liveApi.note}.
                </p>
              )}
              {v.engine && (
                <p className="muted small" data-test="evanidev-engine">
                  {v.engine.game ? `Game ${v.engine.game} in ` : 'Engine '}
                  {v.engine.root}
                  {v.engine.via === 'settings' ? ' (from Settings)' : v.engine.via === 'project' ? ' (from the open project)' : v.engine.via === 'bundled' ? ` (installed with Evani.App${v.engine.version ? `, engine ${v.engine.version}` : ''})` : v.engine.via === 'download' ? ' (downloaded from GitHub)' : ''}
                </p>
              )}
            </div>
          )}
        </div>
        <EvaniDevLab visible={visible} />
      </div>
      {chatOpen && (
        <div className="evanidev-chat" data-test="evanidev-chat">
          <div className="evanidev-lines" ref={lines}>
            {ai?.note && (
              <p className="muted small evanidev-ainote" data-test="evanidev-ai-note">
                {ai.note}
              </p>
            )}
            {v.chat.length === 0 && (
              <p className="muted small" data-test="evanidev-ai-help">
                {direct
                  ? 'Tell the AI what to change in the game. It talks to the AI directly: settings change at once, and code changes show as soon as they’re built.'
                  : 'Tell the AI what to change in the game. It goes to this project’s orchestrator, and the game updates as soon as the change is built.'}
              </p>
            )}
            {v.chat.map((l) => (
              <div key={l.id} className={`evanidev-line ${l.who}${l.bad ? ' bad' : ''}`}>
                <b>{l.who === 'you' ? 'You' : l.who === 'ai' ? 'AI' : 'Note'}</b> <span>{l.text}</span>
                {l.tag && (
                  <span className="evanidev-tag muted small" data-test="evanidev-tag">
                    {' '}
                    · {l.tag}
                  </span>
                )}
              </div>
            ))}
            {v.waiting && <p className="muted small evanidev-waiting">{ai?.doing ? `${ai.doing}…` : 'The AI is working on it…'}</p>}
          </div>
          {v.draft && (
            <div className="info-line row evanidev-draft">
              <span className="ellipsis">
                Typed in the game’s own chat: <i>{v.draft.text}</i>
              </span>
              <span className="spacer" />
              <button
                className="text-button small"
                onClick={() => {
                  setText(v.draft?.text ?? '')
                  void api.evaniDevDropDraft(pid)
                  input.current?.focus()
                }}
              >
                Use it
              </button>
              <button className="text-button small" onClick={() => void api.evaniDevDropDraft(pid)}>
                Drop
              </button>
            </div>
          )}
          {sendNote && <p className={/^Screenshot added/.test(sendNote) ? 'muted small evanidev-sendnote' : 'error-line small evanidev-sendnote'}>{sendNote}</p>}
          {focus && (
            <p className="small evanidev-focusline" data-test="evanidev-focusline">
              Feedback goes on <b>{focus.name}</b> only, with a picture of it.
            </p>
          )}
          {pics.length > 0 && (
            <div className="attachments evanidev-pics" data-test="evanidev-pics">
              {pics.map((p) => (
                <div key={p.id} className="attachment" title={p.label}>
                  <img src={p.url} alt={p.label} />
                  <button className="icon-button small" title="Remove" aria-label={`Remove ${p.label}`} onClick={() => removePic(p.id)} data-test="evanidev-pic-remove">
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="evanidev-input row">
            <label className="icon-button attach" title="Attach pictures (you can also paste or drop them here)" data-test="evanidev-attach">
              +
              <input
                type="file"
                accept={DEV_IMAGE_TYPES.join(',')}
                multiple
                hidden
                onChange={(e) => {
                  void addFiles([...(e.target.files ?? [])])
                  e.target.value = ''
                }}
                data-test="evanidev-attach-input"
              />
            </label>
            <Dictate projectId={pid}>
              <textarea
                ref={input}
                data-slash={pid}
                rows={1}
                value={text}
                maxLength={MAX_DEV_MESSAGE}
                placeholder={focus ? `Tell the AI what to change about ${focus.name} only. Enter sends.` : 'Tell the AI what to change. Paste or drop pictures here. Enter sends, Esc goes back to the game.'}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={onStripKey}
                onKeyUp={(e) => e.stopPropagation()}
                onPaste={(e) => {
                  const files = [...e.clipboardData.files]
                  if (files.some((f) => f.type.startsWith('image/'))) {
                    e.preventDefault()
                    void addFiles(files)
                  }
                }}
                data-test="evanidev-input"
              />
            </Dictate>
            <button className="primary" disabled={(!text.trim() && !pics.length) || busy === 'send'} onClick={() => void send()} data-test="evanidev-send">
              Send
            </button>
            <button className="icon-button" onClick={closeAi} title="Close the AI (Esc only hides it)" aria-label="Close the AI" data-test="evanidev-ai-close">
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
