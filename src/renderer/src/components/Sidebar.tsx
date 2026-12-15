// Project list: create a project (a new folder in C:\VibeArea), add an
// existing folder, select, rename (double-click), remove. Each project is its
// orchestrator (a local chat), shown with its own small animated robot whose mood
// is the project's state (pet/, robot/); its web chats (🌐, also on claude.ai) sit
// under it. Chats below (src/shared/quickChats.ts) are quick chats not tied to a project: + asks
// which agent (Claude or ChatGPT), then the chat opens like a project's orchestrator.
// Right-click a project for "Start web chat", its goal, Choose robot…, Customize tabs…, and its
// folder (Copy path, Open folder, Change path…: move, relink or link a second folder; ChangePath.tsx).

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AppState, PauseState, Project, ProjectActivity, WebChat } from '../../../shared/types'
import { WebIcon } from './ChatIcons'
import { chatLoaded, useChatFlags, useChatProblems } from '../chatStore'
import { showProject } from '../projectSwitchStore'
import { SidebarPet } from '../pet/Pet'
import RobotPicker from '../robot/RobotPicker'
import CustomizeTabs from './CustomizeTabs'
import SyncWith from './SyncWith'
import { SYNC_MENU_LABEL, SYNC_MENU_TITLE } from '../../../shared/projectSync'
import ChangePath from './ChangePath'
import ShredProject from './ShredProject'
import { SHRED_JOB, SHRED_LABEL, SHRED_MENU_TITLE, SHRED_PARTIAL, jobNote } from '../../../shared/shred'
import { useShredJobs } from '../shredJobsStore'
import { PET_WORDS, petAlsoWorking, petStateOf } from '../../../shared/petCore'
import { robotsFor, savedRobotAuto } from '../../../shared/robotCore'
import { api, errorText } from '../util'
import { NEW_PROJECT_WORDS, nameProblem, placeParts } from '../../../shared/newProject'
import { GOAL_MAX_CHARS } from '../../../shared/projectGoal'
import UsageMeter from './UsageMeter'
import UsagePauseBanner from './UsagePauseBanner'
import DiskDeleteIndicator from './DiskDeleteIndicator'
import { BurnSidebar } from './BurnMode'
import BuildVersionLabel from './BuildVersionLabel'
import { ChromeBadge, ChromeIndicator } from './Chrome'
import { ProcBadge } from './ProcessManager'
import { AccountBadge } from './AccountControl'
import { useAiAccounts } from '../aiAccountStore'
import { accountOption } from '../../../shared/aiAccounts'
import { groupByAccount } from '../../../shared/accountGroups'
import { openSchedules } from '../scheduleStore'
import { openFeedback } from '../feedbackStore'
import { openWhatsNew, useWhatsNewUnseen } from '../whatsNewStore'
import '../whatsNew.css'
import { pendingAsks, setAskProjects, useAsks } from '../askStore'
import { AskTags } from './AskUser'
import { AwaySwitch } from './AwayControls'
import { ClaudeReadyLine } from './ClaudeStatus'
import UpdateButton from './UpdateButton'
import Dictate from './Dictate'
import { EDIT_GOAL_EVENT } from './ProjectGoal'
import { clipGoal, goalOf } from '../../../shared/projectGoal'
import { pauseProjectWork, resumeProjectWork, useWorkPauses } from '../workStore'
import { projectPauseItem, type ProjectPauseItem } from '../../../shared/projectPauseMenu'
import { holdingText } from '../../../shared/stopWork'
import type { UsagePauseView } from '../../../shared/usagePause'
import { closeTess, openTess, tessNeedsYou, useTess } from '../tessStore'
import { TessOrb } from './TessOrb'
import DevicesSection from './DevicesSection'
import { useRailTooltip } from './RailTooltip'
import { useSidebarPanes } from '../sidebarPanes'
import '../sidebarRail.css'
import LinkQuickSwitch from './LinkQuickSwitch'
import { ASSISTANT_ID, isAssistant, userProjects } from '../../../shared/assistant'
import { CHATS_FOLDER, SIDEBAR_TIPS, chatAgentChoices, isQuickChat, listedProjects, quickChatsOf } from '../../../shared/quickChats'
import { useFloatTip } from './FloatTip'
import { assistantWorking } from '../../../shared/assistantWorking'
import { closeThreadView, useThreadView } from '../threadViewStore'
import { backHint, showBack } from '../../../shared/threadView'
import '../threadview.css'
import { isInsideBox } from '../../../shared/domTarget'
import { DEFAULT_GROUP_NAME, allCollapsed, groupAttention, groupOf, orderProjects, sectionsOf, type Attention, type DropWhere, type GroupOp, type ProjectGroup } from '../../../shared/projectGroups'

// What a drag carries (native HTML drag and drop): a project, or a group header.
const DRAG_PROJECT = 'application/x-evani-project'
const DRAG_GROUP = 'application/x-evani-group'
const NO_GROUPS: ProjectGroup[] = []

interface Props {
  state: AppState
  running: Set<string>
  activities: Record<string, ProjectActivity>
  onChange: (state: AppState) => void
  onOpenSettings: () => void
  onSettingsIntent?: () => void
  pause: PauseState
  onRestart: () => void
  onPauseAndQuit: () => void // "Pause all and quit" (the ⏻ button)
  width?: number // set by dragging its right edge (App.tsx)
  collapsed?: boolean
  onToggleCollapsed?: () => void
  // Evani Remote's phone page: the list is for looking and tapping. No dragging, renaming or context menu (groups are the
  // PC's to change; the phone may only fold and unfold them). extraWaiting: questions waiting on the PC that the phone
  // can't show, per project, added to each "needs you" number so it is the PC's.
  readOnly?: boolean
  extraWaiting?: Record<string, number>
}

export default function Sidebar({ state, running, activities, onChange, onOpenSettings, onSettingsIntent, pause, onRestart, onPauseAndQuit, width, collapsed, onToggleCollapsed, readOnly, extraWaiting }: Props) {
  // Remote's phone drawer keeps its full list and its existing controls.
  const compact = !!collapsed && !readOnly && !!onToggleCollapsed
  const railTip = useRailTooltip(compact)
  const [menuOpen, setMenuOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [createError, setCreateError] = useState('')
  // The phone's New project (readOnly is the phone's list): also an optional goal and a place inside the PC's projects folder.
  const [newGoal, setNewGoal] = useState('')
  const [newPlace, setNewPlace] = useState('')
  const [makingProject, setMakingProject] = useState(false)
  const [folderNote, setFolderNote] = useState('') // "That folder already belongs to …" after a project was put in a folder inside another's
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  // Questions from threads and orchestrators: the tags, and showing one selects its project.
  const asks = useAsks()
  const workPauses = useWorkPauses()
  const [usagePauses, setUsagePauses] = useState<UsagePauseView[]>([])
  useEffect(() => {
    api.getUsagePauses().then(setUsagePauses).catch(() => {})
    return api.onUsagePauses(setUsagePauses)
  }, [])
  const aiViews = useAiAccounts()
  const accounts = aiViews.map(accountOption)
  // EVANI AI, at the top: selected while her own view shows (tessStore.ts).
  const tess = useTess()
  // She is a project of her own too (src/shared/assistant.ts): her orchestrator working or asking counts.
  // Working only while a reply or a worker is running; her conversation merely being open (or listening) is idle.
  const { busy } = useChatFlags()
  const tessWorking = assistantWorking({
    thinking: tess.thinking,
    homeBusy: tess.status.busy,
    orchestratorBusy: busy.has(ASSISTANT_ID) || !!activities[ASSISTANT_ID]?.orchestrator?.busy,
    runs: activities[ASSISTANT_ID]?.runs ?? []
  })
  const tessNeeds = tessNeedsYou(tess) + pendingAsks(asks).filter((r) => r.projectId === ASSISTANT_ID && r.source !== 'ready').length + (extraWaiting?.[ASSISTANT_ID] ?? 0)
  const projectNames = Object.fromEntries(state.projects.map((p) => [p.id, p.name]))
  // Your projects: the list, robots and groups (EVANI AI has her own entry above them; chats are under Chats).
  const projects = useMemo(() => listedProjects(state.projects), [state.projects])
  // Chats (src/shared/quickChats.ts), newest first, and the hover lines on the section names.
  const chats = useMemo(() => quickChatsOf(userProjects(state.projects)), [state.projects])
  const projectsTip = useFloatTip(SIDEBAR_TIPS.projects)
  const chatsTip = useFloatTip(SIDEBAR_TIPS.chats)
  const [chatError, setChatError] = useState('')
  const groups = state.projectGroups ?? NO_GROUPS // collapsible groups of them (src/shared/projectGroups.ts)
  // Each project's robot (src/shared/robotCore.ts): saved the first time it shows, so it never changes by itself.
  const problems = useChatProblems()
  const pets = useMemo(() => robotsFor(projects), [projects])
  const [petPicker, setPetPicker] = useState<string | null>(null)
  // Customize tabs… (CustomizeTabs.tsx): the project whose tabs are being chosen.
  const [tabsFor, setTabsFor] = useState<string | null>(null)
  // Change path… (ChangePath.tsx): the project whose folder is being changed.
  const [pathFor, setPathFor] = useState<string | null>(null)
  // Sync with… (SyncWith.tsx): the project being synced with other PCs.
  const [syncFor, setSyncFor] = useState<string | null>(null)
  // Shred project (ShredProject.tsx): the project whose confirmation is open (kept as it was, so the last words can name it once it has left the list).
  const [shredFor, setShredFor] = useState<Project | null>(null)
  // The shreds running in the background (SAFE-50): a project being shredded is greyed out with its progress note.
  const shredJobs = useShredJobs()
  const unlocked = projects.filter((p) => !savedRobotAuto(p.mascot)).map((p) => p.id).join(',')
  const ensured = useRef('')
  useEffect(() => {
    if (!unlocked || ensured.current === unlocked) return
    ensured.current = unlocked
    api.mascotEnsure().then(onChange, () => {})
  }, [unlocked])
  const panes = useSidebarPanes() // the sections' sizes and the drag lines between them
  const whatsNewUnseen = useWhatsNewUnseen() // the dot on the What's New button
  const scrollerRef = useRef<HTMLDivElement>(null)
  const selectedRef = useRef(state.selectedProjectId)
  selectedRef.current = state.selectedProjectId
  useEffect(() => {
    setAskProjects(projectNames, async (projectId) => {
      // A question in EVANI AI's own chat: her view shows it.
      if (isAssistant(projectId)) return openTess()
      closeTess()
      if (projectId !== selectedRef.current) await showProject(projectId, selectedRef.current ?? null, onChange, { chatCached: chatLoaded(projectId) })
    })
  })

  // One create path for the desktop and the phone (src/main/projectCreate.ts); the phone's form also sends a goal and a
  // place, and its new project opens straight away (RemoteApp.tsx onChange: a new pick slides to its chat).
  const create = async () => {
    if (makingProject) return
    const place = readOnly ? placeParts(newPlace) : null
    const why = nameProblem(newName) ?? (place && 'reason' in place ? place.reason : null)
    if (why) return setCreateError(why)
    setMakingProject(true)
    try {
      const { folderNote, ...next } = await api.createProject(newName, readOnly ? { goal: newGoal, place: newPlace } : undefined)
      onChange(next)
      setFolderNote(folderNote ?? '')
      setCreating(false)
      setNewName('')
      setNewGoal('')
      setNewPlace('')
      setCreateError('')
    } catch (e) {
      setCreateError(errorText(e))
    } finally {
      setMakingProject(false)
    }
  }

  const startRename = (id: string, name: string) => {
    if (readOnly) return
    setRenamingId(id)
    setDraftName(name)
  }

  const finishRename = async () => {
    if (renamingId && draftName.trim()) {
      if (renamingId.startsWith('grp-')) await applyGroup({ op: 'rename', id: renamingId, name: draftName })
      else onChange(await (renamingId.startsWith('web-') ? api.renameWebChat(renamingId, draftName) : api.renameProject(renamingId, draftName)))
    }
    setRenamingId(null)
  }

  const remove = async (id: string, name: string) => {
    // A chat (src/shared/quickChats.ts): off Chats; its folder in Evani Chats stays.
    if (isQuickChat(state.projects.find((p) => p.id === id))) {
      const stops = running.has(id) ? ' It stops first.' : ''
      return setPendingRemove({ id, name, chat: true, message: `Remove "${name}" from the list?${stops} Its folder in ${CHATS_FOLDER} is kept.` })
    }
    const webCount = (state.webChats ?? []).filter((w) => w.projectId === id).length
    const web = webCount ? ` Its ${webCount === 1 ? 'web chat goes' : `${webCount} web chats go`} too.` : ''
    const message = running.has(id)
      ? `Remove "${name}" from the list? Its orchestrator will be stopped.${web} The folder itself is not touched.`
      : `Remove "${name}" from the list?${web} The folder itself is not touched.`
    setPendingRemove({ id, name, message })
  }
  const [pendingRemove, setPendingRemove] = useState<{ id: string; name: string; message: string; chat?: boolean } | null>(null)
  useEffect(() => {
    if (!pendingRemove) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPendingRemove(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pendingRemove])
  const confirmRemove = async () => {
    const p = pendingRemove
    setPendingRemove(null)
    if (p) onChange(await api.removeProject(p.id))
  }

  // ---- Web chats ----
  const webChats = state.webChats ?? []
  const selectedWeb = state.selectedWebChatId ?? null
  const [menu, setMenu] = useState<{ x: number; y: number; kind: 'project' | 'web' | 'group' | 'list' | 'agent'; id: string } | null>(null)
  const [moveSub, setMoveSub] = useState(false) // "Move to group ›" opened in the project menu
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !isInsideBox(menuRef.current, e.target)) setMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [menu])
  const openMenu = (e: React.MouseEvent, kind: 'project' | 'web' | 'group' | 'list', id: string) => {
    e.preventDefault()
    e.stopPropagation()
    if (readOnly) return
    setMoveSub(false)
    setMenu({ x: Math.min(e.clientX, window.innerWidth - 230), y: Math.min(e.clientY, window.innerHeight - 180), kind, id })
  }
  // Taller than expected (a long folder path): keep it all on screen.
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!menu || !el) return
    const r = el.getBoundingClientRect()
    if (r.bottom > window.innerHeight - 8) el.style.top = `${Math.max(8, window.innerHeight - 8 - r.height)}px`
    if (r.right > window.innerWidth - 8) el.style.left = `${Math.max(8, window.innerWidth - 8 - r.width)}px`
  }, [menu])
  const copyPath = (path: string) => {
    setMenu(null)
    void navigator.clipboard.writeText(path).catch(() => {})
  }
  const openFolder = (projectId: string) => {
    setMenu(null)
    api.openProjectFolder(projectId).catch((e) => alert(errorText(e)))
  }
  const choosePet = (projectId: string) => {
    setMenu(null)
    setPetPicker(projectId)
  }
  const customizeTabs = (projectId: string) => {
    setMenu(null)
    setTabsFor(projectId)
  }
  const changePath = (projectId: string) => {
    setMenu(null)
    setPathFor(projectId)
  }
  const syncWith = (projectId: string) => {
    setMenu(null)
    setSyncFor(projectId)
  }

  const startWebChat = async (projectId: string | null) => {
    setMenu(null)
    onChange(await api.createWebChat(projectId))
  }
  // ---- Chats (src/shared/quickChats.ts) ----
  // + asks which agent: Claude, or ChatGPT on one of your OpenAI accounts (the same accounts the
  // chat header's picker offers). An OpenAI choice is set before the chat shows, so it starts there.
  const chatAgents = chatAgentChoices(aiViews)
  const startChat = async (openaiAccount: string | null) => {
    setMenu(null)
    setChatError('')
    try {
      const made = await api.createChat()
      const id = made.selectedProjectId
      const next = openaiAccount && id ? await api.setProjectChatAccount(id, openaiAccount).catch((e) => (setChatError(`${errorText(e)} The chat runs on Claude instead.`), made)) : made
      closeTess()
      onChange(next)
    } catch (e) {
      setChatError(errorText(e))
    }
  }
  const openQuickChat = async (id: string) => {
    closeTess()
    if (id !== state.selectedProjectId || selectedWeb) await showProject(id, state.selectedProjectId ?? null, onChange, { chatCached: chatLoaded(id) })
    else closeThreadView()
  }
  // The goal editor is at the top of the project's Threads tab (ProjectGoal.tsx).
  const editGoal = async (projectId: string) => {
    setMenu(null)
    if (projectId !== state.selectedProjectId || selectedWeb) await showProject(projectId, state.selectedProjectId ?? null, onChange, { chatCached: chatLoaded(projectId) })
    setTimeout(() => window.dispatchEvent(new CustomEvent(EDIT_GOAL_EVENT, { detail: { projectId } })), 50)
  }
  const openWeb = async (id: string) => {
    closeTess()
    if (id !== selectedWeb) onChange(await api.selectWebChat(id))
  }
  const removeWeb = async (w: WebChat) => {
    setMenu(null)
    if (confirm(`Remove the web chat "${w.title}"? It stops and leaves claude.ai. Its conversation stays in Claude Code's history.`)) {
      onChange(await api.removeWebChat(w.id))
    }
  }

  const renameInput = () => (
    <Dictate>
      <input
        className="rename-input"
        autoFocus
        onFocus={(e) => renamingId?.startsWith('grp-') && e.currentTarget.select()}
        value={draftName}
        onChange={(e) => setDraftName(e.target.value)}
        onBlur={finishRename}
        onKeyDown={(e) => {
          if (e.key === 'Enter') finishRename()
          if (e.key === 'Escape') setRenamingId(null)
        }}
        onClick={(e) => e.stopPropagation()}
      />
    </Dictate>
  )

  const webRow = (w: WebChat, nested: boolean) => (
    <li
      key={w.id}
      className={`webchat${nested ? ' nested' : ''}${w.id === selectedWeb && !tess.open ? ' selected' : ''}`}
      onClick={() => openWeb(w.id)}
      onDoubleClick={() => startRename(w.id, w.title)}
      onContextMenu={(e) => openMenu(e, 'web', w.id)}
      title={`${w.title}\nWeb chat: also on claude.ai and the Claude phone app`}
    >
      {renamingId === w.id ? (
        renameInput()
      ) : (
        <>
          <WebIcon />
          <span className="webchat-title">{w.title}</span>
          {busy.has(w.id) ? (
            <span className="webchat-busy" title="Working" />
          ) : (
            running.has(w.id) && <span className="dot live" title="Running, and on claude.ai" />
          )}
          <span className="project-actions">
            <button
              className="icon-button small"
              title="Rename"
              onClick={(e) => {
                e.stopPropagation()
                startRename(w.id, w.title)
              }}
            >
              ✎
            </button>
            <button
              className="icon-button small"
              title="Remove web chat"
              onClick={(e) => {
                e.stopPropagation()
                removeWeb(w)
              }}
            >
              ×
            </button>
          </span>
        </>
      )}
    </li>
  )
  // One chat in Chats: open it, double-click to rename, × to take it off the list (its folder stays).
  const chatRow = (c: Project) => {
    const { working, waiting } = attentionOf(c)
    const selected = c.id === state.selectedProjectId && !selectedWeb && !tess.open
    return (
      <li
        key={c.id}
        className={`webchat quick-chat${selected ? ' selected' : ''}`}
        data-test="chat-row"
        data-project-id={c.id}
        onClick={() => void openQuickChat(c.id)}
        onDoubleClick={() => startRename(c.id, c.name)}
        title={`${c.name}\n${c.chatAccount ? 'ChatGPT' : 'Claude'} · ${c.path}`}
      >
        {renamingId === c.id ? (
          renameInput()
        ) : (
          <>
            <span className={running.has(c.id) ? 'dot live' : 'dot'} />
            <span className="webchat-title">{c.name}</span>
            {waiting > 0 && <span className="count-pill waiting" title="Waiting on you">{waiting}</span>}
            {busy.has(c.id) ? <span className="webchat-busy" title="Working" /> : working > 0 && <span className="count-pill" title={`${working} agent${working > 1 ? 's' : ''} working`}>{working}</span>}
            <span className="project-actions">
              <button className="icon-button small" title="Rename" onClick={(e) => { e.stopPropagation(); startRename(c.id, c.name) }}>
                ✎
              </button>
              <button className="icon-button small" title="Remove from Chats" onClick={(e) => { e.stopPropagation(); void remove(c.id, c.name) }}>
                ×
              </button>
            </span>
          </>
        )}
      </li>
    )
  }
  const menuWeb = menu?.kind === 'web' ? webChats.find((w) => w.id === menu.id) : undefined
  const menuGroup = menu?.kind === 'group' ? groups.find((g) => g.id === menu.id) : undefined
  const menuGroupIndex = menuGroup ? groups.indexOf(menuGroup) : -1
  const menuProject = menu?.kind === 'project' ? state.projects.find((p) => p.id === menu.id) : undefined
  // Pause / Resume the whole project from its right-click menu (shared/projectPauseMenu.ts).
  const pauseItem = menuProject ? projectPauseItem(menuProject.id, workPauses, usagePauses, pause.phase === 'updating') : null
  const runPauseItem = (projectId: string, item: ProjectPauseItem) => {
    setMenu(null)
    const run = async () => {
      if (item.action === 'pause') return pauseProjectWork(projectId)
      if (item.resumeWork) await resumeProjectWork(projectId)
      for (const account of item.usageAccounts) await api.resumeUsagePause(account)
    }
    run().catch((e) => alert(errorText(e)))
  }

  // What a project needs from you or is busy with (the pills on its row, and on a closed group's header).
  const attentionOf = (p: Project): Attention => ({
    // Blocked writes are "needs you" items too, so only count them once.
    // Threads ready to check have their own tag but aren't waiting on you.
    waiting: (activities[p.id]?.waiting.filter((w) => w.kind !== 'blocked').length ?? 0) + pendingAsks(asks, p.id).filter((r) => r.source !== 'ready').length + (extraWaiting?.[p.id] ?? 0),
    working: activities[p.id]?.runs.filter((r) => !r.endedAt).length ?? 0
  })

  // ---- Project groups (src/shared/projectGroups.ts): collapsible, one level ----
  // Shown in the order you dragged them into (state.projectOrder); without one, the order they always had.
  const shown = useMemo(() => orderProjects(projects, state.projectOrder), [projects, state.projectOrder])
  const { sections, ungrouped } = useMemo(() => sectionsOf(groups, shown), [groups, shown])
  // While a project is dragged: the line where it would land (before or after a row), or the group header it would join.
  const [dropMark, setDropMark] = useState<{ id: string; where: DropWhere | 'into' } | null>(null)
  const applyGroup = async (op: GroupOp): Promise<AppState> => {
    const next = await api.projectGroupsApply(op)
    onChange(next)
    return next
  }
  const guarded = (p: Promise<unknown>) => void p.catch((e) => alert(errorText(e)))
  // A new group, named right away in its header; with a project in it when started from that project's menu.
  const newGroup = (projectIds: string[] = []) => {
    setMenu(null)
    setMenuOpen(false)
    const before = new Set(groups.map((g) => g.id))
    guarded(
      applyGroup({ op: 'create', name: DEFAULT_GROUP_NAME, projectIds }).then((next) => {
        const made = (next.projectGroups ?? []).find((g) => !before.has(g.id))
        if (made) {
          setRenamingId(made.id)
          setDraftName(made.name)
        }
      })
    )
  }
  const removeGroup = (g: ProjectGroup) => {
    setMenu(null)
    const n = g.projectIds.length
    const what = n ? `Its ${n === 1 ? 'project goes' : `${n} projects go`} back to the main list; nothing is deleted.` : ''
    if (confirm(`Delete the group "${g.name}"? ${what}`.trim())) guarded(applyGroup({ op: 'delete', id: g.id }))
  }
  const moveToGroup = (projectId: string, groupId: string | null) => {
    setMenu(null)
    guarded(applyGroup({ op: 'move', projectId, groupId }))
  }
  const setAllGroups = (collapsed: boolean) => {
    setMenu(null)
    setMenuOpen(false)
    guarded(applyGroup({ op: 'collapseAll', collapsed }))
  }
  // Drag and drop (native): a project dropped between two rows lands there (and in that row's group, or none); onto a group
  // header it joins the group; a group header onto another header takes its place. A line shows where it would go.
  const isProjectDrag = (e: React.DragEvent) => e.dataTransfer.types.includes(DRAG_PROJECT)
  const markDrop = (id: string, where: DropWhere | 'into') => setDropMark((m) => (m?.id === id && m.where === where ? m : { id, where }))
  const dropOnGroup = (groupId: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (isProjectDrag(e) || e.dataTransfer.types.includes(DRAG_GROUP)) {
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'move'
        if (isProjectDrag(e)) markDrop(groupId, 'into')
      }
    },
    onDrop: (e: React.DragEvent) => {
      const project = e.dataTransfer.getData(DRAG_PROJECT)
      const group = e.dataTransfer.getData(DRAG_GROUP)
      setDropMark(null)
      if (!project && !group) return
      e.preventDefault()
      e.stopPropagation()
      if (project) guarded(applyGroup({ op: 'placeIn', projectId: project, groupId }))
      else if (group !== groupId) guarded(applyGroup({ op: 'reorderOnto', id: group, ontoId: groupId }))
    }
  })
  const whereIn = (e: React.DragEvent): DropWhere => {
    const r = e.currentTarget.getBoundingClientRect()
    return e.clientY < r.top + r.height / 2 ? 'before' : 'after'
  }
  const dragProject = (id: string, disabled: boolean) => ({
    draggable: !disabled && !readOnly,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(DRAG_PROJECT, id)
      e.dataTransfer.effectAllowed = 'move'
    },
    onDragEnd: () => setDropMark(null),
    onDragOver: (e: React.DragEvent) => {
      if (!isProjectDrag(e)) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      markDrop(id, whereIn(e))
    },
    onDrop: (e: React.DragEvent) => {
      const project = e.dataTransfer.getData(DRAG_PROJECT)
      setDropMark(null)
      if (!project) return
      e.preventDefault()
      e.stopPropagation()
      if (project !== id) guarded(applyGroup({ op: 'place', projectId: project, anchorId: id, where: whereIn(e) }))
    }
  })
  // Dropped on empty space in the list: to the end of the main list (out of its group).
  const dropOnList = {
    onDragOver: (e: React.DragEvent) => {
      if (isProjectDrag(e)) e.preventDefault()
    },
    onDrop: (e: React.DragEvent) => {
      const project = e.dataTransfer.getData(DRAG_PROJECT)
      setDropMark(null)
      if (!project) return
      e.preventDefault()
      const last = ungrouped[ungrouped.length - 1]
      if (last && last.id !== project) guarded(applyGroup({ op: 'place', projectId: project, anchorId: last.id, where: 'after' }))
      else if (groupOf(groups, project)) moveToGroup(project, null)
    }
  }
  const startGroupRename = (g: ProjectGroup) => {
    setMenu(null)
    if (readOnly) return
    setRenamingId(g.id)
    setDraftName(g.name)
  }
  const groupHeader = (g: ProjectGroup, members: Project[]) => {
    const closed = !!g.collapsed
    const at = groupAttention(members, attentionOf)
    const hasSelected = closed && members.some((p) => p.id === state.selectedProjectId) && !state.selectedWebChatId && !tess.open
    const hint = [at.waiting ? `${at.waiting} waiting on you` : '', at.working ? `${at.working} agent${at.working > 1 ? 's' : ''} working` : ''].filter(Boolean).join(', ')
    return (
      <li
        key={g.id}
        className={`group-header${closed ? ' closed' : ''}${hasSelected ? ' has-selected' : ''}${dropMark?.id === g.id && dropMark.where === 'into' ? ' drop-into' : ''}`}
        data-group-id={g.id}
        draggable={renamingId !== g.id && !readOnly}
        onDragStart={(e) => {
          e.dataTransfer.setData(DRAG_GROUP, g.id)
          e.dataTransfer.effectAllowed = 'move'
        }}
        {...dropOnGroup(g.id)}
        onClick={() => renamingId !== g.id && guarded(applyGroup({ op: 'toggle', id: g.id }))}
        onDoubleClick={() => startGroupRename(g)}
        onContextMenu={(e) => openMenu(e, 'group', g.id)}
        title={`${g.name}: ${members.length} project${members.length === 1 ? '' : 's'}${closed && hint ? `\n${hint}` : ''}\nClick to ${closed ? 'open' : 'close'}. Right-click to rename, move or delete the group. Drop a project here to add it.`}
      >
        <span className="group-chevron" aria-hidden="true">
          {closed ? '▸' : '▾'}
        </span>
        {renamingId === g.id ? (
          renameInput()
        ) : (
          <>
            <span className="group-name">{g.name}</span>
            {closed && (
              <>
                <span className="group-count" data-test="group-count" title={`${members.length} project${members.length === 1 ? '' : 's'} inside`}>
                  {members.length}
                </span>
                {at.waiting > 0 && (
                  <span className="count-pill waiting" data-test="group-waiting" title={`Inside: ${hint}`}>
                    {at.waiting}
                  </span>
                )}
                {at.working > 0 && <span className="webchat-busy" data-test="group-working" title={`Inside: ${hint}`} />}
              </>
            )}
            <span className="project-actions">
              <button
                className="icon-button small"
                title="Rename group"
                onClick={(e) => {
                  e.stopPropagation()
                  startGroupRename(g)
                }}
              >
                ✎
              </button>
              <button
                className="icon-button small"
                title="Delete group (its projects stay)"
                onClick={(e) => {
                  e.stopPropagation()
                  removeGroup(g)
                }}
              >
                ×
              </button>
            </span>
          </>
        )}
      </li>
    )
  }

  // A thread open full size in place of the selected project's chat (ThreadView.tsx): marked under its
  // project ("You are here"), and "← Orchestrator" pinned at the bottom goes back. Never on the phone.
  const threadView = useThreadView()
  const threadOpen = showBack(threadView, { projectId: state.selectedProjectId ?? null, webChatId: selectedWeb, tess: tess.open, readOnly })
  const threadTitle = threadOpen ? (activities[threadView!.projectId]?.runs.find((r) => r.id === threadView!.agentId)?.task ?? 'Thread') : ''
  const threadProject = threadOpen ? (projectNames[threadView!.projectId] ?? 'the project') : ''

  // One project row (and its web chats). `groupId`: it is shown inside that group.
  const projectRow = (p: Project, groupId?: string) => {
    const { working, waiting } = attentionOf(p)
    // The project row is its orchestrator: selected when that's the chat open (not one of its web chats).
    const selected = p.id === state.selectedProjectId && !selectedWeb && !tess.open
    // Its pet's mood: error > needs you > working > asleep (a paused project rests).
    const pausedProject = workPauses.some((v) => v.projectId === p.id)
    const petSignals = {
      readinessError: problems.has(p.id),
      waiting,
      busy: !pausedProject && (busy.has(p.id) || !!activities[p.id]?.orchestrator?.busy),
      agentsWorking: pausedProject ? 0 : (activities[p.id]?.runs.filter((r) => !r.endedAt && !r.paused).length ?? 0)
    }
    const petState = petStateOf(petSignals)
    const petAlsoWorks = petAlsoWorking(petSignals)
    // Being shredded in the background (src/main/shred.ts, SAFE-50): greyed out, marked, nothing opens it.
    const shredding = !!p.shredding
    const shredJob = shredding ? shredJobs.find((j) => j.projectId === p.id) : undefined
    const shredNote = shredJob ? jobNote(shredJob) : SHRED_JOB.stopping
    // Shown at once, from what the window holds; the main process is told afterwards (projectSwitchStore.ts).
    const select = async (clickAt?: number) => {
      // Selecting the orchestrator also goes back from an open worker thread.
      if (shredding) return
      if (selected) return closeThreadView()
      closeTess()
      if (p.id !== state.selectedProjectId || selectedWeb) await showProject(p.id, state.selectedProjectId ?? null, onChange, { clickAt, chatCached: chatLoaded(p.id) })
    }
    return (
      <Fragment key={p.id}>
      <li
        className={`${selected ? 'project selected' : webChats.some((w) => w.id === selectedWeb && w.projectId === p.id) ? 'project parent' : 'project'} has-pet${groupId ? ' in-group' : ''}${shredding ? ' shredding' : ''}${dropMark?.id === p.id && dropMark.where !== 'into' ? ` drop-${dropMark.where}` : ''}`}
        data-project-id={p.id}
        data-tour="project-menu"
        {...railTip.bind(`${p.name}: ${PET_WORDS[petState]}`)}
        role={compact ? 'button' : undefined}
        tabIndex={compact ? 0 : undefined}
        aria-label={compact ? `${p.name}: ${PET_WORDS[petState]}` : undefined}
        aria-pressed={compact ? selected : undefined}
        onKeyDown={compact ? (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void select() }
        } : undefined}
        {...(!compact ? dragProject(p.id, renamingId === p.id) : {})}
        onClick={(e) => { railTip.hide(); return select(e.timeStamp) }}
        onDoubleClick={() => !compact && !shredding && startRename(p.id, p.name)}
        onContextMenu={(e) => !compact && !shredding && openMenu(e, 'project', p.id)}
        aria-disabled={shredding || undefined}
        data-test={shredding ? 'shred-row' : undefined}
        title={shredding ? `${p.name}: ${SHRED_JOB.markTitle}
${shredNote}` : compact ? undefined : `${p.name}: ${PET_WORDS[petState]}\n${p.path}${goalOf(p) ? `\nGoal: ${clipGoal(goalOf(p), 300)}` : ''}\nRight-click for its folder, a web chat, its goal or its robot`}
      >
        {!compact && renamingId === p.id ? (
          renameInput()
        ) : (
          <>
            <span className={running.has(p.id) ? 'dot live' : 'dot'} title={running.has(p.id) ? 'Orchestrator running' : ''} />
            <SidebarPet projectId={p.id} robot={pets.get(p.id)!.robot} scheme={pets.get(p.id)!.scheme} state={petState} alsoWorking={petAlsoWorks} selected={selected} />
            {!compact && <>
            <span className="project-text">
              <span className="project-name">{p.name}</span>
              {shredding && (
                <span className="project-path shred-row-note" data-test="shred-row-note">
                  {shredNote}
                </span>
              )}
            </span>
            <AccountBadge project={p} />
            <ChromeBadge projectId={p.id} />
            <ProcBadge projectId={p.id} />
            {/* Its Shred project stopped part way (src/main/shred.ts): Try again or Leave it in its Shred dialog. */}
            {shredding && (
              <span className="count-pill shredding" data-test="shred-shredding" title={SHRED_JOB.markTitle}>
                {SHRED_JOB.mark}
              </span>
            )}
            {!shredding && p.shredStopped && (
              <span className="count-pill paused" data-test="shred-partly" title={SHRED_PARTIAL.markTitle} onClick={(e) => { e.stopPropagation(); setShredFor(p) }}>
                {SHRED_PARTIAL.mark}
              </span>
            )}
            {/* You paused its work: it waits for Resume (src/main/workPause.ts). */}
            {/* Its Windows background tasks are held with it (projectOsTasksCore.ts): the tooltip says so. */}
            {workPauses.some((v) => v.projectId === p.id) && (
              <span
                className="count-pill paused"
                title={['Paused: open the project and press Resume to carry on', holdingText(workPauses.find((v) => v.projectId === p.id)?.osTasks)].filter(Boolean).join('\n')}
              >
                Paused
              </span>
            )}
            {waiting > 0 && (
              <span className="count-pill waiting" title="Waiting on you">
                {waiting}
              </span>
            )}
            {working > 0 && (
              <span className="count-pill" title={`${working} agent${working > 1 ? 's' : ''} working`}>
                {working}
              </span>
            )}
            <span className="project-actions">
              <button
                className="icon-button small"
                title="Rename"
                onClick={(e) => {
                  e.stopPropagation()
                  startRename(p.id, p.name)
                }}
              >
                ✎
              </button>
              <button
                className="icon-button small"
                title="Remove from list"
                onClick={(e) => {
                  e.stopPropagation()
                  remove(p.id, p.name)
                }}
              >
                ×
              </button>
            </span>
            </>}
          </>
        )}
      </li>
      {!compact && selected && threadOpen && threadView!.projectId === p.id && (
        <li className={groupId ? 'thread-here in-group' : 'thread-here'} data-test="sidebar-thread-here" aria-current="page" title={`${threadTitle}\nOpen in place of ${p.name}'s chat`}>
          <span className="thread-here-title">{threadTitle}</span>
          <span className="thread-here-pill">You are here</span>
        </li>
      )}
      {!compact && webChats.filter((w) => w.projectId === p.id).map((w) => webRow(w, true))}
      </Fragment>
    )
  }

  return (
    <nav className={compact ? 'sidebar sidebar-rail' : 'sidebar'} aria-label="Projects and devices" style={width ? { width, borderRightWidth: 0 } : undefined}>
      {pendingRemove && (
        <div className="modal-backdrop" data-test="remove-project-confirm" onMouseDown={() => setPendingRemove(null)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Remove from list" onMouseDown={(e) => e.stopPropagation()}>
            <h2>Remove "{pendingRemove.name}" from the list?</h2>
            <p>{pendingRemove.message.replace(/^Remove ".*?" from the list\?\s*/, '')}{pendingRemove.chat ? '' : ' You can add it back any time.'}</p>
            <div className="row end">
              <button autoFocus onClick={() => setPendingRemove(null)}>
                Cancel
              </button>
              <button className="primary" data-test="remove-project-yes" onClick={() => void confirmRemove()}>
                Remove
              </button>
            </div>
          </div>
        </div>
      )}
      {/* The quick Evani.Link switch, above EVANI AI; shows only once Evani.Link is set up on this PC (LinkQuickSwitch.tsx). Not in Remote. */}
      {!readOnly && <LinkQuickSwitch compact={compact} />}
      {/* EVANI AI: your assistant for every project, always here above the projects. */}
      <div className={onToggleCollapsed && !readOnly ? 'sidebar-top has-toggle' : 'sidebar-top'}>
      <ul className="project-list tess-entry">
        <li
          className={tess.open ? 'project selected' : 'project'}
          data-test="tess-button"
          data-tour="sidebar-evani-ai"
          {...railTip.bind('EVANI AI: your assistant for every project')}
          role={compact ? 'button' : undefined}
          tabIndex={compact ? 0 : undefined}
          aria-label={compact ? 'EVANI AI: your assistant for every project' : undefined}
          aria-pressed={compact ? tess.open : undefined}
          onKeyDown={compact ? (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTess() }
          } : undefined}
          onClick={() => { railTip.hide(); openTess() }}
          title={`EVANI AI: your assistant for every project (Ctrl+J)
${tessWorking ? 'Working' : tessNeeds ? 'Needs you' : 'Idle'}`}
        >
          <span className={tess.status.live || running.has(ASSISTANT_ID) ? 'dot live' : 'dot'} title={tess.status.live || running.has(ASSISTANT_ID) ? 'Its conversation is running' : ''} />
          <TessOrb size="small" busy={tessWorking} />
          <span className="project-text">
            <span className="project-name">EVANI AI</span>
            <span className="project-path">Your assistant for every project</span>
          </span>
          {tessNeeds > 0 && (
            <span className="count-pill waiting" title="Needs you">
              {tessNeeds}
            </span>
          )}
          {tessWorking && <span className="webchat-busy" title="Working" />}
        </li>
      </ul>
      {onToggleCollapsed && !readOnly && (
        <button type="button" className="icon-button sidebar-collapse" data-test="sidebar-collapse"
          title={compact ? 'Expand projects' : 'Collapse projects'}
          aria-label={compact ? 'Expand projects' : 'Collapse projects'} aria-expanded={!compact}
          onClick={onToggleCollapsed}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d={compact ? 'm6 4 4 4-4 4' : 'm10 4-4 4 4 4'} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      </div>
      <div className="sidebar-navigation">
      {/* Projects: takes the room the other sections leave; its list scrolls inside it. */}
      <div className="sb-pane sb-projects" ref={panes.refs.projects}>
      <div className="sidebar-header" onContextMenu={(e) => openMenu(e, 'list', '')}>
        <span className="sb-section-name" data-test="projects-name" tabIndex={0} {...projectsTip.bind}>Projects{projectsTip.node}</span>
        {readOnly ? (
          // The phone: one plain button straight to the form (adding a folder and groups stay on the PC). A view-only phone hides it (phone.css .phone-act).
          <button type="button" className="project-new phone-act" data-test="phone-new-project" aria-expanded={creating} onClick={() => { setCreateError(''); setCreating(true) }}>
            New project
          </button>
        ) : (
          <button className="icon-button" data-tour="project-add" title="New project or add a folder" onClick={() => setMenuOpen(!menuOpen)}>
            +
          </button>
        )}
        {menuOpen && !readOnly && (
          <div className="menu" onMouseLeave={() => setMenuOpen(false)}>
            <button
              onClick={() => {
                setMenuOpen(false)
                setCreating(true)
              }}
            >
              New project…
              <span className="muted small">New folder in {state.settings.projectsRoot}</span>
            </button>
            <button
              onClick={async () => {
                setMenuOpen(false)
                const { folderNote, ...next } = await api.addProject()
                onChange(next)
                setFolderNote(folderNote ?? '')
              }}
            >
              Add existing folder…
            </button>
            <button data-test="new-group" onClick={() => newGroup()} title="A folder in the list to keep projects together; click it to open or close">
              New group…
            </button>
            {groups.length > 0 && (
              <button onClick={() => setAllGroups(!allCollapsed(groups))}>{allCollapsed(groups) ? 'Expand all groups' : 'Collapse all groups'}</button>
            )}
          </div>
        )}
      </div>

      {creating && (
        <form
          className="new-project"
          onSubmit={(e) => {
            e.preventDefault()
            create()
          }}
        >
          <Dictate>
            <input
              autoFocus
              placeholder="Project name"
              value={newName}
              onChange={(e) => { setNewName(e.target.value); setCreateError('') }}
              onKeyDown={(e) => e.key === 'Escape' && setCreating(false)}
              aria-label="Project name"
              data-test="new-project-name"
            />
          </Dictate>
          {readOnly && (
            <>
              <Dictate>
                <textarea
                  placeholder="Goal (optional): what it's for and what done looks like"
                  aria-label="Project goal (optional)"
                  data-test="new-project-goal"
                  rows={3}
                  maxLength={GOAL_MAX_CHARS}
                  value={newGoal}
                  onChange={(e) => { setNewGoal(e.target.value); setCreateError('') }}
                />
              </Dictate>
              <Dictate>
                <input
                  placeholder="Inside a folder (optional), like Games"
                  aria-label="Inside a folder (optional)"
                  data-test="new-project-place"
                  maxLength={240}
                  value={newPlace}
                  onChange={(e) => { setNewPlace(e.target.value); setCreateError('') }}
                />
              </Dictate>
            </>
          )}
          <div className="muted small ellipsis" data-test="new-project-where">
            {readOnly ? NEW_PROJECT_WORDS.phoneWhere : <>{state.settings.projectsRoot}\{newName.trim() || '…'}</>}
          </div>
          {createError && <div className="error-line" role="alert">{createError}</div>}
          <div className="row end">
            <button type="button" onClick={() => setCreating(false)}>
              Cancel
            </button>
            <button type="submit" className="primary" data-test="new-project-create" disabled={!newName.trim() || makingProject}>
              {makingProject ? 'Creating…' : 'Create'}
            </button>
          </div>
        </form>
      )}

      {folderNote && !creating && (
        <div className="new-project" data-test="folder-note" role="status">
          <div className="small">{folderNote}</div>
          <div className="row end">
            <button type="button" onClick={() => setFolderNote('')}>
              OK
            </button>
          </div>
        </div>
      )}

      <div className="sidebar-scroll" ref={scrollerRef}>
      <ul className="project-list" onContextMenu={(e) => !compact && openMenu(e, 'list', '')} {...(!compact ? dropOnList : {})}>
        {/* Your groups first (one level), each opening and closing; then the projects in no group, as the list always was. */}
        {sections.map(({ group, projects: members }) => (
          <Fragment key={group.id}>
            {!compact && groupHeader(group, members)}
            {(compact || !group.collapsed) && members.map((p) => projectRow(p, group.id))}
          </Fragment>
        ))}
        {groupByAccount(ungrouped, accounts).map((group) => (
          <Fragment key={group.account?.id ?? 'all'}>
        {!compact && group.account && (
          <li className="account-group-header" title={`Projects that run on ${group.account.label}`}>
            {group.account.label}
          </li>
        )}
        {group.projects.map((p) => projectRow(p))}
          </Fragment>
        ))}
      </ul>

      {projects.length === 0 && !creating && <p className="muted padded">Press + to create a project or add a folder.</p>}
      </div>
      </div>

      {/* The lines between the sections: drag to resize, arrow keys too, double-click to reset (sidebarPanes.ts). */}
      <div className="sb-splitter" data-test="splitter-projects-devices" {...panes.splitter('projects-devices', 'Resize Projects and Devices')} />
      {/* Test phones and tablets, each with its planner (DevicesSection.tsx). */}
      <div className="sb-pane sb-devices" ref={panes.refs.devices} style={compact ? undefined : panes.style.devices}>
        <DevicesSection compact={compact} onExpandSidebar={onToggleCollapsed} />
      </div>
      </div>

      {/* Chats (src/shared/quickChats.ts). Internal names (sb-lobby, the 'lobby' pane and its lines) are kept: saved sizes use them. */}
      <div className="sb-splitter" data-test="splitter-devices-lobby" {...panes.splitter('devices-lobby', 'Resize Devices and Chats')} />
      <div className="sb-pane sb-lobby" data-test="chats-section" ref={panes.refs.lobby} style={panes.style.lobby}>
        <div className="sidebar-header lobby-header chats-header">
          <span className="sb-section-name" data-test="chats-name" data-tour="sidebar-chats" tabIndex={0} {...chatsTip.bind}>Chats{chatsTip.node}</span>
          <button
            className="icon-button"
            data-test="chat-new"
            title="Start a chat"
            aria-haspopup="menu"
            aria-expanded={menu?.kind === 'agent'}
            onClick={(e) => {
              setChatError('')
              if (menu?.kind === 'agent') return setMenu(null)
              const r = e.currentTarget.getBoundingClientRect()
              setMenu({ x: Math.max(8, Math.min(r.right - 230, window.innerWidth - 238)), y: r.bottom + 4, kind: 'agent', id: '' })
            }}
          >
            +
          </button>
        </div>
        {chatError && <p className="error-line small" role="alert">{chatError}</p>}
        {chats.length > 0 ? (
          <ul className="project-list lobby-list chats-list" data-test="chats-list">{chats.map(chatRow)}</ul>
        ) : (
          <p className="muted small lobby-empty">Quick chats and small jobs, not tied to a project. Press + to start one.</p>
        )}
      </div>
      {/* Choose robot… from a project's right-click menu (robot/RobotPicker.tsx). */}
      {petPicker && pets.get(petPicker) && (
        <RobotPicker
          projectId={petPicker}
          projectName={state.projects.find((p) => p.id === petPicker)?.name ?? ''}
          robot={pets.get(petPicker)!}
          onPick={(change) => void api.mascotPick(petPicker, change).then(onChange, (e) => alert(errorText(e)))}
          onClose={() => setPetPicker(null)}
        />
      )}

      {tabsFor && state.projects.some((p) => p.id === tabsFor) && (
        <CustomizeTabs project={state.projects.find((p) => p.id === tabsFor)!} defaultHiddenTabs={state.settings.defaultHiddenTabs} installedTabs={state.settings.installedTabs} labsTabs={state.settings.labsTabs} onChange={onChange} onClose={() => setTabsFor(null)} />
      )}

      {syncFor && state.projects.some((p) => p.id === syncFor) && <SyncWith project={state.projects.find((p) => p.id === syncFor)!} onClose={() => setSyncFor(null)} />}

      {pathFor && state.projects.some((p) => p.id === pathFor) && (
        <ChangePath project={state.projects.find((p) => p.id === pathFor)!} onChange={onChange} onClose={() => setPathFor(null)} />
      )}

      {shredFor && (
        <ShredProject project={shredFor} onChange={onChange} onClose={() => setShredFor(null)} />
      )}

      {menu && (
        <div className="context-menu" ref={menuRef} style={{ left: menu.x, top: menu.y }} role={menu.kind === 'agent' ? 'menu' : undefined} data-test={menu.kind === 'agent' ? 'chat-agent-menu' : undefined}>
          {/* + on Chats: which agent the new chat talks to (the accounts the chat header's picker offers). */}
          {menu.kind === 'agent' && (
            <>
              <div className="context-menu-title muted small">Chat with…</div>
              <button role="menuitem" data-test="chat-agent-claude" onClick={() => void startChat(null)}>
                Claude
              </button>
              {chatAgents.map((a) => (
                <button key={a.id} role="menuitem" data-test="chat-agent-openai" disabled={a.off} title={a.off ? `${a.label}: sign in to it in Settings › Accounts first` : a.label} onClick={() => void startChat(a.id)}>
                  ChatGPT{chatAgents.length > 1 ? <span className="muted small"> · {a.label}</span> : null}
                </button>
              ))}
              {chatAgents.length === 0 && (
                <button role="menuitem" data-test="chat-agent-openai" disabled title="Add a ChatGPT account in Settings › Accounts to chat with it">
                  ChatGPT <span className="muted small">· add an account in Settings</span>
                </button>
              )}
            </>
          )}
          {menuProject && (
            <>
              <button onClick={() => startWebChat(menuProject.id)}>
                <WebIcon /> Start web chat
              </button>
              {pauseItem && (
                <>
                  <div className="context-menu-sep" />
                  <button data-test="project-pause-item" disabled={pauseItem.disabled} title={pauseItem.title} onClick={() => runPauseItem(menuProject.id, pauseItem)}>
                    {pauseItem.label}
                  </button>
                  <div className="context-menu-sep" />
                </>
              )}
              <button
                onClick={() => {
                  setMenu(null)
                  startRename(menuProject.id, menuProject.name)
                }}
              >
                Rename
              </button>
              <button onClick={() => editGoal(menuProject.id)} title="What this project is for and what done looks like (optional)">
                {goalOf(menuProject) ? 'Edit goal…' : 'Set goal (optional)…'}
              </button>
              <button onClick={() => choosePet(menuProject.id)} title="Pick its robot and colour">
                Choose robot…
              </button>
              <button data-test="customize-tabs-item" onClick={() => customizeTabs(menuProject.id)} title="Choose which tabs show in this project">
                Customize tabs…
              </button>
              {/* One project on several of your PCs (SyncWith.tsx, docs/sync-with.md). */}
              <button data-test="sync-with-item" onClick={() => syncWith(menuProject.id)} title={SYNC_MENU_TITLE}>
                {SYNC_MENU_LABEL}
              </button>
              {/* Groups (src/shared/projectGroups.ts): one group per project; the list opens right here. */}
              <button data-test="move-to-group" onClick={() => setMoveSub(!moveSub)} aria-expanded={moveSub} title="Keep it in a group of projects you can open and close">
                Move to group <span className="menu-arrow">{moveSub ? '▾' : '›'}</span>
              </button>
              {moveSub && (
                <div className="context-submenu">
                  {groups.map((g) => (
                    <button key={g.id} data-test="move-to-group-item" disabled={g.projectIds.includes(menuProject.id)} onClick={() => moveToGroup(menuProject.id, g.id)}>
                      {g.projectIds.includes(menuProject.id) ? '✓ ' : ''}
                      {g.name}
                    </button>
                  ))}
                  <button data-test="move-to-new-group" onClick={() => newGroup([menuProject.id])}>
                    New group…
                  </button>
                  {groupOf(groups, menuProject.id) && (
                    <button data-test="remove-from-group" onClick={() => moveToGroup(menuProject.id, null)}>
                      Remove from group
                    </button>
                  )}
                </div>
              )}
              <div className="context-menu-sep" />
              <div className="context-menu-path" title={menuProject.path}>
                {menuProject.path}
              </div>
              <button onClick={() => copyPath(menuProject.path)}>Copy path</button>
              <button onClick={() => openFolder(menuProject.id)}>Open folder</button>
              {!isAssistant(menuProject) && (
                <button data-test="change-path-item" onClick={() => changePath(menuProject.id)} title={menuProject.pendingPathMove ? 'A move is waiting for this project’s work to finish' : 'Move the project, relink a folder you moved, or link a second folder'}>
                  Change path…{menuProject.pendingPathMove ? <span className="muted small"> · waiting</span> : menuProject.oldCopy ? <span className="muted small"> · old copy kept</span> : null}
                </button>
              )}
              <div className="context-menu-sep" />
              <button
                onClick={() => {
                  setMenu(null)
                  remove(menuProject.id, menuProject.name)
                }}
              >
                Remove from list
              </button>
              {/* Shred project (ShredProject.tsx, the Evani Bible's SAFE-28): last, on its own, in red. */}
              {!isAssistant(menuProject) && (
                <>
                  <div className="context-menu-sep" />
                  <button
                    className="shred-item"
                    data-test="shred-project-item"
                    title={SHRED_MENU_TITLE}
                    onClick={() => {
                      setMenu(null)
                      setShredFor(menuProject)
                    }}
                  >
                    {SHRED_LABEL}
                  </button>
                </>
              )}
            </>
          )}
          {menuGroup && (
            <>
              <button onClick={() => startGroupRename(menuGroup)}>Rename group</button>
              <button onClick={() => { setMenu(null); void applyGroup({ op: 'toggle', id: menuGroup.id }).catch((e) => alert(errorText(e))) }}>
                {menuGroup.collapsed ? 'Open group' : 'Close group'}
              </button>
              <button disabled={menuGroupIndex <= 0} onClick={() => { setMenu(null); guarded(applyGroup({ op: 'reorder', id: menuGroup.id, to: 'up' })) }}>
                Move up
              </button>
              <button disabled={menuGroupIndex >= groups.length - 1} onClick={() => { setMenu(null); guarded(applyGroup({ op: 'reorder', id: menuGroup.id, to: 'down' })) }}>
                Move down
              </button>
              <div className="context-menu-sep" />
              <button onClick={() => setAllGroups(false)}>Expand all</button>
              <button onClick={() => setAllGroups(true)}>Collapse all</button>
              <button onClick={() => newGroup()}>New group…</button>
              <div className="context-menu-sep" />
              <button data-test="delete-group" onClick={() => removeGroup(menuGroup)}>
                Delete group…
              </button>
            </>
          )}
          {menu?.kind === 'list' && (
            <>
              <button data-test="list-new-group" onClick={() => newGroup()}>
                New group…
              </button>
              {groups.length > 0 && (
                <>
                  <button onClick={() => setAllGroups(false)}>Expand all</button>
                  <button onClick={() => setAllGroups(true)}>Collapse all</button>
                </>
              )}
            </>
          )}
          {menuWeb && (
            <>
              {menuWeb.remote?.url && (
                <a className="menu-link" href={menuWeb.remote.url} target="_blank" rel="noreferrer" onClick={() => setMenu(null)}>
                  <WebIcon /> Open on claude.ai
                </a>
              )}
              <button
                onClick={() => {
                  setMenu(null)
                  startRename(menuWeb.id, menuWeb.title)
                }}
              >
                Rename
              </button>
              <button onClick={() => removeWeb(menuWeb)}>Remove web chat</button>
            </>
          )}
        </div>
      )}

      <div className="sb-splitter" data-test="splitter-lobby-footer" {...panes.splitter('lobby-footer', 'Resize Chats and the bottom area')} />
      <div className="sidebar-footer" ref={panes.refs.footer} style={panes.style.footer}>
        {/* Scrolls inside itself when it is made short; the buttons below it always stay. */}
        <div className="sidebar-footer-body" ref={panes.refs.footerBody}>
        {/* Top: Chrome, "I'm away" and the notifications. Raising the line above moves these up; the room
            it makes goes to the notifications, which scroll inside it when there are more (sidebarLayout.ts). */}
        <div className="sidebar-footer-top" data-test="sidebar-footer-top">
          <ChromeIndicator selectedProjectId={state.selectedProjectId} onChange={onChange} />
          {/* "I'm away": decide questions for you after a wait (AwayControls.tsx). */}
          <AwaySwitch />
          <div className="sidebar-footer-notes" data-test="sidebar-footer-notes">
            <AskTags projectNames={projectNames} />
          </div>
        </div>
        {/* Bottom: these stay put, just above the buttons. */}
        <div className="sidebar-footer-status" data-test="sidebar-footer-status">
          <ClaudeReadyLine state={state} />
          {/* Work paused near a plan limit, until it resets (src/main/usagePause.ts). */}
          <UsagePauseBanner />
          {/* Disk clean-up deleting in the background: "Deleting… 38%", a click opens it (DiskDeleteIndicator.tsx). */}
          <DiskDeleteIndicator />
          {/* AI Capacity: one line; a click opens the AI Usage & Capacity window (UsageMeter.tsx). */}
          <UsageMeter />
          {/* Burn mode: each burning project with Stop, or start one for the open project (BurnMode.tsx). */}
          <BurnSidebar state={state} onChange={onChange} />
        </div>
        </div>
        <div className="sidebar-footer-actions">
        <div className="row">
          {/* Release notes for this and earlier versions; the dot shows while the newest ones are unread (whatsNewStore.ts). */}
          <button
            className="text-button wn-button"
            data-test="whatsnew-button"
            data-tour="whatsnew-button"
            data-unseen={whatsNewUnseen ? 'true' : 'false'}
            title={whatsNewUnseen ? "What's New: there are release notes you haven't read yet" : "What's New: release notes for this and earlier versions"}
            onClick={() => openWhatsNew()}
          >
            ✨ What’s New
            {whatsNewUnseen && <span className="wn-dot" data-test="whatsnew-dot" aria-label="New release notes" />}
          </button>
          <button className="text-button" data-tour="sidebar-settings" onPointerEnter={onSettingsIntent} onFocus={onSettingsIntent} onClick={onOpenSettings}>
            ⚙ Settings
          </button>
          {/* Icon only, so the row (which wraps) stays short. */}
          <button
            className="text-button"
            data-test="pause-and-quit"
            data-tour="pause-and-quit"
            aria-label="Pause all and quit"
            title="Pause all and quit: every agent finishes its current step, your work is saved, then Evani.App closes. It carries on next time Evani.App starts."
            onClick={onPauseAndQuit}
            disabled={pause.phase === 'updating'}
          >
            ⏻
          </button>
          <button className="text-button" data-tour="sidebar-schedules" title="Schedules for every project: prompts sent at set times, on usage resets or after work finishes" onClick={() => openSchedules()}>
            ⏰ Schedules
          </button>
          <button className="text-button" data-test="feedback-button" title="Tell us about a bug or an idea. Nothing is sent until you press Send." onClick={() => openFeedback()}>
            💬 Feedback
          </button>
          {/* The "Hey Evani" microphone indicator goes here when voice is on (voice/VoiceLayer.tsx). */}
          <span id="voice-slot" className="voice-slot" />
        </div>
        {/* On its own row: in the row above it ran past the sidebar's edge, under the chat, and clicks never reached it. */}
        {/* Only when there's something to install (or an update is under way); Settings › General › Update anyway forces one.
            "Update (no pause needed)" when only the window changed (UpdateButton.tsx). */}
        <UpdateButton pause={pause} onRestart={onRestart} />
        {/* This PC's exact build, so two PCs can be compared at a glance: version, dev tag, short commit (BuildVersionLabel.tsx). */}
        <BuildVersionLabel />
        </div>
      </div>
      {/* A thread open full size: one click back to the project's orchestrator chat, as it was. Pinned here, never scrolls. */}
      {threadOpen && (
        <button className="back-to-orchestrator" data-test="back-to-orchestrator" title={`${backHint(threadProject)} (Esc)`} onClick={() => closeThreadView()}>
          <span className="bto-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
              <path d="M5 4l7 8 7-8M12 12v8" />
              <circle cx="5" cy="4" r="2" fill="currentColor" />
              <circle cx="19" cy="4" r="2" fill="currentColor" />
              <circle cx="12" cy="20" r="2" fill="currentColor" />
            </svg>
          </span>
          <span className="bto-text">
            <span className="bto-label">← Orchestrator</span>
            <span className="bto-hint">{backHint(threadProject)}</span>
          </span>
        </button>
      )}
      {railTip.tooltip}
    </nav>
  )
}
