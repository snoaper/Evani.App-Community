// Evani.App's guards for a Codex worker's steps (the logic and its reasons: codexGuardCore.ts).
//
// One local endpoint for the whole app (127.0.0.1, a random port, made the first time a Codex worker
// starts); each run gets its own token. Codex runs the hook script (in Evani.App's data folder, where
// agents can't change it: dataGuardCore.ts 'codex-guard') before every step, and the endpoint puts the
// step through the same hook functions Claude workers' steps go through (orchestrator.ts):
//   pause (toolGate.ts), data folder (dataGuard.ts), stopping processes (appKillGuard.ts), keys folder
//   (keyFolderGate.ts), the safety list (procOwner.ts), the folder lock, publishing live and payments
//   (bypassGate.ts), hidden tabs (tabTools.ts: the tools of a tab hidden in the project, Evani.App's
//   own evani tools under their Claude names and x-share), Burn mode (burnGate.ts) and QQloop
//   (qqLoop.ts); the edit journal (workJournal.ts) records each file a patch changes, so Stop's
//   "remove" can put it back.
// Left out, and why: the add-ins hook (addinHooks.ts: it reads Claude transcripts and Claude tool
// names), the Chrome, desktop and real-input guards (Claude-only tools a Codex worker doesn't have), and the in-flight tracking of toolGate (a Codex run isn't paused at a step: its
// steps are refused while Evani.App pauses, and it ends with a report).
// Only Evani.App's hooks run: each run marks the project and the folders above it untrusted, so hooks
// and settings in their `.codex` folders don't load, and the folder lock refuses changing those folders.
//
// Where this PC and its Codex have it (Codex 0.162+, Windows 11 24H2+), the run's commands also go
// into Codex's own Windows sandbox, MXC (codexSandboxCore.ts): Windows itself refuses them the private
// data, the keys folder and credential files, and writes outside the project, however a command gets
// there. Every run verifies it with the same profile and environment. A failed Windows check holds
// both chat and workers; a later start checks again so a repaired sandbox isn't held by stale state.

import fs from 'node:fs'
import { gamePolicyHook } from './gameEnginePolicyRuntime'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { app } from 'electron'
import { smokeTest } from './health'
import { limitTimer } from './limitTimerCore'
import type { Project } from '../shared/types'
import {
  CODEX_GUARD_SCRIPT,
  CODEX_GUARD_TOKEN_ENV,
  CODEX_GUARD_URL_ENV,
  codexGuardArgs,
  codexHookCommand,
  codexHookScript,
  codexRunHooks,
  codexUntrustArgs,
  codexVersionOf,
  codexWorkerEnv,
  createCodexGuardServer,
  createCodexGuardWatch,
  deny,
  runCodexHookPreflight,
  codexSubAgentHook,
  type CodexGuardServer
} from './codexGuardCore'
import type { GuardHook } from './codexGuardCore'
import { pollLoopDenial } from '../shared/workHabits'
import { toolGate } from './toolGate'
import {
  codexDenyPaths,
  codexExecutionRequirements,
  codexMxcArgs,
  codexMxcProfile,
  mxcWorthTrying,
  newCanaryMarker,
  projectClashesWithDeny,
  runCodexMxcCheck,
  mxcSetupDiagnostic,
  usableDenyPaths
} from './codexSandboxCore'
import { dataGuardDirs, dataGuardHook } from './dataGuard'
import { PRIVATE_ITEMS } from './dataGuardCore'
import { appKillHook } from './appKillGuard'
import { noteMapRead } from './evaniMapReads'
import { computerQueueCodexStep } from './computerQueue'
import { keyGuardHookAsync, keysFolder } from './keyFolderGate'
import { killTree } from './killTree'
import { safetyListCheck } from './procOwner'
import { OWNER_RETRY_ANSWER_MS } from './procOwnerCore'
import { ownerOn } from './processJob'
import { burnGate } from './burnGate'
import { journalHook } from './workJournal'
import { fileDeskCodexCheck, fileDeskCodexHook, fileNoticeCodex } from './fileDeskEntry'
import { qqPreToolHook } from './qqLoop'
import { getState } from './store'
import { projectBuildEnv } from './buildStorageCore'
import { webSearchOn } from '../shared/webSearch'
import { tabToolDenial } from '../shared/tabTools'
import { hiddenTabsFor } from '../shared/projectTabs'
import { notInstalledTabs } from '../shared/tabCatalog'
import { labsOff } from '../shared/collab'
import { CODEX_CONFIG } from './providerAccountsCore'
import { CODEX_SAFETY_RULES_FILE, codexSafetyRules, codexTempDir } from './codexRunCore'
import { ensureEvaniRoot } from './evaniDirCore'
import { CODEX_SKILLS_STORE, evaniSkillsFolder, syncCodexSkills } from './evaniSkillsCore'
import { takeSentWorkerUpdate } from './sentMessageBridge'
import { promptStagesRuntime } from './promptStagesBridge'
import { codexWorkerDesk } from './codexWorkerDesk'
import { chainDrives, codexWorkerPre, onceSafetyList } from './gateChain'
import { workspaceStepEnd, workspaceStepStart } from './workspaceRouter'
import { moneyGuardHook } from './moneyGuard'
import { DESK_WAIT_MS, codexStepCard, deskDrives } from './cardDesk'
import { codexPauseWords, codexRuntimeStep } from './codexHelperLive'

const log = (line: string) => console.log(`[codex guard] ${line}`)

let server: Promise<CodexGuardServer> | null = null

function theServer(): Promise<CodexGuardServer> {
  if (!server) {
    server = createCodexGuardServer({ log })
    // A failed start is tried again by the next run.
    server.catch(() => (server = null))
  }
  return server
}

/** Closes the shared guard endpoint (the next run starts it again): a test's process can then end on its own. */
export async function closeCodexGuardServer(): Promise<void> {
  const s = server
  server = null
  if (s) await s.then((x) => x.close(), () => {})
}

// The hook script, written when it's missing or not ours (every run checks it).
function writeScript(chat = false): string {
  const file = path.join(app.getPath('userData'), 'codex-guard', chat ? `chat-${CODEX_GUARD_SCRIPT}` : CODEX_GUARD_SCRIPT)
  const want = chat ? codexHookScript(3_600_000) : codexHookScript()
  let have: string | null = null
  try {
    have = fs.readFileSync(file, 'utf8')
  } catch {}
  if (have !== want) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, want)
  }
  return file
}

// The Codex CLI's version (`codex --version`), read once per program file; null when it can't be read.
const versions = new Map<string, number[] | null>()
export async function codexVersion(exe: string): Promise<number[] | null> {
  let key = exe
  try {
    key = `${exe}|${fs.statSync(exe).mtimeMs}`
  } catch {}
  if (versions.has(key)) return versions.get(key) ?? null
  // Its own limit, not execFile's: that one throws the output away, so a Codex that answered while Evani.App was held up
  // read as no version and its worker was refused with "update Codex" (limitTimerCore.ts).
  const v = await new Promise<number[] | null>((resolve) => {
    let answered = false
    let clear = (): void => {}
    // (A stand-in execFile may answer before it returns: then no limit is set at all.)
    const child = execFile(exe, ['--version'], { windowsHide: true, env: codexWorkerEnv(process.env) }, (err, stdout) => {
      answered = true
      clear()
      resolve(err ? null : codexVersionOf(String(stdout)))
    })
    if (!answered)
      clear = limitTimer(15_000, () => {
        try {
          child?.kill()
        } catch {}
      })
  })
  if (v) versions.set(key, v)
  return v
}

// A sign-in's own Codex folder, ready for a run (workers, chats and helpers): its config file when it
// has none, Codex's own rule against stopping processes by name (codexRunCore.ts codexSafetyRules),
// written when it changed, and Evani.App's bundled skills offered to Codex (offerCodexSkills).
// null when ready; else why the folder couldn't be made.
export function prepareCodexHome(home: string): string | null {
  try {
    fs.mkdirSync(home, { recursive: true })
    const config = path.join(home, 'config.toml')
    if (!fs.existsSync(config)) fs.writeFileSync(config, CODEX_CONFIG)
  } catch (e) {
    return (e as Error).message
  }
  try {
    const rules = path.join(home, 'rules', CODEX_SAFETY_RULES_FILE)
    const want = codexSafetyRules()
    if (!fs.existsSync(rules) || fs.readFileSync(rules, 'utf8') !== want) {
      fs.mkdirSync(path.dirname(rules), { recursive: true })
      fs.writeFileSync(rules, want)
    }
  } catch (e) {
    // The engine's own name and its self-heal still protect the app; the brief says it too.
    log(`couldn't write Codex's safety rules in a Codex folder: ${(e as Error).message}`)
  }
  offerCodexSkills(home)
  return null
}

// Evani.App's bundled skills (everything in resources/evani-skills) offered to the
// Codex sessions that use this folder: links in <home>/skills to a refreshed copy in the data folder
// (evaniSkillsCore.ts syncCodexSkills says why). Optional for the AI, never required, and never a
// reason to stop a run: a failure is only logged.
export function offerCodexSkills(home: string): void {
  try {
    const folder = evaniSkillsFolder([app.getAppPath(), path.join(__dirname, '..', '..')])
    if (!folder) return
    const r = syncCodexSkills({ folder, store: path.join(app.getPath('userData'), CODEX_SKILLS_STORE), home })
    if (r.foreign.length) log(`left alone, already in a Codex folder's skills: ${r.foreign.join(', ')}`)
  } catch (e) {
    log(`couldn't offer Evani.App's skills to Codex: ${(e as Error).message}`)
  }
}

// The project temp folder a sandboxed worker's tests use (codexRunCore.ts codexTempDir: the sandbox's
// own refuses renames), inside the self-ignoring .evani folder (evaniDirCore.ts) so nothing in it is
// committed. A failure is only logged: its brief still names the folder, and a command can make it.
export function prepareCodexTemp(projectPath: string): void {
  try {
    const tmp = codexTempDir(projectPath)
    ensureEvaniRoot(projectPath)
    fs.mkdirSync(tmp, { recursive: true })
  } catch (e) {
    log(`couldn't make the project's Codex temp folder: ${(e as Error).message}`)
  }
}

export interface CodexGuardSetup {
  hookCommand?: string
  args: string[] // codexExecArgs' `guard`
  env: Record<string, string> // the Codex child's whole environment (allowlisted)
  // codexExecArgs' `sandbox`: verified MXC on Windows; null only for text-only or non-Windows runs.
  sandbox: string[] | null
  mode: string // which of the two, and why, for the log
  watch: ReturnType<typeof createCodexGuardWatch>
  end: () => Promise<void>
}

const onDisk = (p: string): string | null => {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return null
  }
}

// The sandbox for one run: its `codex exec` arguments when MXC passed its check here, else null and why not.
async function codexSandboxFor(
  p: Project,
  runId: string,
  codex: { exe: string; version: number[] | null },
  env: Record<string, string>,
  writableNow: readonly string[],
  readOnlyRun = false,
  investigation = false
): Promise<{ args: string[] | null; mode: string }> {
  const skip = mxcWorthTrying({ platform: process.platform, osRelease: os.release(), version: codex.version })
  if (skip) return { args: null, mode: `Sandbox capability check: ${skip}. Use a supported Windows build and Codex CLI, then retry.` }
  const failed = (why: string) => ({ args: null, mode: `Sandbox verification: ${why}` })
  try {
    const dataDirs = dataGuardDirs()
    const deny = usableDenyPaths(
      codexDenyPaths({ dataDirs, privateItems: PRIVATE_ITEMS, keysFolder: keysFolder(), home: os.homedir(), extra: env.CODEX_HOME ? [env.CODEX_HOME] : [] }),
      onDisk
    )
    const readOnly = [...new Set(dataDirs.map(onDisk).filter((d): d is string => !!d))]
    const project = onDisk(p.path) ?? p.path
    if (projectClashesWithDeny(project, [...deny, ...readOnly])) return failed('can’t run a project inside Evani.App’s data, keys or sign-in folders')
    const writable = writableNow.filter((w) => w && w !== p.path).map(onDisk).filter((w): w is string => !!w)
    const profileArgs = codexMxcArgs(codexMxcProfile({ writable, readOnly, deny, investigation, ...(readOnlyRun ? { workspace: 'read' as const } : {}) }))
    // The check reads a made-up marker in a denied folder (the guard's own, in the data folder).
    const canary = path.join(app.getPath('userData'), 'codex-guard', `mxc-check-${runId}.txt`)
    if (!projectClashesWithDeny(path.join(onDisk(path.dirname(canary)) ?? path.dirname(canary), path.basename(canary)), deny)) return failed('check file isn’t in a folder it denies')
    const marker = newCanaryMarker()
    fs.mkdirSync(path.dirname(canary), { recursive: true })
    fs.writeFileSync(canary, marker)
    let why: string | null
    try {
      // Without the project's own Codex settings, as in the run (codexUntrustArgs).
      const checkArgs = [...codexUntrustArgs([p.path, project]), ...profileArgs]
      why = await runCodexMxcCheck({ exe: codex.exe, profileArgs: checkArgs, env, cwd: p.path, canary, marker, killTree: (pid) => killTree(pid) })
    } finally {
      try {
        fs.rmSync(canary, { force: true })
      } catch {}
    }
    if (why) return failed(why)
    return { args: profileArgs, mode: `the Codex sandbox (MXC; ${deny.length} denied paths) with Evani.App’s checks` }
  } catch (e) {
    return failed(`couldn’t be set up. ${mxcSetupDiagnostic(e)}`)
  }
}

// The guards for one Codex run, checked end to end before it starts. `add`: what the run's own
// environment needs on top (its Codex folder, the device tools' token). `codex`: the run's Codex
// program and version (its sandbox, where it has one).
// `mode` (helpers, runModel.ts): 'text' refuses every step (a helper that only answers in words;
// Codex's read-only sandbox too; with `pictures`, only Codex's own picture tool may run); 'read' lets it read but never write: every write is refused here,
// and its commands run read-only (MXC with a read-only profile on Windows, which it needs there;
// Codex's own read-only sandbox elsewhere). 'work' (workers): as before.
export async function setUpCodexGuard(
  p: Project,
  runId: string,
  add: Record<string, string>,
  codex: { exe: string; version: number[] | null },
  o: { mode?: 'work' | 'read' | 'text'; investigation?: boolean; pictures?: boolean; chat?: { pre: GuardHook[]; post: GuardHook[] }; workIn?: () => string | null; keys?: boolean; runtime?: boolean; smoke?: boolean; external?: { servers: string[]; ask: NonNullable<import('./codexGuardCore').CodexGuardRun['mcpPermission']> } } = {}
): Promise<{ guard: CodexGuardSetup } | { error: string }> {
  const mode = o.mode ?? 'work'
  // Stage 6 T11b (`smoke`): the post-update conformance smoke's OpenAI helper (conformanceSmoke.ts), only in the hidden test
  // copy against a stand-in model on this PC. Its steps are Evani.App's own tools, never a command or an edit, so it runs
  // with Codex's own read-only sandbox instead of MXC (whose check would cost the update's time limit), and a step the safety
  // list has nothing to check (an Evani.App tool) isn't refused while the hidden copy has no safety list running. A command
  // or an edit is still refused: the list's "off" stands for every step it would check, and the folder lock is unchanged.
  const { smoke, protectedWindows } = codexExecutionRequirements({
    platform: process.platform, mode, chat: !!o.chat, smokeTest, standIn: o.smoke === true
  })
  const builds = mode === 'work' && !smoke ? projectBuildEnv(p, add) : {}
  // Chats and workers both verify the project servers' PermissionRequest hook on startup.
  const external = mode === 'work' && !smoke ? o.external : undefined
  // The safety list and the protected sandbox are both required on Windows (text-only helpers run no steps).
  if (protectedWindows && !ownerOn()) return { error: 'Evani.App’s safety list isn’t running, so its checks on a Codex worker’s steps couldn’t be set up.' }
  let script: string
  let srv: CodexGuardServer
  // Stage 6 T3: with the card desk on, a worker's step that needs the owner's OK waits on its card up to an hour, as
  // the OpenAI chat's own steps do (the chat's hour-long hook script, its endpoint wait and Codex's hook timeout).
  const long = !o.chat && mode === 'work' && deskDrives()
  try {
    script = writeScript(!!o.chat || long)
    srv = await theServer()
  } catch (e) {
    return { error: `its safety checks couldn’t be set up (${(e as Error).message}).` }
  }
  const live = () => getState().projects.find((x) => x.id === p.id) ?? p
  const project = { id: p.id, path: p.path }
  // Set once the run's sandbox is decided (below); the hooks are made first, and no step comes before.
  let sandboxed = false
  // The safety list's answer, asked once per step (today's checks and the one chain's shadow share it: gateChain.ts).
  // Asked again with a longer wait when a busy PC kept it from answering (codexGuardCore.ts codexSafetyListHook).
  const safetyList = onceSafetyList((tool, input, a) => (smoke && !ownerOn() && /^mcp__/.test(tool) ? Promise.resolve(null) : safetyListCheck(runId, tool, input, p.path, a?.retry ? OWNER_RETRY_ANSWER_MS : undefined)))
  // Which checks this run's steps go through, by mode (codexGuardCore.ts codexRunHooks).
  const workerHooks = codexRunHooks({
    mode,
    // generate_image's one picture: Codex's picture tool passes a text-only run's "refuse every step" (codexGuardCore.ts).
    ...(mode === 'text' && o.pictures ? { pictures: true } : {}),
    projectPath: p.path,
    sandboxed: () => sandboxed,
    investigation: o.investigation,
    // The pause's words: today's "end now with a report" for `codex exec`; Stage 6 T9 (tools.codexRuntime on), a helper on
    // the long-lived runtime gets a Claude helper's words and is counted paused at a safe step (codexHelperLive.ts).
    paused: () => codexPauseWords(p.id, runId),
    guards: [
      // You switched this job's model in Threads: its next safe step asks for the handover note (addinHooks.ts).
      (s) => codexWorkerDesk.switchStep?.(live(), runId, s) ?? {},
      (s) => gamePolicyHook(p.id, { ...s, agent_id: runId }),
      (s) => dataGuardHook(p.id, s, p.path),
      (s) => appKillHook(s),
      // Evani.Map's AI-reading sparks see what it reads (only while its tab's switch is on); never refuses a step.
      (s) => {
        noteMapRead(project, runId, s ?? {})
        return {}
      },
      // Sleep and poll loops (src/shared/workHabits.ts): refused, with Codex's right way (one foreground run).
      (s) => {
        const why = pollLoopDenial(String(s?.tool_name ?? ''), s?.tool_input, 'codex')
        return why ? deny(why) : {}
      },
      (s) => keyGuardHookAsync(p.id, s, p.path),
      // On the helper host through Restart & update: its git steps into Evani.App's own folder wait while the update
      // builds from it (pauseControl.ts buildHoldWords).
      (s) => {
        const why = toolGate.buildHoldFor(p.id, runId, s)
        return why ? deny(why) : {}
      },
      // A tab hidden in this project closes its tools, read live, as for Claude workers (tabAccessTool.ts tabGuard).
      (s) => tabToolDenial(hiddenTabsFor(live(), getState().settings), s, notInstalledTabs(getState().settings), labsOff(getState().settings)),
      // The shared file record (Stage 5b C2, files.reserve on): a patch to a file another task has reserved is refused
      // with who has it; its first edit of a free file it read reserves it. {} while the switch is off or shadow.
      (s) => fileDeskCodexCheck(live(), runId, s),
      // The computer queue (computerQueue.ts): a heavy command starts now or is told its place in line (kept for its retry).
      ...(mode === 'work' && !o.chat ? [(s: any) => computerQueueCodexStep(p.id, runId, s)] : [])
    ],
    safetyList,
    // Stage 5b C5: a run that works in its own copy (made by Evani.App, outside the project) may write there too.
    folders: () => {
      const l = live()
      const copy = o.workIn?.()
      return [l.path, ...(l.allowedPaths ?? []), ...(copy ? [copy] : [])]
    },
    after: [(s) => burnGate.hook(p.id, s), (s) => qqPreToolHook(project, s)],
    // The edit journal: how each file was before a patch, and after it. The shared file record (Stage 5b C0,
    // fileDesk.ts) takes the same steps: reads, patches and commands recorded, watch-only.
    journal: [(s) => journalHook(live(), s), (s) => fileDeskCodexHook(live(), runId, s)]
  })
  // Stage 6 T2: a worker's steps pass the one chain of checks (gateChain.ts) while it drives, the same checks a Claude
  // worker's steps pass; today's list above otherwise (and, in the shadow, the chain's decision beside it). Helpers that
  // only read or answer (runModel.ts) keep their own stricter list.
  const runHooks = mode === 'work'
    ? { ...workerHooks, pre: [codexWorkerPre(p, workerHooks.pre, {
      runId, safetyList, sandboxed: () => sandboxed,
      folders: () => { const l = live(); const copy = o.workIn?.(); return [l.path, ...(l.allowedPaths ?? []), ...(copy ? [copy] : [])] },
      paused: () => codexPauseWords(p.id, runId),
      card: () => codexStepCard(p.id, runId)
    })] }
    : workerHooks
  // The orchestrator's chat: Codex's own sub-agents are refused before its own checks too (codexGuardArgs turns them off).
  // CEO mode's money block (OWN-13, moneyGuard.ts) goes first in both: it only ever refuses.
  const money = (s: any) => moneyGuardHook(p.id, { ...s, agent_id: o.chat ? s?.agent_id : runId }, p.path)
  const hooks = o.chat ? { pre: [money, codexSubAgentHook({ orchestrator: true }), ...o.chat.pre], post: o.chat.post } : {
    ...runHooks,
    pre: [money, ...runHooks.pre, (s: any) => mode === 'work' && chainDrives() ? {} : workspaceStepStart(p, s)],
    post: [...runHooks.post, (s: any) => workspaceStepEnd(p, s)]
  }
  // After each step that passed every check (where a Claude helper's hook adds its context): Stage 6 T9 (tools.codexRuntime
  // on), what waits for a helper on the long-lived runtime is steered into its running turn (codexHelperLive.ts).
  const handle = srv.addRun({ runId, projectPath: p.path, ...hooks, mcpPermission: external?.ask, ...(!o.chat && mode === 'work' ? { revisionContext: () => { codexRuntimeStep(p.id, runId); return [takeSentWorkerUpdate(p.id, runId), promptStagesRuntime()?.guidanceStep(p.id, runId), fileNoticeCodex(p, runId)].filter(Boolean).join('\n\n') || null } } : {}), ...(o.chat ? { waitMs: 3_600_000, trackAll: true } : long ? { waitMs: DESK_WAIT_MS } : {}) })
  const end = () => handle.end()
  // Evani.App's own node runs the hook (Electron's needs ELECTRON_RUN_AS_NODE; commands lose it again).
  const runtime = process.env.npm_node_execpath
  const node = !app.isPackaged && process.versions.electron && runtime && path.isAbsolute(runtime) && /^node(?:\.exe)?$/i.test(path.basename(runtime)) && fs.existsSync(runtime) ? runtime : process.execPath
  const env = codexWorkerEnv(process.env, {
    ...add,
    ...builds,
    [CODEX_GUARD_URL_ENV]: srv.url,
    [CODEX_GUARD_TOKEN_ENV]: handle.token,
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
  })
  const why = await runCodexHookPreflight({ command: codexHookCommand({ node, script }), env, cwd: p.path })
  if (why) {
    await end()
    log(`pre-flight for ${runId} failed: ${why}`)
    return { error: `its safety checks didn’t work when tried (${why}).` }
  }
  // Include the build folder only in this run's permissions. Never change the live project.
  const current = live()
  const l = builds.CARGO_TARGET_DIR
    ? { allowedPaths: [...(current.allowedPaths ?? []), builds.CARGO_TARGET_DIR] }
    : current
  // A text-only helper runs no command: Codex's read-only sandbox, no MXC check needed.
  const sandbox = mode === 'text' ? { args: null, mode: 'Codex’s read-only sandbox, every step refused (text only)' } : smoke ? { args: null, mode: 'the post-update smoke: Codex’s read-only sandbox, Evani.App’s own tools only' } : await codexSandboxFor(p, runId, codex, env, mode === 'read' ? [] : (l.allowedPaths ?? []), mode === 'read', o.investigation)
  if (protectedWindows && !sandbox.args?.length) {
    await end()
    log(`protected sandbox for ${runId} refused: ${sandbox.mode}`)
    return { error: `OpenAI ${o.chat ? 'chat' : mode === 'read' ? 'reading helper' : 'worker'} is held because the protected Windows sandbox could not be verified. ${sandbox.mode} No work was started.` }
  }
  sandboxed = !!sandbox.args?.length
  if (sandboxed && mode === 'work') prepareCodexTemp(p.path)
  log(`${runId} runs with ${sandbox.mode}`)
  return {
    guard: {
      // Stage 6 T9 (`runtime`): a helper on `codex app-server` has its hooks trusted by the runtime's own review, as the
      // OpenAI chat's are (codexChatRuntimeCore.ts boot), with a worker's patch-only PostToolUse.
      args: codexGuardArgs({ node, script, mcpServers: external?.servers, projectPaths: [p.path, onDisk(p.path) ?? p.path], webSearch: mode === 'text' || o.investigation ? false : webSearchOn(getState().settings), ...(o.keys && mode === 'work' && !o.chat ? { keys: true } : {}), ...(o.chat ? { trusted: true, hookTimeoutSec: 3600 } : o.runtime ? { trusted: true, patchPost: true, ...(long ? { hookTimeoutSec: 3600 } : {}) } : long ? { hookTimeoutSec: 3600 } : {}) }),
      ...(o.chat || o.runtime ? { hookCommand: codexHookCommand({ node, script }) } : {}),
      env,
      sandbox: sandbox.args,
      mode: sandbox.mode,
      watch: createCodexGuardWatch(() => handle.stats().shellOrPatch),
      end
    }
  }
}
