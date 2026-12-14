// Switches for big changes (Stage 2 safety net, docs/spec/update.md UPDATE-058): each new path the
// rebuild adds sits behind a named switch, off by default, so a bad one can be turned off without a
// new update. The idea is Chrome's Finch and Datadog's local flag overrides (ideas only; our own
// code): risky paths ship off and are switched on by a small signed file; a local override and an
// "all off" safe mode sit above it.
//
// A switch is off (the old path only), shadow (the new path runs beside the old one and is only
// compared, nothing shown) or on (the new path drives). Stage 5's steps each have one
// (docs/refactor/stage5-job-core.md, 10.1).
//
// Who wins, highest first:
//   1. safe mode            every switch off (the emergency window's "Start with risky features
//                           off": EVANI_SAFE_MODE=1)
//   2. the owner's override <data>/safety/flags-local.json, written by the owner (Settings or
//                           rust-shell/safety/safety-net.mjs flags; never by a helper: the
//                           safety-net guard refuses helpers' writes there)
//   3. tripped off          a switch whose watch fired (tripSwitch: the step's own invariant broke,
//                           its store can't write, ...) or whose feature crashed the app in its first
//                           minutes (<data>/safety/flags-auto-off.json; the owner's override can turn
//                           it back on, and safety-net.mjs flags untrip clears the trip itself)
//   4. the signed file      <data>/safety/flags.json: { payload, keyId, signature }, an Ed25519
//                           signature over the payload with a key the app trusts; anything unsigned,
//                           damaged or signed by another key is ignored as a whole
//   5. the default          FLAGS below (every new path off; on a customer's copy the watch-only ones off
//                           too: defaultMode; the first small fixes, already live
//                           when the safety net landed, on: see FIRST_FIXES; a pure shadow that
//                           drives nothing, shadow: see SHADOW_BY_DEFAULT)
//
// Pure (no fs, no crypto): src/main/featureFlags.ts reads the files (live) and checks signatures.
// tests/safetyNet.test.mjs.

export type FlagMode = 'off' | 'shadow' | 'on'
export const MODES: readonly FlagMode[] = ['off', 'shadow', 'on']

export interface FlagDef {
  name: string
  what: string // plain words, for the owner
  default: FlagMode
  stage: string // which part of the refactor adds the path
}

// The first small fixes of the rebuild (docs/refactor/stage4-audit.md, N1 and N2) were made before the
// safety net was merged, behind switches of their own that were ON by default (the fix drives; off
// brings back the old path). They joined this list when it was merged (docs/refactor/DECISIONS.md,
// 2026-10-28); src/shared/earlySwitches.ts and earlySwitchOn() remain as a thin layer over it. These
// are the only switches that are on by default, and a crash in a run's first minutes doesn't switch
// them off (they are today's normal path, not a new one being tried): see switchMode().
export const FIRST_FIXES: readonly FlagDef[] = [
  { name: 'next.keepCounts', what: 'Next steps keeps every done, dismissed and sent step and counts each kind on its own (old ones go to an archive, never deleted)', default: 'on', stage: 'N1' },
  { name: 'tools.searchSkips', what: "Helpers' file searches skip git-ignored folders (test copies, build output, packages), as their text search already does", default: 'on', stage: 'N2' }
]

// Pure shadows: a new path that only runs beside the old one, is compared, and drives nothing the owner
// sees, so it runs as "shadow" by default to collect its proof (docs/refactor/stage5-job-core.md 10.1: each
// step ships first on shadow). Stage 5's S0 (the orchestrator's decision of 2026-10-28) and S3's binding,
// whose shadow only records each start's ids beside today's request and compares them (S3's worker,
// docs/refactor/DECISIONS.md), S1's waits, whose shadow only records each wait and compares what it would show with
// today's screens (S1's brief: "shipped in shadow first"), and Stage 5b's C0, the shared file record, which only
// records (the C0 brief, 2026-10-28: "default shadow/watch-only like jobs.shadow"); files.coordination, the stage's
// own switch, is shadow too, so "off" on it turns the whole stage off at once; S2's readers, whose shadow only
// sends the record's views along with each activity update and has every view compare them with what it shows today
// (S2's brief: "ship in shadow first … with the old path kept"); C1's change notes, whose shadow works each note
// and digest out and logs it (paths and counts only), never giving it to any agent and offering no new tool (the C1
// brief: "ship in shadow first ... with today's behaviour kept"); Stage 6's T2, the one chain of checks, whose shadow
// only works out the chain's decision beside today's checks and notes where they differ (T2's brief: "ship in shadow
// first"), with tools.sharedSet, Stage 6's own switch, shadow too, so "off" on it turns the whole stage off at once and
// a step runs at most as far as it allows; T3's card desk, whose shadow only works out what the one desk would do with
// each card (raise it where today hands the step back, answer it from the job's earlier answer, join it to the job's
// open card) and notes where that differs, changing no card (T3's brief: "ship in shadow first"); T4's owner's word, whose
// shadow only reads the owner's own messages for approvals and notes where one would have settled a card that was shown
// (names only), settling nothing (T4's brief: "ship in shadow first … with the old path kept"); and S4's resume engine, whose shadow only works out, at each pick-up point,
// what it would do beside what today's path did (S4's brief: "ship in shadow first behind a signed feature flag, with
// the old path kept"); and C2's reservations, whose shadow keeps each edit's reservation in the record as "on" would
// and logs a would-be refusal (a path and a reason), never refusing, telling or offering anything (the C2 brief: "ship in
// shadow first … with today's behaviour kept"); and S5's endings, whose shadow decides each helper's ending from its record and saves it beside today's label, sending
// nothing back and asking nobody (S5's brief: "ship in shadow first behind a signed feature flag, with the old path kept"); and C3's check of every in-place edit against the version its agent has,
// whose shadow decides each edit and logs a would-be refusal (a path, a reason and counts), never refusing it (the C3
// brief: "ship in shadow first behind a signed feature flag … with today's behaviour kept"); and T5's orchestrator abilities, whose shadow
// only works out the role policy by class (and the thread tools' answers read from the job record) beside today's name list and
// notes where they differ, refusing and allowing exactly as today (T5's brief: "ship in shadow first behind a signed feature
// flag, with the old path kept and switchable on and off"); and C4's acceptance desk, whose shadow compares each merge made by hand into
// the main branch with what the desk would have decided and logs the difference (names and counts), offering no tool and moving
// nothing (the C4 brief: "ship in shadow first behind a signed feature flag, with today's behaviour kept and switchable on and off"); and S6's living plans, whose shadow works out each job's
// timeline lines and checks them, and counts the re-plans today's path starts over, showing nothing, offering no new tool and changing no plan (S6's brief:
// "ship in shadow first behind a signed feature flag, with the old path kept"). And T6's capabilities, whose shadow only works out each
// session's sized tool set, the start check's choice of model and the picture descriptions beside today's fixed local cut and notes where
// they differ, giving no model a different tool, start or result (T6's brief: "ship in shadow first behind a signed feature flag, with the
// old path kept and switchable on and off"). And S7's phone, whose shadow sends the PC's own words and card decisions with the phone's
// data once a page says it reads them (timeline answers stay empty), and has the page compare them with what it draws itself and report
// the differences, the phone drawing exactly as today (S7's brief: "ship in shadow first behind a signed feature flag, with the old path
// kept and switchable on and off"). And C6's view for the owner, whose shadow works out what the Files tab and the job rows would show and
// logs it as counts when it changes, showing nothing (the C6 brief: "ship in shadow first behind a signed feature flag, with today's
// behaviour kept and switchable on and off"). And T7's start packet, whose shadow only renders each start's rules from the one rulebook beside
// today's prompt and notes, rule by rule, where they differ (rule ids and counts), giving no helper a different text, key or start
// (T7's brief: "ship in shadow first behind a signed feature flag, with the old path kept and switchable on and off").
// And S8's weekly report, whose shadow counts GOAL-011's seven measures once a week and writes
// them to logs/how-we-know/, showing nothing (S8's brief: "anything new ships in shadow behind a signed feature flag, with the old path kept
// and switchable on and off"). And T9's OpenAI helper runtime, whose shadow keeps every OpenAI helper on `codex exec` and
// only notes, at each pause, message and resume, what the long-lived runtime would have done instead (names and counts), giving no
// helper a different run, word or tool (T9's brief: "ship in shadow first behind a signed feature flag, with the old path kept and
// switchable on and off"). And T8's one start tool, whose shadow only works out, at each start, where the one tool would start
// the helper beside where today's two tools did (names only), offering no new tool and starting nothing differently (T8's brief: "ship
// in shadow first behind a signed feature flag, with the old paths kept and switchable on and off"). And T10's structured reports, whose shadow
// offers no new tool and only notes, for each report today's path reads or sends back to be restated, what the one form would have carried
// (parts counted, labels only). And T11's conformance gate, whose shadow runs the five-job smoke in the post-update check and
// saves its records, a failure only a note in the update's report (the check passes), and notes where the saved records would
// move a helper's start (names only), starting nothing differently. Unlike the first fixes, they are new
// paths: an early crash still switches one off.
// The shared tool checks, role policy, cards, launch and resumable Codex transport
// now drive ordinary sessions. The signed, owner, safe-mode and crash overrides
// below still take precedence. Optional tools keep their separate switches.
export const SHADOW_BY_DEFAULT: ReadonlySet<string> = new Set(['jobs.shadow', 'jobs.binding', 'jobs.waits', 'jobs.readers', 'jobs.resume', 'jobs.endings', 'jobs.plans', 'jobs.phone', 'jobs.weekly', 'files.coordination', 'files.shadow', 'files.notices', 'files.reserve', 'files.staleEdits', 'files.accept', 'files.copies', 'files.view', 'tools.capabilities', 'tools.startPacket', 'tools.reports', 'tools.conformanceGate', 'tools.formatBridge'])

// Every switch the app knows. A new big path adds its line here, off by default (a pure shadow: shadow).
export const FLAGS: readonly FlagDef[] = [
  ...FIRST_FIXES,
  { name: 'jobs.shadow', what: 'The new job record runs beside today’s and is compared (Stage 5, step 0)', default: 'shadow', stage: 'Stage 5' },
  { name: 'jobs.waits', what: 'Waiting is shown as waiting, never as blocked, and carries on by itself (Stage 5, step 1)', default: 'shadow', stage: 'Stage 5' },
  { name: 'jobs.readers', what: 'The Threads tab, the chips, the thread view, the phone and the tools read one job record (Stage 5, step 2)', default: 'shadow', stage: 'Stage 5' },
  { name: 'jobs.binding', what: 'Every helper start carries its job and request, set by Evani.App, so its report always lands on that job (Stage 5, step 3)', default: 'shadow', stage: 'Stage 5' },
  { name: 'jobs.resume', what: 'Paused or interrupted work picks up as the same job from its last checkpoint, never a fresh copy (Stage 5, step 4)', default: 'shadow', stage: 'Stage 5' },
  { name: 'jobs.endings', what: 'Evani.App decides how each job ended from its record: Done, Done with notes, Failed or Stopped, never left in needs help or working (Stage 5, step 5)', default: 'shadow', stage: 'Stage 5' },
  { name: 'jobs.plans', what: 'Each job shows its timeline on its row, and keeps a living plan: changed with a reason, never asking you unless it changes what you get (Stage 5, step 6)', default: 'shadow', stage: 'Stage 5' },
  { name: 'jobs.phone', what: 'The phone shows the PC’s own job status, waits, endings, timeline and card choices from the one job record, and every phone button goes to the PC (Stage 5, step 7)', default: 'shadow', stage: 'Stage 5' },
  { name: 'jobs.weekly', what: 'Once a week Evani.App counts the seven “how we’ll know” measures from the job records (finished jobs shown stuck, views that disagreed, timelines with gaps, cards that weren’t a real decision …) and shows you the report in Settings (Stage 5, step 8)', default: 'shadow', stage: 'Stage 5' },
  // Stage 5b (docs/refactor/stage5b-file-coordination.md 12.1): files.coordination is the stage's own switch (off
  // turns every step off at once; a step runs at most as far as it allows); each step has its own.
  { name: 'files.coordination', what: 'Shared file coordination: who is changing each file, and every change to it (Stage 5b)', default: 'shadow', stage: 'Stage 5b' },
  { name: 'files.shadow', what: 'The shared record of every file and its change register runs beside today’s work and only records (Stage 5b, step C0)', default: 'shadow', stage: 'Stage 5b' },
  { name: 'files.notices', what: 'Helpers get a short note of every change since the version they knew (Stage 5b, step C1)', default: 'shadow', stage: 'Stage 5b' },
  { name: 'files.reserve', what: 'A file is reserved before it is changed (Stage 5b, step C2)', default: 'shadow', stage: 'Stage 5b' },
  { name: 'files.staleEdits', what: 'An edit made from an out-of-date copy of a file is refused with every change since, and the helper reads it again (Stage 5b, step C3)', default: 'shadow', stage: 'Stage 5b' },
  { name: 'files.accept', what: 'Helpers’ changes join the main version only through a checked acceptance (Stage 5b, step C4)', default: 'shadow', stage: 'Stage 5b' },
  { name: 'files.copies', what: 'Each helper works in its own copy of the project, made and tidied by Evani.App (Stage 5b, step C5)', default: 'shadow', stage: 'Stage 5b' },
  { name: 'files.view', what: 'The Files tab marks who has each file reserved or is changing it, and its revision, and lists the helpers’ own copies; each job’s row names the files it holds (Stage 5b, step C6)', default: 'shadow', stage: 'Stage 5b' },
  // Stage 6 (docs/refactor/stage6-tools.md 8.1): tools.sharedSet is the stage's own switch (off turns every step off at
  // once; a step runs at most as far as it allows); each step has its own.
  { name: 'tools.sharedSet', what: 'One shared set of tools for every AI, Claude and OpenAI alike (Stage 6)', default: 'on', stage: 'Stage 6' },
  { name: 'tools.gateChain', what: 'Every step from every AI passes one chain of checks, in one order (Stage 6, step T2)', default: 'on', stage: 'Stage 6' },
  { name: 'tools.cardDesk', what: 'Every card from every AI goes through one card desk: the same card on every engine, it waits for you, one job asks once (Stage 6, step T3)', default: 'on', stage: 'Stage 6' },
  // On by default (the owner, 2026-10-30: "if I said to do something, then I'm telling you to do it. It doesn't need to ask
  // me again"): it drives even while the stage's switch is shadow (ownerGrantsCore.ts ownerWordModeOf); off still turns it off.
  { name: 'tools.ownerWord', what: 'Your typed word is the approval: a message naming an action settles exactly that card, on every AI; a later “wait” or “stop” takes it back (Stage 6, step T4)', default: 'on', stage: 'Stage 6' },
  { name: 'tools.orchestratorDirect', what: 'The orchestrator does small things itself on every AI: reads, quick checks, status, previews, its own notes, Restart & update, and clearing or carrying on a stuck job (Stage 6, step T5)', default: 'on', stage: 'Stage 6' },
  { name: 'tools.capabilities', what: 'Every AI gets the tools its model can really use: sized to small models, a helper starts on a model that can do its task, a step a model can’t do is handed to one that can, and pictures are described for a model that can’t see them (Stage 6, step T6)', default: 'shadow', stage: 'Stage 6' },
  { name: 'tools.startPacket', what: 'Every helper starts with one packet set by Evani.App on every AI: the same rules, your safety guide, its own criteria, the project’s keys, and on a carry-on the task’s original text word for word (Stage 6, step T7)', default: 'shadow', stage: 'Stage 6' },
  { name: 'tools.codexRuntime', what: 'OpenAI helpers run on the same long-lived Codex runtime as the OpenAI chat: messages reach them mid-run, they pause at a safe step with the same words as Claude helpers (an update, a usage wait, your pause) and pick up in the same conversation, and they can ask for Restart & update (Stage 6, step T9)', default: 'on', stage: 'Stage 6' },
  { name: 'tools.oneStart', what: 'One start tool for every AI: the orchestrator starts every helper with run_worker on every engine, Evani.App decides where it runs, and no start is refused for the account, the engine or a helper that has already stopped (Stage 6, step T8)', default: 'on', stage: 'Stage 6' },
  { name: 'tools.reports', what: 'Every helper ends with one report form on every AI: Evani.App saves it on its task the moment it arrives, decides the ending from its fields, and never sends a report back for its shape; a report written as plain text is still read (Stage 6, step T10)', default: 'shadow', stage: 'Stage 6' },
  { name: 'tools.conformanceGate', what: 'After every update Evani.App checks that each AI engine you use can still do a helper’s basic jobs (a plan, a card, asking the orchestrator, keys, a report) and keeps a record per model family; a failure on an engine you use is flagged in the update’s report (and, once it is checked in a hidden copy, keeps the update from counting as good), and a model whose own test failed isn’t given helpers until a newer test passes (Stage 6, step T11)', default: 'shadow', stage: 'Stage 6' },
  { name: 'tools.formatBridge', what: 'A model of your own whose server speaks only OpenAI’s chat format works like any other model of your own: a small bridge on this PC translates between it and the AI runtime (Stage 6, step T12)', default: 'shadow', stage: 'Stage 6' },
  { name: 'phone.selfUpdatingScreens', what: 'Phone screens that update themselves to match the PC (Stage 7)', default: 'off', stage: 'Stage 7' }
]

export const FLAG_NAMES = new Set(FLAGS.map((f) => f.name))

// Customers' copies (downloaded from evani.app, not self-built from the repo on the owner's PC) get exactly
// what the owner runs, minus what is still in its week of quiet checking: a switch that is watch-only
// (shadow) by default runs off there, not even watch-only (the owner, 2026-10-28: "the week-long checking,
// that's not what will be released"); on stays on, off stays off. The owner's self-built copy keeps the
// defaults above. A signed file or the owner's override still decides above the default.
export function defaultMode(def: FlagDef, downloaded = false): FlagMode {
  return downloaded && def.default === 'shadow' ? 'off' : def.default
}

// How long after a switched-on feature first runs a crash counts against it.
export const FIRST_MINUTES_MS = 3 * 60_000

export type FlagSource = 'safe mode' | 'owner' | 'tripped off' | 'signed file' | 'default'

export interface FlagState {
  name: string
  mode: FlagMode
  on: boolean // mode === 'on'
  source: FlagSource
  why?: string
}

export interface FlagInputs {
  safeMode: boolean
  owner: Record<string, FlagMode> // the owner's override
  autoOff: Record<string, { at: string; why: string }>
  signed: Record<string, FlagMode> | null // the signed file's switches, once its signature checked out
  downloaded?: boolean // a customer's copy (not self-built): see defaultMode
}

// true/false (older files, the owner's shorthand) or a mode; anything else is no value.
export function modeOf(v: unknown): FlagMode | null {
  if (v === true) return 'on'
  if (v === false) return 'off'
  return typeof v === 'string' && (MODES as readonly string[]).includes(v) ? (v as FlagMode) : null
}

const state = (name: string, mode: FlagMode, source: FlagSource, why?: string): FlagState => ({ name, mode, on: mode === 'on', source, ...(why ? { why } : {}) })

export function resolveFlag(def: FlagDef, i: FlagInputs): FlagState {
  if (i.safeMode) return state(def.name, 'off', 'safe mode')
  if (i.owner[def.name]) return state(def.name, i.owner[def.name], 'owner')
  if (i.autoOff[def.name]) return state(def.name, 'off', 'tripped off', i.autoOff[def.name].why)
  if (i.signed?.[def.name]) return state(def.name, i.signed[def.name], 'signed file')
  return state(def.name, defaultMode(def, i.downloaded), 'default')
}

export function resolveAll(i: FlagInputs, defs: readonly FlagDef[] = FLAGS): FlagState[] {
  return defs.map((d) => resolveFlag(d, i))
}

// The bytes a signature covers: the payload as JSON with its keys sorted, so the same switches
// always sign the same way.
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}

export interface SignedFlagsFile {
  payload: { issued: string; flags: Record<string, FlagMode | boolean>; note?: string }
  keyId: string
  signature: string // base64
}

function cleanModes(raw: unknown): Record<string, FlagMode> {
  const out: Record<string, FlagMode> = {}
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const m = modeOf(v)
    if (FLAG_NAMES.has(k) && m) out[k] = m
  }
  return out
}

// The signed file's switches if it is whole and its signature checks out with a trusted key; else
// null and why (it is then ignored as a whole). `verify(keyId, bytes, signature)`.
export function readSigned(raw: unknown, verify: (keyId: string, bytes: string, signature: string) => boolean): { flags: Record<string, FlagMode> | null; why: string } {
  const f = raw as Partial<SignedFlagsFile> | null
  if (!f || typeof f !== 'object') return { flags: null, why: 'no signed switches file' }
  if (!f.payload || typeof f.payload !== 'object' || typeof f.keyId !== 'string' || typeof f.signature !== 'string') return { flags: null, why: 'the switches file is not a signed switches file' }
  if (!verify(f.keyId, canonicalJson(f.payload), f.signature)) return { flags: null, why: 'the switches file’s signature does not check out, so it was ignored' }
  return { flags: cleanModes(f.payload.flags), why: `signed ${f.payload.issued ?? ''}`.trim() }
}

// The owner's override and the tripped-off list, whatever was read (unknown names and values dropped).
export function cleanOwner(raw: unknown): Record<string, FlagMode> {
  return cleanModes((raw as { flags?: unknown } | null)?.flags)
}

export function cleanAutoOff(raw: unknown): Record<string, { at: string; why: string; checked?: string }> {
  const out: Record<string, { at: string; why: string; checked?: string }> = {}
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw as Record<string, { at?: unknown; why?: unknown; checked?: unknown }>)) if (FLAG_NAMES.has(k) && v && typeof v === 'object') out[k] = { at: String(v.at ?? ''), why: String(v.why ?? 'it crashed Evani.App in its first minutes'), ...(typeof v.checked === 'string' ? { checked: v.checked } : {}) }
  return out
}

// ---- The crash check (docs/refactor/DECISIONS.md, 2026-10-31, P1) ----
//
// "First running" is the feature's first-ever run in that mode, kept across runs in
// <data>/safety/flags-first-run.json ({ first: { name: { mode: iso } } }), not this run's first read. Before P1 it was
// this run's, so an unclean exit within 3 minutes of ANY start tripped every shadow switch read in those minutes, even
// ones that had run for days (twelve on 2026-10-30 17:12 UTC). A stop that began as a deliberate quit (Quit, Restart &
// update, Windows shutting down: before-quit ran) and ended within QUIT_GRACE_MS is never a crash, even when the shell
// had to end the process.

export type FirstRuns = Record<string, Partial<Record<FlagMode, string>>>

export function cleanFirstRuns(raw: unknown): FirstRuns {
  const out: FirstRuns = {}
  const first = (raw as { first?: unknown } | null)?.first
  if (first && typeof first === 'object') for (const [name, modes] of Object.entries(first as Record<string, unknown>)) {
    if (!FLAG_NAMES.has(name) || !modes || typeof modes !== 'object') continue
    for (const [m, at] of Object.entries(modes as Record<string, unknown>)) if ((m === 'on' || m === 'shadow') && typeof at === 'string' && Number.isFinite(Date.parse(at))) (out[name] ??= {})[m] = at
  }
  return out
}

// When `name` first ran in `mode` (any mode on or shadow when not known: the earliest), or undefined.
export function firstRunOf(first: FirstRuns, name: string, mode?: FlagMode): string | undefined {
  const m = first[name]
  if (!m) return undefined
  if (mode) return m[mode]
  return [m.shadow, m.on].filter((x): x is string => !!x).sort((a, b) => Date.parse(a) - Date.parse(b))[0]
}

// ---- logs/switches.log, as written by src/main/featureFlags.ts (a start line: "<iso> name=mode (source…); …") ----

export interface LogStart { at: string; safeMode: boolean; modes: Record<string, FlagMode> }
export interface LogTrip { at: string; name: string; why: string }
export function readSwitchesLog(text: string): { starts: LogStart[]; trips: LogTrip[] } {
  const starts: LogStart[] = []
  const trips: LogTrip[] = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = /^(\S+)\s+(.*)$/.exec(raw.trim())
    if (!m || !Number.isFinite(Date.parse(m[1]))) continue
    let rest = m[2]
    const trip = /^\[tripped\]\s+(\S+)\s+switched itself off:\s*(.*)$/.exec(rest)
    if (trip) {
      trips.push({ at: m[1], name: trip[1], why: trip[2] })
      continue
    }
    if (/^\[(?!safe mode\])/.test(rest)) continue // another note ([untripped], ...)
    const safeMode = rest.startsWith('[safe mode] ')
    if (safeMode) rest = rest.slice('[safe mode] '.length)
    const modes: Record<string, FlagMode> = {}
    for (const part of rest.split('; ')) {
      const f = /^([a-z]+\.[A-Za-z]+)=(off|shadow|on) \(/.exec(part.trim())
      if (f) modes[f[1]] = f[2] as FlagMode
    }
    if (Object.keys(modes).length) starts.push({ at: m[1], safeMode, modes })
  }
  starts.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return { starts, trips }
}

// The first-run record for a data folder that has none yet (the first start with P1): each switch's first start
// line in on or shadow (outside safe mode). A start line is when it was set to run, which can be a little before it
// was first read: lenient by at most those seconds, once.
export function firstRunsFromLog(text: string): FirstRuns {
  const out: FirstRuns = {}
  for (const s of readSwitchesLog(text).starts) {
    if (s.safeMode) continue
    for (const [name, mode] of Object.entries(s.modes)) if (FLAG_NAMES.has(name) && (mode === 'on' || mode === 'shadow')) (out[name] ??= {})[mode] ??= s.at
  }
  return out
}

// The last run's record of switched-on features: which to switch off now, because the app ended without closing
// cleanly within FIRST_MINUTES_MS of the feature's first-ever run in that mode. `alive(pid)`: is that run still going
// (then nothing is decided). `at` is this run's first read; `firstAt` the first-ever run in `mode` (P1; a record
// written before P1 has neither, and `first` fills it in). `stoppingAt`: a deliberate quit began then (before-quit).
export interface RunningRecord {
  pid: number
  aliveAt: string
  stoppingAt?: string
  features: { name: string; at: string; mode?: FlagMode; firstAt?: string }[]
}

// How long after a deliberate quit began an unclean end still counts as that quit (the shell waits a few seconds for
// the app side to close, then ends it; a quit that was called off leaves the heartbeat moving well past this).
export const QUIT_GRACE_MS = 2 * 60_000

export const crashWhy = (mode?: FlagMode): string => `Evani.App stopped unexpectedly within ${Math.round(FIRST_MINUTES_MS / 60_000)} minutes of this feature's first-ever run${mode ? ` in ${mode}` : ''}`
// The words a trip had before P1, when "first running" was each start's first read.
export const OLD_CRASH_WHY = `Evani.App stopped unexpectedly within ${Math.round(FIRST_MINUTES_MS / 60_000)} minutes of this feature first running`

const earliest = (...t: (string | undefined)[]): number => Math.min(...t.map((x) => (x ? Date.parse(x) : NaN)).filter(Number.isFinite))

export function crashedFeatures(rec: RunningRecord | null, alive: (pid: number) => boolean, first: FirstRuns = {}): { name: string; why: string }[] {
  if (!rec || !Array.isArray(rec.features) || !rec.features.length) return []
  if (rec.pid && alive(rec.pid)) return []
  const lastSeen = Date.parse(rec.aliveAt)
  if (!Number.isFinite(lastSeen)) return []
  // A deliberate quit, not a crash: the app was closing (Quit, Restart & update) and ended soon after.
  const stopping = rec.stoppingAt ? Date.parse(rec.stoppingAt) : NaN
  if (Number.isFinite(stopping) && lastSeen - stopping <= QUIT_GRACE_MS) return []
  return rec.features
    .filter((f) => FLAG_NAMES.has(f.name))
    .filter((f) => {
      const since = earliest(f.firstAt, firstRunOf(first, f.name, f.mode), f.at)
      return Number.isFinite(since) && lastSeen - since < FIRST_MINUTES_MS
    })
    .map((f) => ({ name: f.name, why: crashWhy(f.mode) }))
}

// ---- Turning a switch back on (untrip) ----

export type AutoOff = Record<string, { at: string; why: string; checked?: string }>

// The trips made under the old rule that it got wrong: a crash trip (the old words) whose switch had first run in that
// mode at least FIRST_MINUTES_MS before the start of the run that ended (the start line just before the trip), so the
// rule as it is now would not have tripped it. From logs/switches.log alone. `keep`: old crash trips the log shows were
// real (or can't tell), to mark checked so they are looked at once.
export function falseTrips(autoOff: AutoOff, logText: string): { untrip: { name: string; why: string }[]; keep: string[] } {
  const { starts, trips } = readSwitchesLog(logText)
  const untrip: { name: string; why: string }[] = []
  const keep: string[] = []
  for (const [name, e] of Object.entries(autoOff)) {
    if (e.checked || e.why !== OLD_CRASH_WHY) continue
    const at = Date.parse(e.at)
    const mine = trips.filter((t) => t.name === name && Number.isFinite(at)).sort((a, b) => Math.abs(Date.parse(a.at) - at) - Math.abs(Date.parse(b.at) - at))[0]
    const tripAt = mine ? Date.parse(mine.at) : at
    const crashedRun = [...starts].reverse().find((s) => Date.parse(s.at) < tripAt)
    const mode = crashedRun?.modes[name]
    const firstEver = mode === 'on' || mode === 'shadow' ? starts.find((s) => !s.safeMode && s.modes[name] === mode)?.at : undefined
    if (crashedRun && firstEver && Date.parse(crashedRun.at) - Date.parse(firstEver) >= FIRST_MINUTES_MS) {
      untrip.push({ name, why: `a false trip: it had first run in ${mode} on ${firstEver}, well before the run that ended uncleanly (started ${crashedRun.at}); the old rule counted from each start (P1)` })
    } else keep.push(name)
  }
  return { untrip, keep }
}
