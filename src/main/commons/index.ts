// Evani.commons: the bridge (the clean rebuild's step A-12; the plan's DESIGN 5.6). The one door between the tab,
// the helpers and the flow's modules (ledger, gate, artefacts, starter, runner, hand-in, sync, repair).
//
//   state(project)                     what the tab draws: the gate, the columns, the blocks, the log, the versions
//   cmd(project, cmd, by)              the owner's clicks (and an agent's `cmd` action): column.add, column.remove,
//                                      column.rekey, go, stop, hold, lift, retry
//   roundBuilt(project, caller, args)  the author's done-proof: { step_id, commit, picture_sha256, stats }
//   roundReviewed(project, caller, …)  the reviewer's done-proof: { step_id, cats, wrong, fixes }
//   hostEvent(project, event)          the helper host says a helper's turn ended
//
// Before the rebuild the tab's page held the flow (the fault list's RC-1 to RC-3): a helper's result was whatever its
// last message said (F-05: one packer's report failed three columns' sends), a review's receipt was lost when the page
// was loaded again (F-09), and nobody could say which version of the flow was running (F-57). So here:
//
// - A result is taken only as one of the two proof calls, with the step id its brief gave it, from the helper that
//   holds that column's seat (Evani.App's own record of the caller: never an argument). Anything else is refused and
//   nothing is written. A helper's last words are never read.
// - What a proof says is checked against what is on the disk: the commit is in the repository and built on the
//   round's base, the picture and the stats file are the files with the hashes it names, and the engine's dry-run
//   pack passes. The model is read from the helper's own session (`attest`), never from the call.
// - Everything is in the ledger before anything is answered, so it is still there after a restart.
// - `commons.flow` is "old" unless the owner switched it: then `state` answers only { flow: "old", versions }, every
//   other call is refused (`flow-off`), and nothing is opened: no ledger folder, no timer, no engine command.
// - A new ledger starts with Hold all on: nothing starts before the owner lifts it (the gate's own rule says who may).
//
// No Electron here: src/main/commonsFlow.ts hands in the real folder, helper host, website and engine.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ADOPT_FAILED, ALREADY_LIVE, AUTHOR_CLEARS, columnAdd, columnRekey, columnRemove, draftAgain, draftConfirm, draftGo, draftMissing, draftNew, draftRefusedWords, draftSet, effectOf, ownerNoteText, settingsModelWords, DRAFT_ID_RE, DRAFTS_MAX, IMPORT_CONFLICT, MERGE_CONFLICT, RESHOOT_FAILED, SUBMIT_NEXT as SUBMIT_NEXT_WORDS, TAKE_LIVE_BLOCKS } from '../../shared/commonsMachine.ts'
import { adoptPlan, adoptWords, commitOf, isRoundSubject, oldRoundsOf, pickRoundCommit, rankOf } from './adopt.ts'
import type { AdoptAuthor, AdoptFacts, AdoptPath } from './adopt.ts'
import { ownPartOf } from '../ownerSaidCore.ts'
import type { OwnerIntent, OwnerWordsCheck } from '../ownerSaidCore.ts'
import { isOwnBlock } from '../../shared/commonsMine.ts'
import { BLOCK_RE, COLUMN_ID_RE, EFFORTS, SCORE_CATS, SEAT_ROLES, TIERS, WORK_STEPS, isCodeBlock, isRunId, mechanicIdOf, newRunId, ownerRejection, readStepId, roundProblem } from '../../shared/commonsRecords.ts'
import type { BlockRecord, BlockVersionRef, ColumnRecord, ColumnSettings, EventRecord, GateRecord, RoundRecord, ScoreCat, ScoreRecord, SeatRole, Tier, WhoRecord } from '../../shared/commonsRecords.ts'
import { HOLD_UNTIL, MAX_FIXES, NO_BRIEF, undecidedOf, handInProblem, openAskOf, stayOf, HANDIN_NOT_EXPECTED, HANDIN_NOT_EXPECTED_WORDS, SETTINGS_BUSY_WORDS, settingsChangeParts, settingsChangeWords } from '../../shared/commonsMachine.ts'
import type { DraftRecord } from '../../shared/commonsMachine.ts'
import { draftsFileOf, openDrafts } from './drafts.ts'
import { openAutoSubmits } from './autoSubmit.ts'
import type { AutoSubmits } from './autoSubmit.ts'
import type { Drafts } from './drafts.ts'
import { codeReviewOf, marksWords, MAX_RUN_BYTES, promptText, readMechanics, RUN_FILE, runOf, specText } from './mechanics.ts'
import type { Mechanic, MechanicCheck } from './mechanics.ts'
import { QUALITY_WEIGHTS, handInOk, qualityTotal, rebaseOk, scoreTotal, trustedWhy, verdict as judge } from '../../../platform/protocol/commonsQuality.ts'
import { applyPatch, isOwnPath, packageCode, rebaseMerge } from '../../../platform/protocol/commonsRebase.ts'
import type { PackageCode } from '../../../platform/protocol/commonsRebase.ts'
import { contentHashOf, packageCodeProblems } from '../../../platform/protocol/commons.ts'
import { cargoMergeProblem } from '../commonsPatchGate.ts'
import type { QualityBase, QualityLock, TrustedList } from '../../../platform/protocol/commonsQuality.ts'
import { budgetKindOf, COMMONS_RENDER_TIER, triangleBudget } from '../../../platform/protocol/commonsBudget.ts'
import { verifyC2paPng } from '../../../platform/protocol/c2pa.ts'
import { stylePictureOf } from '../../../platform/protocol/commonsStyles.ts'
import type { BudgetKind } from '../../../platform/protocol/commonsBudget.ts'
import { writeFileAtomic } from '../atomicWriteCore.ts'
import { starsText100 } from '../../../platform/protocol/commonsScore100.ts'
import { ArtefactRefusal, openArtefacts, sha256Of, ROUNDS_FOLDER } from './artefacts.ts'
import type { ArtefactStore, BundlePlan } from './artefacts.ts'
import { briefOf, workFolderOf, NO_BRIEF_HEAD, NOTES_FILE, WORK_FILES } from './briefs.ts'
import type { BriefNotes } from './briefs.ts'
import { MAX_REFERENCES_BYTES, joinReferences, pointsOf, readReferences, researchNeededWords, researchNeedOf, researchProblem, researchSummary, roundOpenedAt, thirdPartyFileProblem, linkKey, RESEARCH_OFF_WORDS } from '../../shared/commonsResearch.ts'
import type { Reference, ResearchNeed, WebSeen } from '../../shared/commonsResearch.ts'
import { CLOSEUP_FILE, CLOSEUP_MAX_BYTES, closeupEngineFile, closeupKept, readCloseup, readCloseupKept } from '../../shared/commonsCloseup.ts'
import type { CloseupKept } from '../../shared/commonsCloseup.ts'
import type { BriefInput } from './briefs.ts'
import { seatKindOf, seatModelName, seatRouteOf, trustedSeat, workshopModelsOf, CLAUDE_FAMILIES, OPENAI_PREFIX, PROVIDER_PREFIX } from './workshopModels.ts'
import type { DraftModel, SeatRoute, WorkshopSources } from './workshopModels.ts'
import { cutOffWords, savePoint, type Engine } from './engine.ts'
import type { ManagedHome } from './managedHome.ts'
import { holdWords, openGate } from './gate.ts'
import type { Gate, OwnerWords } from './gate.ts'
import type { GitRun } from './adapters.ts'
import { onSiteAlready, openHandin, packageFiles, planPrompt, repackWhy } from './handin.ts'
import { isScenePackage, type SceneFly } from './fly.ts'
import { madeHereRoundOf, sendFlyPage, type FlyPageAnswer } from './flyPage.ts'
import { FLY_ALL_WAITING, flyAllPick, flySentFileOf, hasPublicFly, readFlySent, recordFlySent, startFlyAll, type FlyAllRun, type FlyAllView } from './flyAll.ts'
// A round packed or sent already: a copy of it made for one step is a step's bundle, never its bundle.json (artefacts.ts,
// 3 Dec 2026, Evani.Dev column 172).
const handedIn = (r: { pack: unknown; send: unknown }): boolean => r.pack !== null || r.send !== null
import { checkLockOf, isBuildLine, isCheckLine, isScoringLine, namedRunOf, scoredAgainstFrom, scoredAgainstProblem } from './scoredAgainst.ts'
import type { Lock, ScoredAgainst } from './scoredAgainst.ts'
import { openHandinStore } from './handinStore.ts'
import type { HandinAnswer, HandinEntry, HandinStore } from './handinStore.ts'
import type { Handin, ReferenceMade } from './handin.ts'
import { LedgerRefusal, openLedger, readLog, TAIL_KEPT } from './ledger.ts'
import { putBack, recoverStartAgain, runStartAgainOrders, startAgain, type RefStorePart, type StartAgainDeps } from './startAgain.ts'
import { attentionView, type AttentionArgs, type AttentionColumn } from '../../shared/commonsAttention.ts'
import { resultBadgeOf, type ResultBadge } from '../../shared/commonsResult.ts'
import type { Ledger } from './ledger.ts'
import { realPidStarted } from './pidStart.ts'
import { openRepair } from './repair.ts'
import { openRootRepair, type RootRepair } from './rootRepair.ts'
import { repairViewOf } from '../../shared/commonsRootRepair.ts'
import type { Repair, RepairNotice, RepairTimer } from './repair.ts'
import { openRunner } from './runner.ts'
import type { EnsureEffect, HandinEffect, Runner, StepOutcome } from './runner.ts'
import { siteWait } from './site.ts'
import { checksOf, historyOf, pictureOf, targetOf } from './history.ts'
import { openStylePreviews, ownLocksOf, styleOfBlock as styleOfBlockKey } from './stylePreview.ts'
import { noteSlowTask, SLOW_TASK_MS } from '../lagWatchCore.ts'
import { openRenewals, ownLockNow } from './renewReference.ts'
import type { PictureAnswer as MadePicture } from './makeReference.ts'
import type { RenewView } from '../../shared/commonsStylePreview.ts'
import type { ColumnTarget, PictureAnswer, RoundView } from './history.ts'
import { handinOf } from '../../shared/commonsHandin.ts'
import type { HandinView } from '../../shared/commonsHandin.ts'
import { restoreOwnLock } from './makeReference.ts'
import type { CredentialsCheck, LockRestore } from './makeReference.ts'
import { picturesOf } from './pictures.ts'
import type { BlockPictures } from './pictures.ts'
import type { CommonsSite } from './site.ts'
import { creditWait, isCreditRefusal, openStarter, usageWords, USAGE_WAIT_MS } from './starter.ts'
import type { BriefMade, BriefSpec, Ensured, Starter, StarterHost, StarterOptions, TurnEndIn } from './starter.ts'
import type { SeatMove } from '../../shared/commonsSeatMove.ts'
import { openSync } from './sync.ts'
import type { OwnLock, OwnMaking, PutBack, Sync } from './sync.ts'
import { canonicalOf, partsOf, readCatalogue, treeOf } from './tree.ts'
import { ASKED_KINDS, ASKED_PER_ROUND, openAsked, type AskedKind, type AskedStore } from './asked.ts'
import { canonicalBlock, formsOf, readBlockForms, sameBlock } from './blockId.ts'
import type { BlockForms } from './blockId.ts'
import { openTreeRun, treeFileOf } from './treeRun.ts'
import type { TreeRecord, TreeRun } from './treeRun.ts'
import { EFFORT_ORDER } from '../../shared/modelCatalog.ts'
import { ownerLine, ownerWords, plainWaitWords } from '../../shared/commonsOwnerWords.ts'
import { BUILT_IN_DEFAULT, columnDefaultFileOf, readColumnDefault, wantsDefault, writeColumnDefault } from './columnDefault.ts'
import { openPresses, pressesFileOf, pressOf, type PendingPress, type PressTarget } from './presses.ts'

export type FlowSetting = 'old' | 'new'
// How often one round may go back to its author to merge the main branch in after Evani.App's own import moved it.
export const MAX_REMERGES = 3
// A hand-in answers in time (25 Nov 2026, columns 90 and 108): a custom tab's action is stopped after 30 seconds
// (customTabActions.ts ACTION_TIMEOUT_MS), and a hand-in's dry-run pack waits its turn in the engine's queue and the
// computer queue for minutes. So the call is answered after at most this long (the tab's own start-up is the rest of
// the 30 s) and the hand-in carries on in the background. A background hand-in the engine answered "busy" (or that met a
// passing error) is tried again after HANDIN_AGAIN_MS, up to HANDIN_TRIES times.
export const HANDIN_ANSWER_MS = 15_000
export const HANDIN_AGAIN_MS = 60_000
export const HANDIN_TRIES = 10
// A hand-in that reached the flow late (its tab’s hidden copy slow to start) is answered this long after the agent’s call
// began at the latest (the custom tab stops a run after 30 s, and the answer still has to travel back), but never sooner
// than HANDIN_ANSWER_MIN_MS after it reached the flow.
export const HANDIN_ANSWER_BY_MS = 22_000
export const HANDIN_ANSWER_MIN_MS = 2_000
const HANDIN_AGAIN_CODES = new Set(['busy', 'error', 'ledger'])
// How the author of a hand-in checked in the background hears its result (4 Dec 2026, Evani.Dev column 157: authors were
// told to end their turn and then never heard why their build was refused).
export const HANDIN_RESULT_WORDS = 'You hear the result as your next task: if the checks pass, the column moves on to its review; if they refuse it, Evani.App wakes you with the refusal’s own words to put right (or, when it cannot be put right, the column waits for the owner with them)'
// A saved hand-in always gets its check, and every check ends (3 Dec 2026, Evani.Dev: 17 hand-ins answered "recorded" from
// 17:38 UTC sat with nothing written for hours, through a restart: their dry-run packs queued in the engine's lane behind
// hours of status reads, one project's checks one at a time, with no time limit anywhere). A try of a background check
// that has not ended after HANDIN_CHECK_MS is a "busy" try (tried again, as one the engine answered busy; the try still
// running writes its own proof if it passes). And one project's hand-ins wait their turn behind the one before for at
// most SERIAL_WAIT_MS: one that never ends no longer holds every later one.
export const HANDIN_CHECK_MS = 2 * 60 * 60_000
export const SERIAL_WAIT_MS = 30 * 60_000
// A review's hand-in run as its line keeps it (commonsAttestCore.ts reviewerOfRecordCore takes the same).
const HANDIN_RUN_RE = /^[A-Za-z0-9._:-]{1,120}$/
// How long after its call a review can be written down at most: answered in time, or tried again in the background
// (HANDIN_TRIES times, HANDIN_AGAIN_MS apart), with a minute to spare. A review saved before its run was kept on its line
// is read again only from a call written within this time before it (reattestOf).
export const REVIEW_HANDIN_WINDOW_MS = HANDIN_ANSWER_MS + HANDIN_TRIES * HANDIN_AGAIN_MS + 60_000
// A background hand-in refused with one of these is no column's business any more (the column moved on, the call was
// not the seat's): nothing is posted for it.
const HANDIN_NOBODYS = new Set(['not-this-step', 'ignored', 'not-your-step', 'flow-off', 'bad-arguments', HANDIN_NOT_EXPECTED])
// The least gap between two looks of the idle rule at one column's seats on the host.
const SETTLE_GAP_MS = 5 * 60_000
// The least gap between two reconcile passes a tab's board reads start for one project (index.ts reconcileOnRead): the tab
// reads after every change, so only the first read of a while (its start) runs one.
export const RECONCILE_READ_GAP_MS = 60_000
// The draft column's four (tab 1.5.153): the owner's Add column makes an empty draft, his picks set it, Confirm adds its
// column (column.add, once) and Close drops it. Only the owner's own clicks.
// Tab 1.5.159 (Run again): draft.add with `column` sets up a draft that runs that column again, filled from its last
// settings (with `replace: true`, in place of that column's unsent one); its Go, draft.go, is the column's own Go (goOne)
// with the draft's picks. Nothing starts before it.
export const DRAFT_COMMANDS = ['draft.add', 'draft.set', 'draft.confirm', 'draft.discard', 'draft.go'] as const
// Tab 1.5.172 (Dismiss): rejection.dismiss {column} clears a rejected column from the Workshop's Blocked section. Only the
// owner's own click; nothing is deleted, sent or started (dismissCmd).
// Tab 1.5.180 (the row's model and effort): column.settings {column, model?, reviewer_model?, effort?} changes the models
// and effort a column that is not at work runs on at its next Go. Only the owner's own click; nothing starts (settingsCmd).
// A column's re-base, as the tab shows it (29 Nov 2026): whether the owner can start one now and why, and once it is packed,
// whether his Send can hand it in.
export interface RebaseView {
  can: boolean
  words: string
  send: { can: boolean; words: string } | null
}
// Tab 1.5.210: a column's "Send its fly-around page" (fly.page): shown only for a scene whose live version the owner's own Evani.App made and whose
// package is here; only the owner's own click sends it (flyPage.ts).
export interface FlyPageView {
  can: boolean
  words: string
}
// Tab 1.5.215: the Workshop's "Send all fly-around pages" (fly.page.all, flyAll.ts): `offer` how many items its click would send
// (the items whose column would offer "Send its fly-around page", less those whose page was sent already); `run` the batch at
// work or last finished on this PC (its progress and its summary). Only the owner's own click starts or stops it.
export interface FlyAllState {
  // `blocks`: the items its click would send now, by name ("<asset>@<style>"), so the tab and a reader can list them.
  offer: { count: number; skipped: number; words: string; blocks: string[] }
  run: (FlyAllView & { project: string }) | null
}
// Tab 1.5.190: column.defaults {model, reviewer_model, effort} keeps the owner's default for new columns (columnDefaultsCmd).
export const FLOW_COMMANDS = ['column.add', 'column.remove', 'column.rekey', 'go', 'go.all', 'submit', 'stop', 'hold', 'lift', 'retry', 'tree', 'rejection.dismiss', 'column.settings', 'column.defaults', 'rebase', 'rebase.send', 'block.needed', 'fly.page', 'fly.page.all', 'fly.page.all.stop', 'reference.renew', 'block.retire', 'block.restore', ...DRAFT_COMMANDS] as const
export type FlowCommand = (typeof FLOW_COMMANDS)[number]
// How long the owner's Reject on Evani.app shows in the Workshop (2 Dec 2026, the owner: "Anything that was rejected by
// myself from the website, that actually just needs to go into the log, and maybe they need to be still put as rejected
// rather than blocked, and they should clear after like 24 hours. We don't want to keep a list of rejected stuff."): a
// day as one "Rejected" line in the Done log (never in Blocked, never a "needs you"), then the column rests as finished,
// not sent. Nothing is deleted and nothing about the round changes: it is still never sent again as it is.
export const REJECTED_SHOWN_MS = 24 * 60 * 60_000

// Why a call changed nothing: a short code and one plain line.
export const FLOW_CODES = [
  'flow-off', 'bad-arguments', 'ledger', 'no-project', 'not-an-engine-checkout', 'no-column', 'not-the-owner', 'refused', 'ignored', 'not-your-step',
  'not-this-step', 'no-check', 'bad-commit', 'not-on-base', 'no-change', 'file-missing', 'picture-hash-mismatch', 'stats-mismatch', 'blocks-mismatch',
  // A composite's build linked a block's round the owner turned down, and Evani.App has put the block's right version back
  // into the main copy: the author builds again from it (the step is tried again, never blocked on it).
  'blocks-put-back',
  // A block it is built from moved on since the run's check, to a version live on Evani.app and folded into the main copy,
  // and the build still links another (or is not built on that fold): the author builds again from the main copy (a failed
  // try, never blocked, like blocks-put-back; 8 Dec 2026, column 150).
  'blocks-moved',
  'blocks-left-out', 'preflight', 'busy', 'same-helper', 'error', 'already-sent', 'no-trusted-reviewer', 'cannot-reshoot', 'wrong-tier', 'no-tree', 'no-block', 'no-trusted-worker',
  // A code item (tab 1.5.138): its block is not a mechanic of the catalogue; its run report is not the one named, or not mech-run.mjs's.
  'no-mechanic', 'run-mismatch',
  // A re-base (the owner's "Re-pack on the current engine", 29 Nov 2026; Bible REPO-09): no live version and package to
  // re-pack; one sent already for this live version; the block's own files are not the live version's; not packed yet.
  'rebase-no-live', 'rebase-sent', 'rebase-own-files', 'rebase-not-same', 'not-packed',
  // column.rekey: the column is under its block's canonical id already.
  'already-canonical',
  // A draft column (tab 1.5.153): its block has a column already; a pick is missing; there is no such draft.
  'duplicate', 'not-ready', 'no-draft',
  // Run again (tab 1.5.159): the column already has an unsent Run again draft (the tab asks before replacing it).
  'draft-exists',
  // Research for reference only (see TOOL-41): the round's commit is not all its maker's own (commonsResearch.ts
  // thirdPartyFileProblem); the author's references.json can't be read.
  'not-own-work', 'bad-references',
  // Research is a must (TOOL-41, 2026-11-28): a column's first round (or the next of a column with none on record, or one the
  // reviewer asked to research again) hands in no real research, as Evani.App's own record of its session's web calls shows.
  'no-research'
] as const
export type FlowCode = (typeof FLOW_CODES)[number]
export type FlowNo = { ok: false; code: string; words: string }
export type FlowAnswer<T = Record<string, unknown>> = ({ ok: true } & T) | FlowNo
// What a build's proof line says of its research (TOOL-41): reference only, always, and the author's list when it gave one.
// On the proof's line only, never on the round's record the website reads.
export const researchOf = (list: Reference[] | null): { research: 'reference only'; references?: Reference[] } => (list !== null ? { research: 'reference only', references: list } : { research: 'reference only' })

// The repository of a project's main folder, as far as a build's proof is checked against it.
export interface FlowRepo {
  // Is this commit in the repository?
  commit(sha: string): Promise<boolean>
  // Is `commit` built on `base`?
  ancestor(base: string, commit: string): Promise<boolean>
  // The files that differ from `base` to `commit`, each with its blob in `commit` (forty zeros: removed). null: unreadable.
  files(base: string, commit: string): Promise<Record<string, string> | null>
  // The commit two commits were last built on together (git merge-base), or null. Read for a round of the old flow the
  // owner's Submit keeps (tab 1.5.135): its commit was built on an older base than the round's. Left out: such a round
  // is kept only when it is built on the round's base.
  mergeBase?(a: string, b: string): Promise<string | null>
  // Every commit, on any branch, whose message names this column of the old flow ("Asset Studio column <n>"), newest first:
  // where an old round whose record names no commit finds its own (adopt.ts isRoundSubject, pickRoundCommit). Left out:
  // such a round has no saved build.
  roundCommits?(column: number): Promise<{ commit: string; at: string; subject: string }[]>
  // The main folder's branch.
  branch(): Promise<string>
  // The commit the main folder's branch is at now, or null. Read for a round that merges the main branch in again after
  // Evani.App's own import moved it. Left out: such a merge is checked only against the round's own commit.
  head?(): Promise<string | null>
  // A commit the main branch holds already (an old round the old flow folded, 2026-11-24, column 77): the commit its work
  // left the main branch from, so the work it brought in can be named (its files, the pack's base). The main-line commit
  // that first holds it is found, and its merge base with the main branch just before that. null: not held by the main
  // branch, or not known. Left out: a round already in the main branch is not kept.
  joinedFrom?(commit: string): Promise<string | null>
  // The blob id of `file` in `commit` (git rev-parse <commit>:<file>), or null when the commit has no such file. Read for a
  // re-base round's build (its block's own files byte for byte the live version's). Left out: a re-base is never recorded.
  blob?(commit: string, file: string): Promise<string | null>
}
// Who made a call, as Evani.App itself knows it: the tab's helper id (null: not a helper of this tab), and the id its
// session record goes by.
export interface FlowCaller {
  agent: string | null
  who: string
  // When the agent’s call to the tab began (ms since 1970), as customTabActionsCore.ts saw it: a hand-in answers before the
  // tab’s own limit runs out (HANDIN_ANSWER_BY_MS). Left out: not known.
  since?: number
}
export interface FlowVersions {
  core: string
  view: string
}
// What the engine's index says of a block beyond its version (its `status` row): asked once per brief.
export interface BlockFacts {
  name?: string
  category?: string
  ref_class?: string
}
export interface FlowDeps {
  // Where Evani.App's shipped style pictures are (styleRefsCore.ts shippedDir roots), for a style's preview now
  // (stylePreview.ts). Left out: only an engine checkout's own catalogue copy is read.
  styleRoots?: () => string[]
  // The ledger's folder (in the app: <app data>/commons-ledger). Made only when the flow is "new".
  dir: string
  flow(): FlowSetting
  versions(): FlowVersions
  now(): number
  // This installation's id (a claim's holder).
  install: string
  // A project's main folder, or null when there is no such project.
  projectDir(project: string): string | null
  // A project's name as the owner sees it (the Tree says which project's Workshop holds a block); left out or null: its id.
  projectName?(project: string): string | null
  // Every block's home (home.ts, Bible REPO-43): the engine checkout where the blocks' code lives. The Tree is the same
  // from every project (2026-11-24), so a tree run asked from any project runs there, its columns in the home's Workshop.
  // A project's Workshop is its own: it never shows or drives the home's columns. null or left out: no home is known.
  home?(): string | null
  // Evani.App's own copy of the blocks' code (managedHome.ts), where a project whose own folder doesn't hold it works its
  // Workshop (the owner, 28 Nov 2026: "Evani Commons isn't only limited to Evani.Dev"; REPO-43). Left out: such a project
  // has no Workshop, as before.
  managed?: ManagedHome
  host(project: string): StarterHost
  site: CommonsSite
  engine(projectDir: string): Engine
  repo(projectDir: string): FlowRepo
  // One git command in a project's main folder, for the fold's own worktree (foldWorktree.ts); left out: it is not kept.
  git?(projectDir: string): GitRun
  // The free-fly check of a scene's package at its pack and send (fly.ts, docs/commons-scene-fly.md); left out: none.
  fly?(projectDir: string): Pick<SceneFly, 'check'>
  // The model of a helper, from Evani.App's own record of its session. `retry`: only its session's file could not be found
  // or read (its start checks out), so a review it hands in may be read again later (reattestOf).
  attest(project: string, who: string): Promise<{ model: string; provider: string } | { why: string; retry?: boolean }>
  // A review recorded with no model for its reviewer (Evani.App could not read the session then: column 143, 27 Nov 2026)
  // read again from Evani.App's own record, only from the session that handed it in (the 27 Nov 2026 safety review, F1):
  // `run`, the run that handed it in, saved with the review; or for a review saved before that, the one session of the seat
  // holding the hand-in within `windowMs` before `before` (commonsAttestCore.ts reviewerOfRecordCore). Its own round_reviewed
  // call for that round of that column with exactly these scores, written by `before`. Never a model the helper or the
  // tab names. Left out: such a review is never read again (a re-score scores it).
  reviewedBy?(project: string, seat: string, proof: { column: string; round: string; cats: Record<string, number>; before: number; run?: string; windowMs?: number }): Promise<{ model: string; provider: string } | { why: string }>
  // The model that built a round (2 Dec 2026, Evani.Dev columns 174, 177, 180: a Fable author stopped on the weekly limit,
  // its work carried on, and the build was recorded with no model), from Evani.App's own records of the author seat's whole
  // carry-on line, started by `before` (commonsAttestCore.ts authorOfRecordCore): its runs' sessions and its start records,
  // one exact model they all agree on. `who`: the run that handed the build in. Never a model the helper or the tab names.
  // Left out: a build is attested only from the session that handed it in, as before.
  builtBy?(project: string, seat: string, o: { who?: string; before?: number }): Promise<{ model: string; provider: string } | { why: string }>
  // The trusted-model list (the website's, or the one compiled in).
  trusted(): TrustedList | Promise<TrustedList>
  // Tells the orchestrator once. True: it was told.
  tell(project: string, notice: RepairNotice): Promise<boolean>
  // The owner's error report for a root-cause repair that did not fix its cause, or a cause in Evani.App itself (7 Dec
  // 2026; commons/rootRepair.ts): kept with Evani.App's own error reports, scrubbed, and sent only with his consent
  // (crashReport.ts). Its id, or null. Left out: no report is kept.
  reportError?(line: string): string | null
  // Something the tab draws changed.
  changed(project: string): void
  // A first version's own reference picture and prompt (nothing online yet); none: such a column is refused.
  own?(project: string, block: string, dir?: string): OwnLock | null | Promise<OwnLock | null>
  // A first version's own prompt that breaks the package's prompt rule, put to the catalogue's current wording (sync.ts
  // reword). Left out: such a column stops once with the reason.
  rewordOwn?(project: string, block: string, dir?: string): { ok: true } | { ok: false; why: string } | Promise<{ ok: true } | { ok: false; why: string }>
  // A block with neither: its reference picture and prompt are made for the online check `stepId` (makeReference.ts),
  // the old tab's way. `ownerClick`: the column's run was started by the owner's own click (Go, Go all, Submit).
  makeOwn?(project: string, block: string, stepId: string, ownerClick: boolean): OwnMaking | Promise<OwnMaking>
  // Locks to put back when a project's desk opens (makeReference.ts LOCK_RESTORES: a lock replaced by a picture with no
  // content credentials, back to its earlier credentialed one). Left out: none. `lockCredentials`: the check the earlier
  // picture must pass (left out: its C2PA credentials must verify; tests stand in).
  lockRestores?: readonly LockRestore[]
  // Start again (startAgain.ts): the shared reference store's part (commonsGlobalCore.ts retireRefs, restoreRefs).
  refStore?: RefStorePart | null
  lockCredentials?: CredentialsCheck
  // The owner's Make new reference (tab 1.5.211, renewReference.ts): a new picture for an own lock's prompt, made on his
  // click exactly as a first version's is (makeReference.ts ReferenceMaker.picture). Left out: the button says it can't.
  renewPicture?(project: string, block: string, prompt: string): Promise<MadePicture>
  // An author's worktree and branch for a column; left out: under the project's own .evani folder.
  worktreeOf?(projectDir: string, column: ColumnRecord): { worktree: string; branch: string }
  // The helper type (a roster name) of this project that runs a model on the trusted list: the owner's Submit starts its
  // re-score on it. null: the project has none switched on. Left out: the host's own default.
  reviewerWorker?(project: string): string | null | Promise<string | null>
  // Are these the owner's own words, found in his own messages in this project (or any of these: the calling project's
  // chat and the blocks' home's), asking for `intent` (ORCH-36; ownerSaid.ts ownerAsked)? The orchestrator's Submit with
  // them counts as his go for that one block under Hold all (tab 1.5.132). Left out: no words ever count.
  ownerAsked?(project: string | readonly string[], words: unknown, intent: OwnerIntent): OwnerWordsCheck | Promise<OwnerWordsCheck>
  // A message of his newer than `after` (ms) that says to hold this intent, in this project or any of these
  // (ownerSaidCore.ts heldSince): what a live tree run asks again, instead of finding its words again. Left out: the run
  // asks ownerAsked each time.
  ownerHeld?(project: string | readonly string[], intent: OwnerIntent, after: number): { quote: string; at: number } | null
  // A tree run's helper type (a roster name) that runs this trusted Claude model at this effort; null: none is switched
  // on for the project. Left out: the host's own default.
  treeWorker?(project: string, want: { family: string; min: string; effort: string }): string | null | Promise<string | null>
  // The project's helper types as the tab's accounts list has them (each a name, its model as "family@major.minor" and
  // its effort): the draft card's model lists are the trusted Claude models among them (tab 1.5.153). Left out: no list.
  roster?(project: string): unknown | Promise<unknown>
  // Tab 1.5.180: a model with no room in the Claude bundle now (its weekly allowance used up on every account), in the
  // owner's words for the row's model list ("no allowance until Sun 30 Nov, 02:00"), or null while it has room (or nothing
  // says it hasn't). Shown only: the model can still be picked, and its start then waits for it plainly.
  modelRoom?(model: string): string | null
  // 3 Dec 2026 (Evani.Dev columns 216-230): a ChatGPT or provider account (by the name a seat's route gives) that can't take
  // work now: why, in plain words, and when it is expected to have room again (ms; null when nothing says). null while it has
  // room or nobody can say. A seat on it waits for credit (starter.ts creditWait) and its start is never asked before then.
  accountRoom?(account: string): { why: string; until: number | null } | null
  // 4 Dec 2026 (the owner: "if Evani Commons runs out of usage, it can switch to another account that has usage
  // automatically"): a Claude seat (the column's `model`, "fable@5.2") whose helper `cut.agent` was cut because its account
  // had no room left for that model: an account of the Claude bundle with room for the same model now, or why none has
  // (shared/commonsSeatMove.ts pickSeatMove), or null when nothing can say. Read only; nothing is spent.
  seatMove?(project: string, model: string, cut: { agent: string; avoid: readonly string[] }): SeatMove | null
  // Did this helper's last turn end on a usage or model allowance limit, by Evani.App's own record of its run?
  seatCut?(project: string, agent: string): boolean
  // 2 Dec 2026 (workshopModels.ts): the other models this PC can run for a seat: each signed-in ChatGPT account's models a
  // tab may start, and the owner's model providers' and Evani Cloud models a tab may start (names only, never an id). The
  // Designer's list offers them, the Reviewer's the trusted ones, and a column on one starts its helper there. Left out:
  // Claude only, as before.
  models?(project: string): WorkshopSources | null | Promise<WorkshopSources | null>
  timer?: RepairTimer
  // The record of automatic Submits (autoSubmit.ts). Left out: its file in the flow's folder (sync/auto-submit.json).
  autoSubmits?: AutoSubmits
  random?: (n: number) => Uint8Array
  // How long a helper's hand-in (round_built, round_reviewed) may take before its call is answered "recorded, being
  // checked" and the rest goes on in the background (HANDIN_ANSWER_MS); and the pause before a background hand-in the
  // engine answered "busy" is tried again (HANDIN_AGAIN_MS). Left out: those.
  answerWithinMs?: number
  againMs?: number
  // Tests: a background check's time limit per try (HANDIN_CHECK_MS) and the project lane's longest wait (SERIAL_WAIT_MS).
  handinCheckMs?: number
  serialWaitMs?: number
  // Research is a must in a column's first round (TOOL-41, 2026-11-28): Evani.App's own record of the web calls a helper's
  // session made at or after `since` (ms): how many answered and the addresses they found or opened (commonsWebCallsCore.ts),
  // or why it could not be read; null: Evani.App has no session record of that helper. Left out: no round has to research.
  webCalls?(project: string, who: string, since: number): Promise<WebSeen | { why: string } | null>
  // The owner's Allow internet search switch (Settings, Chat & agents; webSearch.ts). Left out: on.
  webSearchOn?(): boolean
  // The engine's own close-up evidence check (TOOL-45; Evani.Dev tools/studio/closeup-crops.mjs check <file> --picture <png>
  // --json), run in the project: ok, or its problems; null when the project has no such checker (an older engine), so the
  // bundle is not marked closeup_required. A check that could not run says why (`failed`) and is not a refusal: Evani.App
  // has checked the evidence itself already. Left out: never run.
  closeupCheck?(projectDir: string, file: string, picture: string): Promise<{ ok: true } | { ok: false; problems: string[] } | { failed: string } | null>
  // Codex writes its session record as it goes, and a script that calls round_built right after its research may reach this
  // check before the research's own record is on disk (4 Dec 2026, Evani.Dev columns 225 and 227): a refusal for research is
  // only given after the record is read again, once for each wait this gives (`attempt` from 0; resolves false when there is
  // no wait left). What is counted does not change: only what the record shows once it is written. Left out: no waiting.
  webSettle?(attempt: number): Promise<boolean>
}
export interface FlowState {
  flow: FlowSetting
  versions: FlowVersions
  project?: string
  // False: this project is not an engine checkout and Evani.App keeps no copy of the code for it, so its Workshop has no
  // columns it can run. True also where Evani.App's own copy is used (`where`: 'app').
  engine?: boolean
  where?: 'project' | 'app' | 'none'
  // A column to show once (Add column took the owner here from another project: elsewhereNo), for a minute.
  focus?: { column: string; id: string }
  // The blocks' home (the engine checkout where their code lives) when it is not this project, and its name: where the
  // blocks are worked on, and where a tree run asked from here runs (Bible REPO-43). Never whose columns `columns` are.
  home?: string
  home_name?: string
  gate?: GateRecord & { words: string }
  // The Workshop: this project's own columns, and only those (Bible REPO-43, the owner's words of 24 Nov 2026).
  // `submit`: what the owner's Submit does for the column, in one plain line (null: no round yet, so no Submit).
  // `can` false: it has nothing it may send, and the words say why and what happens next.
  // `history` and `target` (tab 1.5.141): the column's rounds (pictures by hash, reviews, verdicts) and its reference and
  // prompt, read from the ledger for the card to show (history.ts); the pictures themselves come through `file`.
  // handin: where the column's sent round stands on Evani.app (commonsHandin.ts): only "pending" is Handed in.
  // `rejected` (2026-11-26): the column's last round sent, when the owner turned it down on Evani.app's approval page (his
  // Reject): its number, his reason ('' when he gave none) and the column's plain line for it ("Rejected: …"). null
  // otherwise. Only his Reject counts here, never a refusal of the website's own checks. `dismissed` (tab 1.5.172): when
  // the owner dismissed that rejection from the Blocked section (it then rests, finished; Run again still works).
  // `result` (4 Dec 2026, tab 1.5.198): the current round's final result as the card's badge, with its reasons
  // (src/shared/commonsResult.ts); null while the round has none.
  columns?: (ColumnRecord & { line: string; submit: { can: boolean; words: string } | null; rebase?: RebaseView | null; fly_page?: FlyPageView | null; history: RoundView[]; target: ColumnTarget; rejected: { round: number; why: string; words: string; at?: string; expired?: string; dismissed?: string } | null; handin: HandinView | null; result?: ResultBadge | null; renew?: RenewView | null })[]
  // The Tree's facts, the same from every project (REPO-43): every column of every project on this PC, each with its
  // project and that project's name, so a block shows its state wherever it is worked on.
  tree_columns?: (ColumnRecord & { line: string; project: string; project_name: string; own: boolean; engine: boolean })[]
  blocks?: Record<string, BlockRecord>
  // Start again (startAgain.ts): the blocks retired now (not put back, nothing started again since): when, how many rounds,
  // and whether its files are in a holding folder. The Tree offers Put back on these.
  retired?: Record<string, { at: string; rounds: number; held: boolean }>
  // Each block's two pictures by hash (tab 1.5.144, Bible REPO-44): its reference and its latest result (pictures.ts);
  // the pictures themselves come through the tab's `file` read.
  pictures?: Record<string, BlockPictures>
  log?: EventRecord[]
  // The Build tree run (tab 1.5.133), the latest one: one for the whole PC, the same from every project; null: none.
  tree?: TreeRecord | null
  // The draft columns of this project's Workshop (tab 1.5.153), oldest first; the models their cards offer (the trusted
  // Claude models of the project's helper types switched on in Settings, each with its efforts; null: Evani.App cannot
  // list them here); and each catalogue material's id ("material:bark.oak", as the block list names it) -> its block's
  // canonical asset (blockId.ts), so the card names the block id Confirm adds.
  drafts?: DraftRecord[]
  draft_models?: DraftModel[] | null
  // 2 Dec 2026 (workshopModels.ts): draft_models is the Designer's list (every model this PC can run for a column, with
  // its plain note); reviewer_models the Reviewer's (only the trusted list's, attested). An older tab uses draft_models
  // for both, and Evani.App still refuses an untrusted Reviewer (settingsOf).
  reviewer_models?: DraftModel[] | null
  block_ids?: Record<string, string>
  // Tab 1.5.180: the models of draft_models with no room now, each with its plain words (deps.modelRoom).
  model_room?: Record<string, string>
  // Tab 1.5.190: the default for new columns (columnDefault.ts): the models and effort, whether the owner picked it (else
  // it is the built-in Fable 5.2 at High), and why it can't run here when it can't ('' when it can).
  column_default?: { model: string; reviewer_model: string; effort: string; saved: boolean; why: string } | null
  // Tab 1.5.200 (presses.ts): the owner's presses still on their way (a Go, a Resolve, a Submit …), so a tab reloaded
  // mid-action shows that button as still working, not as a fresh one.
  presses?: PendingPress[]
  // Tab 1.5.215: Send all fly-around pages (FlyAllState); null where this Workshop builds no fly-around pages.
  fly_all?: FlyAllState | null
}
// One model a draft card offers: "opus@5.5" (or "openai:<id>", "provider:<model>"), its name, the efforts it runs at and
// its plain note (workshopModels.ts).
export type { DraftModel } from './workshopModels.ts'
export interface AttentionState {
  flow: 'new'
  versions: FlowVersions
  project: string
  gate: { hold: boolean; words: string } | null
  counts: Record<string, number>
  columns: AttentionColumn[]
  note: string
}
export interface CommonsFlow {
  state(project: string): Promise<FlowAnswer<FlowState>>
  // The "attention" read (3 Dec 2026, src/shared/commonsAttention.ts): only this project's columns that are blocked, failed or
  // need attention, each with its reason and last log lines. Small where state() is big (Evani.Dev's was over the custom tab
  // answer cap). Read only.
  attention(project: string, args?: AttentionArgs): Promise<FlowAnswer<FlowState | AttentionState>>
  // One kept picture or prompt for the cards, by its SHA-256 (tab 1.5.141). Read only.
  file(project: string, args: unknown): Promise<PictureAnswer | FlowNo>
  cmd(project: string, cmd: unknown, by: string): Promise<FlowAnswer>
  roundBuilt(project: string, caller: FlowCaller, args: unknown): Promise<FlowAnswer>
  roundReviewed(project: string, caller: FlowCaller, args: unknown): Promise<FlowAnswer>
  hostEvent(project: string, event: unknown): Promise<void>
  // One heartbeat now (after the owner approved or rejected something on Evani.app).
  heartbeat(project: string): Promise<FlowAnswer>
  // Resolves when nothing is being posted or carried out any more (tests).
  settle(): Promise<void>
  close(): Promise<void>
  // Has this helper's seat nothing open (Evani.App's thread check, 24 Nov 2026: column 90's helpers read as "its round is
  // still open" after the column was done)? true: its column's run has ended, or its step's proof or review is recorded;
  // false: its step is open; null: not known yet (the ledger is not open: asking opens it). A helper no column seats any
  // more is closed (true).
  seatClosed(agentId: string): boolean | null
  // Is a hand-in of this helper's being checked now (taken and recorded, its checks running; the helper was told to end its
  // turn meanwhile)? Its column is moving, so its thread is not stalled (28 Nov 2026: columns 147 and 148's authors raised
  // "its tab needs a look" seconds after handing in).
  seatHandingIn(agentId: string): boolean
  // The folders this helper may also write: its own column's working copy in Evani.App's own copy of the blocks' code.
  writableFor(project: string, agentId: string): string[]
}

// Has this helper's seat nothing open? Its column's run has ended (done, idle), it is stopped or blocked (nothing wakes it
// before the owner's Go or Retry), or the step its role works on
// (the build for the author, the review for the reviewer) is not the column's step or has its proof or review recorded.
// null: no column seats it.
export function seatClosedOf(columns: readonly ColumnRecord[], agentId: string): boolean | null {
  let seen = false
  for (const c of columns) {
    for (const role of SEAT_ROLES) {
      if (c.seats[role].agent !== agentId) continue
      seen = true
      const step = role === 'author' ? 'build' : 'review'
      const proven = c.progress !== null && (role === 'author' ? c.progress.built : c.progress.reviewed)
      if (c.step === step && !proven && c.stop === null && c.blocked === null) return false
    }
  }
  return seen ? true : null
}
// seatClosedOf for every seated helper at once, in one pass (1 Dec 2026: the thread check asked once per helper, and each
// ask copied every column of the ledger; the main process stalled 6–8 s about once a minute, and every click waited behind
// it). The answer for a helper is exactly seatClosedOf's: false when one of its seats is open, true when it has seats and
// none is open; a helper no column seats is not in the map (seatClosedOf: null).
export function seatsClosedOf(columns: readonly ColumnRecord[]): Map<string, boolean> {
  const out = new Map<string, boolean>()
  for (const c of columns) {
    for (const role of SEAT_ROLES) {
      const agent = c.seats[role].agent
      if (typeof agent !== 'string' || agent === '') continue
      const step = role === 'author' ? 'build' : 'review'
      const proven = c.progress !== null && (role === 'author' ? c.progress.built : c.progress.reviewed)
      if (c.step === step && !proven && c.stop === null && c.blocked === null) out.set(agent, false)
      else if (!out.has(agent)) out.set(agent, true)
    }
  }
  return out
}

// The total out of 100 from the five category scores (each out of 20), to one decimal, as Evani.Dev's packer works
// it out: the reviewer hands in the five scores and never a total of its own.
// The weights are the one bar's own (commonsQuality.ts QUALITY_WEIGHTS), so a total made here and a total compared there
// can never be made two ways.
export const CAT_WEIGHTS: Record<ScoreCat, number> = QUALITY_WEIGHTS
export const totalOfCats = (cats: Record<ScoreCat, number>): number => Math.round(SCORE_CATS.reduce((a, c) => a + (cats[c] / 20) * CAT_WEIGHTS[c], 0) * 10) / 10
export const starsOfTotal = (total: number): number => Math.round(total / 10) / 2

const SHA_RE = /^[0-9a-f]{64}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const HASH12_RE = /^[0-9a-f]{12}$/
const MAX_PICTURE = 64 * 1024 * 1024
const MAX_STATS = 1024 * 1024
const MAX_VIEWS = 8
const MAX_LINES = 12
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const line = (v: unknown, fallback: string, max = 300): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
  return s || fallback
}
// A file's git blob id (what `git rev-parse <commit>:<file>` names), from its bytes.
const gitBlobId = (body: Buffer): string => crypto.createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex')
const no = (code: FlowCode | string, words: string): FlowNo => ({ ok: false, code, words: line(words, 'Nothing was changed', 380) })
// The machine turned the event down as it was being recorded. The hand-in binding's own refusal (a Go, stop, Submit or
// restart that landed while the hand-in was checked) is answered as the bridge's own: the one plain line, code not-expected.
const ignoredNo = (words: string): FlowNo => (words === HANDIN_NOT_EXPECTED_WORDS ? no(HANDIN_NOT_EXPECTED, words) : no('ignored', words))
const projectOf = (column: string): string => column.slice(0, column.lastIndexOf(':'))
const numberOf = (column: string): number => Number(column.slice(column.lastIndexOf(':') + 1))
// Where the owner's words are looked for: the calling project's chat first, then the blocks' home's.
const whereSaid = (caller: string, home: string): string[] => [...new Set([caller, home])]
const NO_TRUSTED_WORDS = 'No helper type of this project runs a model on the trusted list (Claude Opus 5.5 or newer, Claude Fable 5.1 or newer), so no trusted re-score can be made: switch one on for this project in Settings, then press Submit again'
// The same value whatever order its fields were written in.
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x))
const onlyKeys = (o: Record<string, unknown>, keys: readonly string[]): string | null => Object.keys(o).find((k) => !keys.includes(k)) ?? null

interface Desk {
  project: string
  dir: string
  // Its folder is Evani.App's own copy of the blocks' code (managedHome.ts), not the project's: shared with every other
  // such project, so its worktrees carry the project's mark, and the PC's heartbeat stays the blocks' home's.
  managed: boolean
  beats: boolean
  engine: Engine
  repo: FlowRepo
  starter: Starter
  handin: Handin
  sync: Sync
  runner: Runner
  repair: Repair
  // The root-cause repair helpers (commons/rootRepair.ts, 7 Dec 2026).
  root: RootRepair
  tree: TreeRun
  // Is this column's run the owner's own (his click, his tree run, his words, or started for an item's owner run)?
  ownerRun?: (column: string) => boolean
  // One proof at a time.
  serial: Promise<unknown>
  rows: { at: number; rows: Map<string, Record<string, unknown>> } | null
}
interface Open {
  ledger: Ledger
  gate: Gate
  artefacts: ArtefactStore
  desks: Map<string, Desk | null>
  // One engine queue per checkout folder: desks that share Evani.App's own copy run its commands one at a time.
  engines: Map<string, Engine>
  making: Map<string, Promise<Desk | FlowNo>>
  // Where a refused Add column took the owner (the column to show in that project's Workshop), for a minute.
  focus: Map<string, { column: string; id: string; until: number }>
}
// One board read's view of the ledger (10 Dec 2026, the owner's 30-second freeze on opening Evani.commons): state() asked
// every column for all the ledger's rounds and its last 1000 lines, and each ask was a fresh deep copy, so one read made
// columns x rounds copies (295,000 on a Workshop of 220 columns, 7.5 s on the main thread, read after read). Here the
// rounds, a block's rounds and a tail are copied once per read and shared by every column of it. Only for a read that
// runs straight through without waiting (nothing can be appended in between) and that changes none of what it is given.
export function readOnce(o: Open): Open {
  const led = o.ledger
  let all: Record<string, RoundRecord> | null = null
  let byBlock: Map<string, Record<string, RoundRecord>> | null = null
  const tails = new Map<number, EventRecord[]>()
  const rounds = (block?: string): Record<string, RoundRecord> => {
    all ??= led.rounds()
    if (block === undefined) return all
    if (byBlock === null) {
      byBlock = new Map()
      // In the ledger's own order (its keys, sorted), as ledger.rounds(block) gives them.
      for (const [id, r] of Object.entries(all)) {
        let m = byBlock.get(r.block)
        if (m === undefined) byBlock.set(r.block, (m = {}))
        m[id] = r
      }
    }
    return byBlock.get(block) ?? {}
  }
  const tail = (n: number): EventRecord[] => {
    let t = tails.get(n)
    if (t === undefined) tails.set(n, (t = led.tail(n)))
    return t
  }
  const ledger = new Proxy(led, {
    get(target, key, receiver) {
      if (key === 'rounds') return rounds
      if (key === 'tail') return tail
      return Reflect.get(target, key, receiver)
    }
  })
  return { ...o, ledger }
}
// The online check's answer a round is built on.
interface Check {
  at: string
  // Its line's place in the log (an earlier try asked before it was asked under an older check: roundReviewedNow).
  seq: number
  base: RoundRecord['base']
  base_score: ScoreRecord | null
  reference_sha256: string
  prompt_id: string
  prompt_version: number
  prompt_sha256: string
  first: boolean
  blocks: BlockVersionRef[]
  // A Submit on a migrated column that keeps a round of the old flow (tab 1.5.135; adopt.ts): which one, how, and the
  // number its new round takes (`round_n`: it is that round's alone, never a later round of the same run). null: none.
  adopt: CheckAdopt | null
  // An adopt conflict (24 Nov 2026, sync.ts OverLive): the round is built on this PC's own copy and this live version is
  // the bar. null: none.
  over_live: { version: string; files: string[] } | null
}
interface CheckAdopt {
  from: string
  n: number
  round_n: number
  path: AdoptPath
  commit: string
  picture: string | null
  author: AdoptAuthor
}
function checkAdoptOf(v: unknown): CheckAdopt | null {
  if (!isObj(v) || typeof v.from !== 'string' || !Number.isInteger(v.n) || !Number.isInteger(v.round_n) || (v.path !== 'rescore' && v.path !== 'reshoot')) return null
  if (typeof v.commit !== 'string' || !COMMIT_RE.test(v.commit) || !isObj(v.author)) return null
  const picture = typeof v.picture === 'string' && SHA_RE.test(v.picture) ? v.picture : null
  if ((v.path === 'rescore') !== (picture !== null)) return null
  const s = (x: unknown): string => (typeof x === 'string' ? x : '')
  return { from: v.from, n: v.n as number, round_n: v.round_n as number, path: v.path, commit: v.commit, picture, author: { model: s(v.author.model), provider: s(v.author.provider), thread: s(v.author.thread) } }
}

export function openCommonsFlow(deps: FlowDeps): CommonsFlow {
  const now = deps.now
  const iso = (): string => new Date(now()).toISOString()
  let opening: Promise<Open> | null = null
  let opened: Open | null = null
  const o0 = (): Open | null => opened
  let closed = false
  const pending = new Set<Promise<unknown>>()
  const track = <T>(p: Promise<T>): Promise<T> => {
    pending.add(p)
    void p.then(() => pending.delete(p), () => pending.delete(p))
    return p
  }
  // The owner's Make new reference (tab 1.5.211): his two questions and the making (renewReference.ts, renewCmd below).
  const renewals = openRenewals({
    now,
    random: (n) => (deps.random ? deps.random(n) : crypto.randomBytes(n)),
    ...(deps.renewPicture ? { picture: (project: string, block: string, prompt: string) => (deps.renewPicture as NonNullable<FlowDeps['renewPicture']>)(project, block, prompt) } : {}),
    log: (l) => console.log(l)
  })

  function open(): Promise<Open> {
    if (closed) return Promise.reject(new LedgerRefusal('closed', 'Evani.commons is closing'))
    if (opening) return opening
    const made = (async (): Promise<Open> => {
      const ledger = await openLedger(deps.dir, { now, pidStarted: realPidStarted })
      const gate = openGate(ledger)
      // A ledger nobody has written to yet starts held: nothing may start before the owner has looked.
      if (ledger.seq === 0 && !ledger.report.damaged) await gate.hold(true, 'rule', 'A new ledger starts held until the owner lifts it', iso())
      const artefacts = await openArtefacts(path.join(deps.dir, 'artefacts'))
      return { ledger, gate, artefacts, desks: new Map(), engines: new Map(), making: new Map(), focus: new Map() }
    })()
    opening = made
    made.then((o) => {
      if (opening === made) opened = o
    }, () => undefined)
    made.catch(() => {
      if (opening === made) opening = null
    })
    return made
  }
  const ledgerNo = (error: unknown): FlowNo => no('ledger', `Evani.commons’ records could not be opened: ${line((error as Error)?.message, 'no reason was given')}`)

  // ---- A project's desk: its engine, starter, hand-in, sync, runner and repair, made on first use. ----
  // `make`: the owner (or the orchestrator) adds a column or a draft here, so Evani.App's own copy of the blocks' code is
  // fetched when this project's folder doesn't hold it and the copy isn't here yet (managedHome.ts). Otherwise a project
  // without the code gets a desk only once it uses that copy (a draft, or a column that isn't a dormant migrated one), so
  // looking at the tab never fetches anything.
  async function deskOf(o: Open, project: string, make = false): Promise<Desk | FlowNo> {
    if (typeof project !== 'string' || !COLUMN_ID_RE.test(`${project}:1`)) return no('no-project', 'That is not a project of Evani.App')
    const had = o.desks.get(project)
    if (had) return had
    if (had === null) return no('not-an-engine-checkout', 'This project is not an Evani.Dev engine checkout, so it has no Evani.commons columns')
    const busy = o.making.get(project)
    if (busy) {
      const r = await busy
      if (!('ok' in r) || !make) return r
    }
    const run = deskMake(o, project, make)
    o.making.set(project, run)
    try {
      return await run
    } finally {
      if (o.making.get(project) === run) o.making.delete(project)
    }
  }
  // 4 Dec 2026: a Claude seat cut for want of room for its model on its account moves within the Claude bundle, on the
  // column's own model for that seat (starter.ts moveSeat). A ChatGPT or provider seat never moves by itself.
  function seatMoveOf(project: string, ledger: Ledger): Pick<StarterOptions, 'move' | 'cut'> {
    const move = deps.seatMove
    if (move === undefined) return {}
    return {
      move: (seat, _brief, cut) => {
        const s = ledger.column(seat.column)?.settings
        if (!s) return null
        const model = seat.role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model
        return seatKindOf(model) === 'anthropic' ? move(project, model, cut) : null
      },
      cut: (agent) => deps.seatCut?.(project, agent) === true
    }
  }
  async function deskMake(o: Open, project: string, make: boolean): Promise<Desk | FlowNo> {
    if (o.desks.get(project)) return o.desks.get(project) as Desk
    const own = deps.projectDir(project)
    if (own === null) return no('no-project', 'That project’s folder is not known')
    let dir = own
    let managed = false
    if (!fs.existsSync(path.join(own, 'catalog', 'procedural'))) {
      const m = deps.managed
      if (!m) {
        o.desks.set(project, null)
        return no('not-an-engine-checkout', 'This project is not an Evani.Dev engine checkout, so it has no Evani.commons columns')
      }
      if (!make && !(await usesAppCopy(o, project))) return no('not-an-engine-checkout', 'This project’s Workshop has no columns yet: Add column puts one there')
      if (!m.ready()) {
        if (!make) return no('not-an-engine-checkout', 'Evani.App’s copy of the blocks’ files isn’t on this PC now: Add column or Go gets it again')
        const e = await m.ensure()
        if (!e.ok) return no(e.code, e.words)
      }
      if (o.desks.get(project)) return o.desks.get(project) as Desk
      dir = m.dir
      managed = true
    }
    const { ledger, gate, artefacts } = o
    const key = path.resolve(dir).toLowerCase()
    const engine = o.engines.get(key) ?? deps.engine(dir)
    o.engines.set(key, engine)
    // A save into this checkout that the last Evani.App never finished (a crash, a power cut, or a close past the safe
    // point's bound: engine.ts savePoint): one plain notice each, on its column when it had one. Nothing is cleared by hand
    // here: the engine's next fold takes its lease over and clears its own leftovers, and the column runs it again.
    for (const cut of savePoint.takeCutOff(dir)) {
      const column = cut.column && ledger.column(cut.column) !== null ? cut.column : ''
      void deps.tell(project, { column, block: cut.block ?? '', code: 'save-cut-off', words: cutOffWords(cut), since: cut.at }).catch(() => false)
    }
    const d = { project, dir, managed, beats: true, engine, repo: deps.repo(dir), serial: Promise.resolve(), rows: null } as Desk
    d.starter = openStarter({ gate, host: deps.host(project), now, seated: (column, role) => ledger.column(column)?.seats[role] ?? null, ...(deps.accountRoom ? { room: deps.accountRoom } : {}), ...seatMoveOf(project, ledger) })
    // A root-cause repair helper works only in the project's own checkout of the blocks' code, through its branch, tests and
    // merge; never in Evani.App's own read-only copy (managedHome.ts), and never on Evani.App itself. It runs on a Claude
    // helper type and placement: see REPO-47.
    const repairWorker = (): Promise<string | null> => repairWorkerOf(deps.treeWorker, project)
    d.root = openRootRepair({ project, ledger, host: deps.host(project), worker: repairWorker, projectDir: () => (managed ? null : dir), ...(deps.reportError ? { report: (l: string) => (deps.reportError as NonNullable<FlowDeps['reportError']>)(l) } : {}), now })
    d.handin = openHandin({ ledger, gate, artefacts, engine, site: deps.site, projectDir: dir, now, ...(deps.git ? { git: deps.git(dir) } : {}), plan: (round) => planOf(o, round), reference: (round) => referenceOf(o, round), area: (round) => areaOf(o, round), scoredUnder: (round) => scoredUnderProblem(o, round), livePackage: (round) => (round.rebase ? livePackageDir(round.block, round.rebase.live.version) : null), ...(deps.fly ? { fly: deps.fly(dir) } : {}) })
    // Is this column's run the owner's own, for the reference picture made on its online check (makeReference.ts)? His own
    // click (Go, Go all, Submit); a tree run, which only starts on his own words (a click, or words Evani.App found in his
    // messages); or a Go or Submit the orchestrator made on such words (the run's start in the log carries them). It is
    // the same as his Go or Retry on that column: generate_image's first-use card is not asked again (TOOL-26), the picture
    // route stays ChatGPT's subscription (makeReference.ts), never Google and never a paid key. A column nobody started has no run, so no picture.
    const ownerRun = (column: string): boolean => {
      const run = ledger.column(column)?.run
      if (!run) return false
      if (run.started_by === 'owner' || d.tree.owns(column, run.id)) return true
      // A block an item's round asked for, started as part of the item's owner run (asked.ts, tab 1.5.208).
      if (askedOf(project).startedFor(column, run.id)) return true
      return ledger.tail(400).some((l) => l.column === column && l.type === 'run.started' && isObj(l.data) && l.data.run === run.id && isObj(l.data.owner_words))
    }
    d.ownerRun = ownerRun
    d.sync = openSync({
      project,
      install: deps.install,
      ledger,
      gate,
      artefacts,
      engine,
      site: deps.site,
      now,
      packagesDir: path.join(deps.dir, 'packages'),
      // The checkout's own copy of a file the fold's package changes (its paths passed the package check: engine folders
      // only), for the fold's Cargo.toml check.
      checkoutFile: (p) => {
        try {
          return fs.readFileSync(path.join(dir, ...p.split('/')))
        } catch {
          return null
        }
      },
      handin: d.handin,
      trusted: async () => deps.trusted(),
      scoredUnder: async (round, now) => {
        const lock = now ?? (await lockNowOf(o, round.column))
        return lock === null ? 'nothing says what its column checked on Evani.app' : (scoredAgainstProblem(round, await scoredUnderOf(o, round), lock)?.words ?? null)
      },
      stateFile: path.join(deps.dir, 'sync', `${project.replace(/[^A-Za-z0-9._-]/g, '_')}.json`),
      notice: (words) => void deps.tell(project, { column: '', block: '', code: 'heartbeat', words: line(words, 'Evani.commons has news', 900) }).catch(() => false),
      // The owner's Reject, told to whoever sent the round (2026-11-26, the owner, relayed: "the rejection comes back to the
      // user and says ... the reason"): one notice, naming the item, the round and his reason. Nothing starts from it.
      rejected: (r, why) => void deps.tell(project, { column: ledger.column(r.column) !== null ? r.column : '', block: r.block, code: 'owner-rejected', words: line(`${rejectedWords({ round: r.n, why })}. Nothing starts by itself: Run again on the column sets up a new round as a draft, and its Go starts it with his reason at the top of its brief`, 'A round was turned down on Evani.app', 600) }).catch(() => false),
      // Every library sync (each heartbeat) ends with the reconcile pass (reconcile, below; see REPO-45). Not awaited by
      // the beat.
      beaten: () => void track(reconcile(o, d, 'sync').catch(() => undefined)),
      needColumn: (block) => void addColumn(o, d, block, 'sync'),
      // The blocks a round of the item asked for (block.needed, asked.ts): parts like the catalogue's.
      asked: (block: string) => askedOf(project).partsOf(block),
      // Every spelling of a block (blockId.ts), its canonical id first: one block is one block, whatever id it is kept under.
      forms: (block: string) => formsOf(readBlockForms(dir), block),
      // A composite's blocks as the engine links them (tree.ts: through `planned:` groupings, materials by their key),
      // when the checkout has its building-block catalogue; else the engine's status rows.
      ...(readCatalogue(dir) !== null ? { parts: (block: string) => partsOf(readCatalogue(dir) ?? { needs: {}, assets: new Set<string>(), materials: new Map<string, string>() }, block) } : {}),
      ...(deps.own ? { own: (block: string) => (deps.own as NonNullable<FlowDeps['own']>)(project, block, dir) } : {}),
      ...(deps.rewordOwn ? { reword: (block: string) => (deps.rewordOwn as NonNullable<FlowDeps['rewordOwn']>)(project, block, dir) } : {}),
      // A column nobody started has no run, so its check makes nothing. In Evani.App's own copy the picture is made and kept
      // there too (commonsFlow.ts workDirOf, generate_image's saveIn), never in the project's folder (28 Nov 2026, REPO-43).
      ...(deps.makeOwn ? { makeOwn: (block: string, stepId: string, column: string) => (ledger.column(column)?.run ? (deps.makeOwn as NonNullable<FlowDeps['makeOwn']>)(project, block, stepId, ownerRun(column)) : null) } : {}),
      ...(deps.timer ? { timer: deps.timer } : {})
    })
    // A Submit run's end is told to the orchestrator once, as a tree run's is (2026-11-24, Evani.Dev's orchestrator: "Add a
    // notice to the Evani.Dev orchestrator when a Submit run ends, the same way a tree run's end is reported"). The runs
    // that had ended already when the desk opened count as told, so a restart never tells one twice.
    const submitEnded = (c: ColumnRecord): boolean => c.run?.submit === true && (c.step === 'done' || c.blocked !== null || c.stop !== null)
    const submitTold = new Set<string>(Object.values(ledger.columns(project)).flatMap((c) => (submitEnded(c) && c.run ? [c.run.id] : [])))
    const tellSubmitEnd = (c: ColumnRecord): void => {
      if (!submitEnded(c) || c.run === null || submitTold.has(c.run.id)) return
      submitTold.add(c.run.id)
      // A block has its own one notice already (repair), when nothing holds it back.
      if (c.blocked !== null && c.blocked.notified) return
      const done = c.step === 'done' ? ledger.tail(400).filter((l) => l.column === c.column && l.type === 'step.entered' && isObj(l.data) && l.data.step === 'done').at(-1) : undefined
      const how = c.stop !== null ? `stopped${c.stop.by ? ` by ${c.stop.by}` : ''}${c.stop.why ? ` (${c.stop.why})` : ''}` : c.blocked !== null ? `blocked: ${c.blocked.words}` : line(done?.words, `round ${c.n} is finished`)
      void deps.tell(project, { column: c.column, block: c.block, code: 'submit', words: line(`Submit finished: ${how}`, 'Submit finished', 380) }).catch(() => false)
    }
    // A run built on this PC's own copy over an adopt conflict (sync.ts OverLive) that ended without a round beating the
    // live version: the live version is taken over that copy, once per run. The runs that had ended already when the desk
    // opened count as done, so a restart never takes it twice.
    const runEnded = (c: ColumnRecord): boolean => c.run !== null && c.step === 'done'
    const liveTaken = new Set<string>(Object.values(ledger.columns(project)).flatMap((c) => (runEnded(c) && c.run ? [c.run.id] : [])))
    const takeLiveAfter = (c: ColumnRecord): void => {
      if (!runEnded(c) || c.run === null || liveTaken.has(c.run.id) || c.blocked !== null || c.stop !== null || isCodeBlock(c.block)) return
      liveTaken.add(c.run.id)
      // The gate as it is the moment the run ended (a tree's or a Submit's pass ends right after): under Hold all, or the
      // column's stop, nothing is taken; the next run on this block builds on its own copy again.
      if (gate.closed(c.column) !== null) return
      void track(takeLiveNow(o, d, c).catch(() => undefined))
    }
    d.runner = openRunner({
      project,
      ledger,
      gate,
      // A hand-in still being checked in the background counts as a command of its column (the idle rule, Submit's
      // "already at work", Remove column).
      busy: (column) => handinBusy(column),
      researchRefused: (step) => researchRefusedSteps.has(step),
      lastRefusal: (step) => lastRefused.get(step) ?? null,
      roomWait: (column, role) => roomWaitOf(project, ledger.column(column), role),
      now,
      modules: {
        checkOnline: (e) => checkFor(o, d, e),
        ensure: (e) => ensure(o, d, e),
        fold: (e) => foldFor(o, d, e),
        pack: async (e) => authorBack(o, e, await d.handin.pack(e.round)),
        send: (e) => d.handin.send(e.round),
        schedule: (e) => d.repair.schedule(e),
        // A block whose root-cause repair did not fix its cause (or whose cause is Evani.App's own): its one notice carries
        // the owner's error report, once per repair (only for the block the repair was for: its newest block line).
        notify: (e) => {
          const c = ledger.column(e.column)
          const n = ledger.notice(e.column)
          if (c !== null && c.root?.last && c.root.last.outcome !== 'capped' && (n === null || Date.parse(c.root.last.at) >= Date.parse(n.blocked_at))) d.root.report(c)
          return d.repair.notify(e)
        },
        rootRepair: (e) => d.root.start(e)
      },
      onChange: (column) => {
        d.repair.changed()
        // A column that finished its run lets go of its block.
        const c = ledger.column(column)
        // First, while a pass of the run (a tree's, a Submit's) still stands.
        if (c !== null) takeLiveAfter(c)
        if (c !== null && c.step === 'done' && ledger.block(c.block)?.claim?.column === column) void track(d.sync.release(c.block).catch(() => false))
        // The owner's Submit let this column go on under Hold all: when its round is finished (or it is blocked or
        // stopped), its pass ends and Hold all holds it again like every other column.
        if (c !== null && gate.passed(column) && c.run?.submit === true && (c.step === 'done' || c.blocked !== null || c.stop !== null)) {
          void track(gate.unpass(column, 'machine', 'its Submit is finished', iso()).then(() => deps.changed(project)).catch(() => undefined))
        }
        // The orchestrator's Go on the owner's own words (a mechanic column, tab 1.5.138) let it go on under Hold all for
        // its run: when the run is over, its pass ends too. (A tree run ends its own passes.)
        if (c !== null && gate.passed(column) && c.run !== null && c.run.submit !== true && !d.tree.owns(column, c.run.id) && (c.step === 'done' || c.blocked !== null || c.stop !== null)) {
          void track(gate.unpass(column, 'machine', 'its run on the owner’s words is finished', iso()).then(() => deps.changed(project)).catch(() => undefined))
        }
        if (c !== null) tellSubmitEnd(c)
        // A finished column whose round is trusted and beats Evani.app is sent by itself (autoSubmitSweep, REPO-09).
        if (c !== null && c.step === 'done') void autoSubmitSweep(o, d)
        // A tree run moves on when its block at work has finished its rounds.
        void track(d.tree.step().catch(() => undefined))
        deps.changed(project)
      }
    })
    // The idle rule's own look at a seat that the record has at work (repair.ts): asked at most once in 5 minutes a column.
    const settledAt = new Map<string, number>()
    const settle = async (column: string): Promise<void> => {
      const last = settledAt.get(column) ?? -Infinity
      if (now() - last < SETTLE_GAP_MS) return
      settledAt.set(column, now())
      const c = ledger.column(column)
      if (c !== null) await settleSeats(o, d, c, true)
    }
    // A seat still "starting" with nobody at work, also one from before a restart or an update (runner.ts unstick): its
    // start is asked once more, or failed as a try with its reason, 5 minutes after its step began; never left silent.
    d.repair = openRepair({ project, ledger, gate, now, post: (column, e) => d.runner.post(column, e), tell: (n) => deps.tell(project, n), again: (e) => d.runner.apply(e), settle, unstick: (column) => d.runner.unstick(column), ...(deps.timer ? { timer: deps.timer } : {}) })
    d.tree = openTreeRun({
      project,
      file: treeFileOf(deps.dir, project),
      ledger,
      gate,
      now,
      ...(deps.random ? { random: deps.random } : {}),
      addColumn: async (block, by) => {
        const a = await addColumn(o, d, block, by)
        return a.ok ? { ok: true, column: String(a.column) } : a
      },
      post: (column, e, opts) => d.runner.post(column, e, opts),
      canonical: (block: string) => canonicalBlock(readBlockForms(dir), block),
      ...(deps.ownerAsked ? { ownerAsked: (words: string, from?: string) => (deps.ownerAsked as NonNullable<FlowDeps['ownerAsked']>)(whereSaid(from ?? project, project), words, 'tree') } : {}),
      ...(deps.ownerHeld ? { ownerHeld: (after: number, from?: string) => (deps.ownerHeld as NonNullable<FlowDeps['ownerHeld']>)(whereSaid(from ?? project, project), 'tree', after) } : {}),
      changed: () => deps.changed(project),
      tell: (words) => void deps.tell(project, { column: '', block: '', code: 'tree', words }).catch(() => false),
      ...(deps.timer ? { timer: deps.timer } : {})
    })
    o.desks.set(project, d)
    // A Start again or Put back the app's closing cut short is finished or undone by what the log says (startAgain.ts),
    // before anything else of the project looks at the block's files or reference.
    await startAgainRecover(o, d)
    // A lock to put back (makeReference.ts LOCK_RESTORES) is put back before anything of the project carries on.
    await restoreLocks(o, d)
    // The owner's Start again orders (startAgain.ts START_AGAIN_ORDERS), once each, in the blocks' home.
    await startAgainOrders(o, d)
    // A column blocked only because its starts were refused for credit, before such a refusal was a wait, waits for credit
    // now instead (once, when the desk opens): it starts by itself after the reset, never past the limit, never under Hold all.
    await creditUnblock(d, ledger)
    // Every round left with no final result is decided, or taken back into the fix cycle (4 Dec 2026, decideSweep).
    await decideSweep(o, d).catch(() => undefined)
    // What was under way when the app closed is asked for again (each module looks for its own proof first); under
    // Hold all nothing of it starts.
    await d.runner.recover()
    // A repair helper whose turn ended while Evani.App was closed: its answer was never seen, so the repair ends found
    // nothing (it then needs the owner, with its error report); one still at work is left to finish.
    for (const c of Object.values(ledger.columns(project))) {
      if (!c.root?.active || c.root.active.state !== 'working') continue
      void track(
        d.root
          .settle(c.column)
          .then((r) => (r === null ? undefined : d.runner.post(r.column, { type: 'repair.ended', id: r.id, outcome: r.answer.outcome, cause: r.answer.cause, words: r.answer.did, ...('silent' in r.answer && r.answer.silent === true ? { counted: false as const } : {}) }, { who: 'starter' })))
          .catch(() => undefined)
      )
    }
    // Hand-ins saved before this start and still not checked (3 Dec 2026: one the start-up pass never got to stayed "being
    // checked" for good, its column counted as running): every desk that opens starts those not started yet.
    if (deps.flow() === 'new') void track(resumeHandins().catch(() => undefined))
    // Tab 1.5.190: the columns that came in with no models (a scene's parts, before there was a default) get the owner's
    // default for new columns now, once each; a column with his own pick keeps it (fillDefaults).
    void track(fillDefaults(o, d).catch(() => undefined))
    d.repair.start()
    // One heartbeat per checkout, and the PC's is the blocks' home's: a desk in Evani.App's own copy compares and folds
    // nothing PC-wide while the home has one, or another desk in that copy beats already (claims and waiting rounds still
    // run). Its own runs fold, pack and send their rounds as everywhere.
    d.beats = !managed || (homeOf() === null && ![...o.desks.values()].some((x) => x !== null && x !== d && x.managed && x.beats))
    d.sync.start(d.beats ? undefined : { beat: false })
    if (managed && deps.managed) void track(deps.managed.refresh(() => copyIdle(o)).then(() => undefined, () => undefined))
    // A column whose run ended blocked on taking the live version before TOOL-39 (the owner's decision then) is looked
    // at once more: when the engine now shows that taking live would break something, this PC's copy is kept and the
    // block lifted. Never under Hold all or the column's stop, and never taking live over the copy.
    for (const c of Object.values(ledger.columns(project))) {
      if (runEnded(c) && c.blocked !== null && (TAKE_LIVE_BLOCKS as readonly string[]).includes(c.blocked.code) && c.stop === null && !isCodeBlock(c.block) && gate.closed(c.column) === null) void track(keepAfterOpen(o, d, c).catch(() => undefined))
    }
    // A review recorded while Evani.App could not read its reviewer's session (its model "", never attested) is read again
    // from Evani.App's own record, once the desk opens (reattestAfterOpen).
    // Then (3 Dec 2026, Evani.Dev columns 174, 177, 180; Bible REPO-09) a finished column whose round is trusted and beats
    // Evani.app, the ones read again just now among them, gets its Submit by itself (autoSubmitSweep), once per round.
    // Both are the reconcile pass, which also runs after every library sync and every tab start (4 Dec 2026).
    void track(reconcile(o, d, 'open').catch(() => undefined))
    // A tree run that was going when the app closed carries on from its block at work.
    void track(d.tree.step().catch(() => undefined))
    return d
  }

  // ---- The Tree is everyone's; the Workshop is each project's own (Bible REPO-43: the owner's words of 24 Nov 2026). ----
  // - A project's Workshop is its own desk: its own columns ("<project>:<n>"), its helpers started in its own folder, its
  //   engine commands and commits there. A project whose folder does not hold the blocks' code (no Evani.commons
  //   catalogue: deskOf) has no columns, and it never shows or drives another project's.
  // - The Tree (the catalogue, every block's state and scores, the live versions, the tree run) is the same from every
  //   project. A tree run asked from any project runs on the tree's desk: the blocks' home (the engine checkout where the
  //   code lives, so its columns are in the home's Workshop), else the calling project's own desk when it has one.
  // - One project works on a block at a time (the owner, 14 Nov 2026; REPO-43): a block another project's Workshop holds
  //   gets no second column here (addColumn). Taking or copying a block into a game is a copy: no column.
  const homeOf = (): string | null => {
    try {
      const home = deps.home?.() ?? null
      return typeof home === 'string' && home !== '' ? home : null
    } catch {
      return null
    }
  }
  // Nothing works in Evani.App's own copy now (no column of a desk there is at a working step): its main branch may move.
  const copyIdle = (o: Open): boolean => ![...o.desks.values()].some((x) => x?.managed && Object.values(o.ledger.columns(x.project)).some((c) => (WORK_STEPS as readonly string[]).includes(c.step)))
  // Can this project's Workshop work on blocks: does its folder hold the blocks' code (deskOf's own test)?
  // Or (28 Nov 2026, REPO-43) it works in Evani.App's own copy: it has a column of its own that isn't a dormant migrated one.
  const worksOn = (project: string): boolean => {
    const dir = deps.projectDir(project)
    if (dir !== null && fs.existsSync(path.join(dir, 'catalog', 'procedural'))) return true
    return deps.managed !== undefined && Object.values(o0()?.ledger.columns(project) ?? {}).some((c) => !dormantMigrated(c))
  }
  // A column the migration brought over from an old board and nobody ever started (stopped "migrated", no run, no round):
  // it never held its block and never makes its project use Evani.App's own copy (the starter boards' cones and spheres).
  const dormantMigrated = (c: ColumnRecord): boolean => c.run === null && c.n === 0 && c.round === null && c.stop !== null && /^migrated/.test(c.stop.why ?? '')
  // Does this project use Evani.App's own copy of the blocks' code: a draft, or a column that isn't a dormant migrated one?
  async function usesAppCopy(o: Open, project: string): Promise<boolean> {
    if (Object.values(o.ledger.columns(project)).some((c) => !dormantMigrated(c))) return true
    try {
      return (await draftsOf(project)).list().length > 0
    } catch {
      return false
    }
  }
  // Finished: its run is over and nothing of it waits for the owner's approval (it has left the Workshop's row for the
  // Done log, view/cards.js CF.finishedOf).
  const finishedCol = (o: Open, c: ColumnRecord): boolean => c.step === 'done' && c.stop === null && c.blocked === null && !Object.values(o.ledger.rounds(c.block)).some((r) => r.column === c.column && r.send?.state === 'held')
  // One item, one place (the owner, 28 Nov 2026; REPO-43): a column holds its block for the whole PC while it is in its
  // project's Workshop row (at work, queued, waiting, stopped, blocked or handed in), in a Workshop that can work on blocks.
  // A finished column (the Done log), a removed one and a dormant migrated one hold nothing.
  const holdsBlock = (o: Open, c: ColumnRecord): boolean => !dormantMigrated(c) && !finishedCol(o, c) && worksOn(projectOf(c.column))
  // Adding an item another project works on creates nothing: the answer says where, and the window goes there (see REPO-43).
  function elsewhereNo(o: Open, held: ColumnRecord, block: string): FlowNo & { go_to: { project: string; project_name: string; column: string } } {
    const p = projectOf(held.column)
    const id = `f-${now().toString(36)}`
    o.focus.set(p, { column: held.column, id, until: now() + 60_000 })
    deps.changed(p)
    const name = nameOf(p)
    return { ok: false, code: 'elsewhere', words: line(`${name} is already working on ${block} (its column ${numberOf(held.column)}), so nothing was added here: one item is worked on in one place. Taking you to ${name}’s Workshop`, 'Already worked on elsewhere', 380), go_to: { project: p, project_name: name, column: held.column } }
  }
  const nameOf = (project: string): string => {
    let name: string | null = null
    try {
      name = deps.projectName?.(project) ?? null
    } catch {
      name = null
    }
    return line(name, project, 80)
  }
  // The desk a tree run asked from `project` runs on: the blocks' home, else the project's own.
  async function treeDeskOf(o: Open, project: string): Promise<Desk | FlowNo> {
    const home = homeOf()
    if (home !== null && home !== project) {
      const h = await deskOf(o, home)
      if (!('ok' in h)) return h
    }
    const d = await deskOf(o, project)
    if ('ok' in d && d.code === 'not-an-engine-checkout') return no('not-an-engine-checkout', 'No project on this PC holds the Evani.commons blocks’ code (an Evani.Dev engine checkout), so a tree run has nowhere to run')
    return d
  }
  // Why a project with no Workshop of its own changes nothing there, in plain words.
  const noWorkshop = (project: string): FlowNo => {
    const home = homeOf()
    return no('not-an-engine-checkout', `This project’s Workshop has no columns: its folder does not hold the Evani.commons blocks’ code${home !== null && home !== project ? `. They are worked on in ${nameOf(home)}’s Workshop; from here the Tree’s tree run reaches them` : ''}. Nothing was changed`)
  }
  // The one route from a project with no Workshop of its own into the home's (kept from 2026-11-24, when the owner's
  // "Ok make all blocks you need to …" was typed in Evani.App's chat while the blocks run in Evani.Dev): the
  // orchestrator's Submit, or its Go of a mechanic column, naming a column of the blocks' home, with the owner's own words
  // in `why`. They count only as Evani.App finds them in his own messages, in this project's chat or the home's
  // (ownerWordsIn, the same strict check as the home's own calls). Nothing else from such a project reaches the home.
  async function ownerRouteOf(o: Open, project: string, type: FlowCommand, raw: Record<string, unknown>, by: string): Promise<Desk | FlowNo> {
    const home = homeOf()
    const column = typeof raw.column === 'string' ? raw.column : ''
    if (home === null || home === project || (type !== 'submit' && type !== 'go') || !COLUMN_ID_RE.test(column) || projectOf(column) !== home) return noWorkshop(project)
    if (by !== 'orchestrator') return no('not-the-owner', `Column ${numberOf(column)} is in ${nameOf(home)}’s Workshop: from this project only the orchestrator reaches it, with the owner’s own words. Nothing was changed`)
    if (typeof raw.why !== 'string' || raw.why.trim() === '') return no('not-the-owner', `Column ${numberOf(column)} is in ${nameOf(home)}’s Workshop: from this project the orchestrator’s ${type === 'go' ? 'Go' : 'Submit'} needs the owner’s own words in why. Nothing was changed`)
    const h = await deskOf(o, home)
    return 'ok' in h ? no(h.code, `The blocks’ home, ${nameOf(home)}, cannot be used: ${h.words}`) : h
  }

  // ---- Lines of the log (the newest first), also when they scrolled out of the kept tail. ----
  // ---- The fold, and a conflict that Evani.App's own import caused (24 Nov 2026, column 90). ----
  // The heartbeat folds a live version of a block into the checkout (`imported`), and another column's round is folded
  // (`folded`), while a round is being built: when that is why the round no longer merges, the same round goes back to
  // its author as a new try of its build (IMPORT_CONFLICT: never a new round, never a try), up to MAX_REMERGES times;
  // after that, or when only someone else's commits moved the main branch, it is a plain merge conflict as before.
  //
  // That the main branch moved past the round's base is never a reason by itself (4 Dec 2026, Evani.Dev columns 184, 216,
  // 227): the engine's fold merges the round onto the main branch as it is at the fold, runs the project's check on that
  // merge and lands it only if both pass; a move while it runs is its `main-moved` wait, and it folds again. Only a real
  // clash (`merge-conflict`: files changed on both sides, which it names) sends the round back. A round merged again
  // already is folded ahead of the commands only waiting in the engine's lane (CommandFor `first`), so other columns'
  // folds queued after its merge do not land first and make it clash again.
  async function foldFor(o: Open, d: Desk, e: HandinEffect): Promise<StepOutcome> {
    const held = await inMainFold(o, d, e.round)
    if (held !== null) return held
    const before = o.ledger.round(e.round)
    const first = before !== null && before.fold === null && remergesOf(o, before) > 0
    const out = await d.handin.fold(e.round, (await foldFromOf(o, e.round)) ?? undefined, first ? { first: true } : undefined)
    if (!('refused' in out)) return out
    if (out.refused.code !== MERGE_CONFLICT) return authorBack(o, e, out)
    const round = o.ledger.round(e.round)
    if (round === null || round.build === null) return out
    const attempt = await buildAgainOf(o, round)
    // 4 Dec 2026 (columns 165, 198, 219): any other conflict goes back to the round's own author too, as an automatic fix of
    // the machine (commonsMachine.ts onFailed, MAX_FIXES of them): never "could not be folded" on the run's last round.
    if (remergesOf(o, round) >= MAX_REMERGES || !(await ownMoved(o, d, round))) return { ...out, refused: { ...out.refused, attempt } }
    // The clash as the engine names it (Evani.Dev c3b341226): its files, and whether only the shared registration lines clash.
    const clash = { ...(out.refused.files !== undefined && out.refused.files.length > 0 ? { files: out.refused.files } : {}), ...(out.refused.one_time_merge === true ? { one_time_merge: true } : {}) }
    return { refused: { code: IMPORT_CONFLICT, words: out.refused.words, final: false, attempt, ...clash } }
  }
  // How many times this round went back to its author to merge the main branch in.
  const remergesOf = (o: Open, round: RoundRecord): number => o.ledger.tail(1000).filter((l) => l.column === round.column && l.round === round.round && l.type === 'step.failed' && l.data.merge_again === true).length
  // The try a round's build takes when its work goes back to its author: one more than its last build's.
  async function buildAgainOf(o: Open, round: RoundRecord): Promise<number> {
    const lastBuild = await findLine(o, (l) => l.column === round.column && l.round === round.round && readStepId(l.step_id)?.step === 'build')
    return Math.min(99, Math.max(1, (lastBuild === null ? 1 : (readStepId(lastBuild.step_id)?.attempt ?? 1))) + 1)
  }
  // S1 (Evani.Dev engine c3b341226, 4 Dec 2026): a fold's or a pack's refusal the round's own author can clear says `next:
  // 'author'` (a failed check with the main branch merged in, missing close-up evidence): it names the try the round's build
  // takes again, so the machine sends the same round back to its author (commonsMachine.ts AUTHOR_CLEARS) at any round.
  async function authorBack(o: Open, e: HandinEffect, out: StepOutcome): Promise<StepOutcome> {
    if (!('refused' in out) || out.refused.next !== 'author' || !(AUTHOR_CLEARS as readonly string[]).includes(out.refused.code)) return out
    const round = o.ledger.round(e.round)
    if (round === null || round.build === null) return out
    return { ...out, refused: { ...out.refused, attempt: await buildAgainOf(o, round) } }
  }
  // A packed round that was never folded and merged again since (remergedNow): its newest merge's build, which its fold
  // folds in place of the round's own commit. null: none (the round's own build is folded, as before).
  async function foldFromOf(o: Open, id: string): Promise<NonNullable<RoundRecord['build']> | null> {
    const round = o.ledger.round(id)
    if (round === null || round.build === null || round.pack === null || round.fold !== null) return null
    const proof = await findLine(o, (l) => l.column === round.column && l.type === 'step.proof' && readStepId(l.step_id)?.round === round.round && readStepId(l.step_id)?.step === 'build')
    const from = proof !== null && isObj(proof.data.remerged) && isObj(proof.data.fold_from) ? (proof.data.fold_from as unknown as NonNullable<RoundRecord['build']>) : null
    if (from === null || !COMMIT_RE.test(String(from.commit)) || from.picture_sha256 !== round.build.picture_sha256 || !(from.preflight?.ok === true)) return null
    return roundProblem({ ...round, build: from, pack: null, send: null }) === null ? from : null
  }
  // ---- Already live (2026-11-24, column 71) ----
  // Is the main branch's version of the block, as the engine's own index lists it, the version live on Evani.app?
  async function liveInMain(d: Desk, block: string, live: string): Promise<boolean> {
    const a = await d.engine.commons(['status'])
    if (!a.ok || !Array.isArray(a.proof.blocks)) return false
    return (a.proof.blocks as unknown[]).some((r) => isObj(r) && r.block === block && r.version === live)
  }
  // Why a round of this flow has nothing to send because its work is live already, or null: the main branch holds every
  // file it changed byte for byte, and the main branch's version of the block is the one live on Evani.app. Asked only of
  // a round that was never folded or sent.
  async function alreadyLiveWhy(d: Desk, round: RoundRecord, live: string): Promise<string | null> {
    if (round.build === null || round.fold !== null || round.send !== null || !d.repo.head) return null
    const head = await d.repo.head().catch(() => null)
    if (head === null || !COMMIT_RE.test(head)) return null
    const differ = await d.repo.files(round.build.commit, head).catch(() => null)
    const mine = Object.keys(round.build.files)
    if (differ === null || mine.length === 0 || mine.some((f) => Object.hasOwn(differ, f))) return null
    if (!(await liveInMain(d, round.block, live))) return null
    return `the main branch holds its work byte for byte, and that is the version live on Evani.app (${live})`
  }

  // A missed hand-in (2026-11-24, column 77): a kept old round whose work the main branch holds already (its build proof
  // says `adopted.in_main`) is not folded again: there is nothing to merge, and the engine's fold would find no change.
  // Its fold is recorded as the main branch's commit that holds it, once its trusted verdict lets it be handed in.
  async function inMainFold(o: Open, d: Desk, id: string): Promise<StepOutcome | null> {
    const round = o.ledger.round(id)
    if (round === null || round.build === null || round.fold !== null || !handInOk(round.verdict)) return null
    const built = await builtLine(o, round.round)
    if (built === null || !isObj(built.data.adopted) || built.data.adopted.in_main !== true) return null
    const head = d.repo.head ? await d.repo.head().catch(() => null) : null
    const tip = head !== null && COMMIT_RE.test(head) ? head : round.base.commit
    if (!(await d.repo.ancestor(round.build.commit, tip).catch(() => false))) return null
    // Recorded as folded only under the one check every step from the settle to the send asks (the sixth safety review, N1):
    // scores not given under this run's lock are held back here too, with the same plain line, nothing recorded.
    const held = await scoredUnderProblem(o, round)
    if (held !== null) return held.out
    return { done: { commit: tip, version: null, main: null, merged: false, in_main: true }, records: { round: { ...structuredClone(round), fold: { commit: tip, at: iso() } } } }
  }
  // Did Evani.App itself move the main branch under this round: a live version it folded in, or another round it folded,
  // that is not in the commit the round was built on?
  async function ownMoved(o: Open, d: Desk, round: RoundRecord): Promise<boolean> {
    const base = (round.build as NonNullable<RoundRecord['build']>).merge_base
    const own = new Set<string>()
    for (const l of o.ledger.tail(1000)) if (l.type === 'imported' && typeof l.data.commit === 'string' && COMMIT_RE.test(l.data.commit)) own.add(l.data.commit)
    for (const b of Object.values(o.ledger.blocks())) if (b.block !== round.block && b.local !== null && COMMIT_RE.test(b.local.commit)) own.add(b.local.commit)
    for (const r of Object.values(o.ledger.rounds())) if (r.round !== round.round && r.fold !== null) own.add(r.fold.commit)
    for (const x of own) if ((await d.repo.commit(x)) && !(await d.repo.ancestor(x, base))) return true
    return false
  }

  // Is this build step the same round's merge again? Its conflict's words, or null. It is when the round's newest
  // "merge again" (a fold conflict Evani.App's own import caused) is newer than the round's newest build proof: so the
  // same build asked again (an idle resume, the owner's Retry, Hold all lifted, a wait over: each writes a step.entered
  // line of its own, without the `remerge` mark) is still the merge again, never taken for a re-shoot (column 84, 25 Nov
  // 2026: its author held its merge while the step could be asked again).
  async function remergeOf(o: Open, c: ColumnRecord, step_id: string): Promise<string | null> {
    const l = await remergeLineOf(o, c, step_id)
    return l === null ? null : line(l.words, '', 300)
  }
  // The same, as its line: its words, and the files of the clash the fold named (data.files, data.one_time_merge).
  async function remergeLineOf(o: Open, c: ColumnRecord, step_id: string): Promise<EventRecord | null> {
    const id = readStepId(step_id)
    if (id === null || id.step !== 'build' || id.round === null || id.round !== c.round) return null
    const newest = await findLine(o, (l) => {
      if (l.column !== c.column) return false
      if (l.type === 'step.failed') return l.round === c.round && l.data.merge_again === true
      if (l.type !== 'step.proof') return false
      const x = readStepId(l.step_id)
      return x !== null && x.round === c.round && x.step === 'build'
    })
    if (newest === null || newest.type !== 'step.failed') return null
    return newest
  }

  // The newest line that fits: from the ledger's tail, else from the whole log. The whole log is read without the
  // records its lines carried (as the tail shows them) and shared with every other look at once (ledger.ts readLog;
  // the 7 Dec 2026 out-of-memory crashes), so a line found there is copied before it is handed out.
  function newestInTail(o: Open, fits: (e: EventRecord) => boolean): { line: EventRecord | null; whole: boolean } {
    const tail = o.ledger.tail(1000)
    for (let i = tail.length - 1; i >= 0; i--) if (fits(tail[i])) return { line: tail[i], whole: true }
    return { line: null, whole: tail.length < 1000 }
  }
  const wholeLog = async (): Promise<EventRecord[]> => (await readLog(deps.dir, { records: false })).events
  async function findLine(o: Open, fits: (e: EventRecord) => boolean): Promise<EventRecord | null> {
    const near = newestInTail(o, fits)
    if (near.line !== null || near.whole) return near.line
    const all = await wholeLog()
    for (let i = all.length - 1; i >= 0; i--) if (fits(all[i])) return structuredClone(all[i])
    return null
  }
  // Was this step (a round's build, or its review) asked for before, with no proof of it since? The log says: an entry of
  // the same step of the same round under a lower try number (a retry, an idle resume, the owner's Retry) that is newer
  // than the round's last proof of that step. So a Submit's re-score, which follows the round's recorded review, starts
  // afresh, and only its own later tries count.
  async function triedBefore(o: Open, c: ColumnRecord, step_id: string): Promise<boolean> {
    const id = readStepId(step_id)
    if (id === null || id.round === null || (id.step !== 'build' && id.step !== 'review')) return false
    const newest = await findLine(o, (l) => {
      if (l.column !== c.column) return false
      const x = readStepId(l.step_id)
      if (x === null || x.round !== id.round || x.step !== id.step) return false
      return l.type === 'step.proof' || l.type === 'review.recorded' || (l.type === 'step.entered' && x.attempt < id.attempt)
    })
    return newest !== null && newest.type === 'step.entered'
  }
  async function anyFile(folder: string, names: string[]): Promise<boolean> {
    for (const name of names) {
      try {
        if ((await fs.promises.stat(path.join(folder, name))).isFile()) return true
      } catch {
        // not there
      }
    }
    return false
  }
  // The online check's answer of the column's run.
  // The owner's own note for the column's run (tab 1.5.180): the one its run.started line keeps, written only from his own
  // Go on his Run again draft (the machine's onGo refuses any other). null: none.
  async function ownerNoteOf(o: Open, c: ColumnRecord): Promise<{ text: string; at: string } | null> {
    if (c.run === null) return null
    const run = c.run.id
    const e = await findLine(o, (l) => l.type === 'run.started' && l.column === c.column && isObj(l.data) && l.data.run === run)
    const n = e !== null && isObj(e.data) && isObj(e.data.owner_note) ? e.data.owner_note : null
    if (n === null || e?.data.started_by !== 'owner' || typeof n.at !== 'string') return null
    const text = ownerNoteText(n.text)
    return text === null || text === '' ? null : { text, at: n.at }
  }
  async function checkOf(o: Open, c: ColumnRecord): Promise<Check | null> {
    if (c.run === null) return null
    const run = c.run.id
    const fits = (l: EventRecord): boolean => l.type === 'step.proof' && l.column === c.column && (() => { const id = readStepId(l.step_id); return id !== null && id.step === 'check_online' && id.run === run })()
    // The column's newest online check over the whole log is kept in memory (ledger.ts checkProof): when it is this
    // run's, it is the newest line that fits, and the log is not read (a desk opening asks this of every column at once).
    const kept = typeof o.ledger.checkProof === 'function' ? o.ledger.checkProof(c.column) : null
    const e = kept !== null && fits(kept) ? kept : await findLine(o, fits)
    if (e === null) return null
    const d = e.data
    const base = d.base
    if (!isObj(base) || typeof base.commit !== 'string' || !COMMIT_RE.test(base.commit) || typeof d.reference_sha256 !== 'string' || typeof d.prompt_sha256 !== 'string' || !Number.isInteger(d.prompt_version)) return null
    return {
      at: e.at,
      seq: e.seq,
      base: { kind: base.kind as RoundRecord['base']['kind'], version: typeof base.version === 'string' ? base.version : null, commit: base.commit },
      base_score: isObj(d.base_score) ? (d.base_score as ScoreRecord) : null,
      reference_sha256: d.reference_sha256,
      prompt_id: typeof d.prompt_id === 'string' ? d.prompt_id : `${c.block}/prompt`,
      prompt_version: d.prompt_version as number,
      prompt_sha256: d.prompt_sha256,
      first: d.first === true,
      blocks: Array.isArray(d.blocks) ? (d.blocks as unknown[]).filter((b): b is BlockVersionRef => isObj(b) && typeof b.block === 'string' && typeof b.version === 'string').map((b) => ({ block: b.block, version: b.version })) : [],
      adopt: isObj(d.submit) ? checkAdoptOf(d.submit.adopt) : null,
      over_live: isObj(d.over_live) && typeof d.over_live.version === 'string' && /^[0-9a-f]{12}$/.test(d.over_live.version) ? { version: d.over_live.version, files: Array.isArray(d.over_live.files) ? (d.over_live.files as unknown[]).filter((f): f is string => typeof f === 'string').slice(0, 20) : [] } : null
    }
  }
  // What the column's next round starts from: the run's online check, or a round of this run that was handed in since.
  // A round the owner turned down on Evani.app is never the bar (the send rule, sync.ts rivalOf; checkOnline: "nothing is live,
  // and the turned-down round is the only code this PC has: nothing stands as the bar (a first version)"). A run's online
  // check made before his Reject reached this PC still holds that round's score as its bar (27 Nov 2026, column 143: the
  // Submit's check at 19:32 took round 5's 59 as the bar; the heartbeat read his Reject of round 5 at 19:52). The bar is then
  // what the check would give now: what is live (the block's record), or nothing, a first version at any score.
  const turnedDownVersion = (o: Open, block: string, version: string | null): boolean =>
    version !== null && Object.values(o.ledger.rounds(block)).some((r) => r.pack !== null && r.pack.version === version && ownerRejection(r.send) !== null)
  const checkBar = (o: Open, c: ColumnRecord, check: Check): ScoreRecord | null =>
    check.base_score !== null && check.base.kind === 'local' && turnedDownVersion(o, c.block, check.base.version) ? (o.ledger.block(c.block)?.live?.score ?? null) : check.base_score
  function baseOf(o: Open, c: ColumnRecord, check: Check): { base: RoundRecord['base']; score: ScoreRecord | null } {
    let best: RoundRecord | null = null
    for (const r of Object.values(o.ledger.rounds(c.block))) {
      if (r.column !== c.column || r.round === c.round || r.build === null || r.review === null || r.pack === null) continue
      if (!(r.verdict?.trusted && r.verdict.beats_base) || r.review.at <= check.at || ownerRejection(r.send) !== null) continue
      if (best === null || r.n > best.n) best = r
    }
    if (best === null || best.build === null || best.review === null || best.pack === null) return { base: check.base, score: checkBar(o, c, check) }
    const v = best.review
    return {
      base: { kind: 'local', version: best.pack.version, commit: best.fold?.commit ?? best.build.commit },
      score: { ...(v.total !== undefined ? { total: v.total } : {}), ...(v.stars !== undefined ? { stars: v.stars } : {}), ...(v.cats !== undefined ? { cats: { ...v.cats } } : {}) }
    }
  }
  // ---- A composite's build that links other versions of its blocks than its run's online check found ----
  // 28 Nov 2026, Evani.Dev column 145 (Oceans, built from Wave foam): the run's one online check (08:05Z) found Wave foam
  // at round 12; Wave foam's round 13 was folded into the main copy at 09:39Z and Oceans round 2's fold carried it into
  // round 3's base, so round 3 linked round 13, which the owner then turned down (round 12 went live). Its hand-in was
  // refused "blocks-mismatch" naming only the check's list, and nothing put the main copy right. Now every block that
  // differs is named plainly (the version this build links, the one the check found, and what each is), and a linked
  // round the owner turned down is put right by the tab: the live version is put back over it in the main copy (sync
  // putBack: a new commit, the replaced copy kept and logged on this column), and the author builds again from the main
  // branch ('blocks-put-back': the step is tried again). Anything else is refused, saying what it waits for. A build is
  // never taken with other blocks than its run's check found (the check stays the one source of what it is built from).
  const plainBlock = (block: string): string => {
    const asset = block.split('@')[0].replace(/-/g, ' ')
    return `${asset.charAt(0).toUpperCase()}${asset.slice(1)} (${block})`
  }
  function versionOf(o: Open, canon: (b: string) => string, block: string, version: string): { words: string; down: boolean; round: number | null } {
    const r = Object.values(o.ledger.rounds()).filter((x) => canon(x.block) === canon(block) && x.pack?.version === version).sort((a, b) => b.n - a.n)[0]
    const records = [block, canon(block)].map((b) => o.ledger.block(b))
    const live = records.some((x) => x?.live?.version === version)
    if (r === undefined) return { words: live ? `the version live on Evani.app (${version})` : `version ${version}`, down: false, round: null }
    // A round that went live and has since been replaced by a newer live version is said so (8 Dec 2026, column 150: the
    // sky's round 1 was named "live on Evani.app" a day after its round 2 replaced it).
    const replaced = !live && r.send?.state === 'live' && records.some((x) => x?.live != null)
    const what = ownerRejection(r.send) !== null ? 'which the owner turned down' : replaced ? 'live on Evani.app before, since replaced' : r.send?.state === 'live' || live ? 'live on Evani.app' : r.send?.state === 'held' ? 'waiting for the owner’s approval' : 'this PC’s own'
    return { words: `round ${r.n} (${version}), ${what}`, down: ownerRejection(r.send) !== null, round: r.n }
  }
  // ---- The blocks a composite is built from, as they are now (8 Dec 2026, Evani.Dev column 150) ----
  // Concrete roads' run checked online once, at 17:52Z on 7 Dec: the sky dome was at round 1 (aae6262d1404), live. The sky's
  // round 2 (28b492fb10d9) was folded into the main copy at 21:53Z and went live on the owner's approval at 06:50Z on 8 Dec;
  // round 5's builds (from 06:57Z) were made on that main copy and linked round 2, and every hand-in was refused
  // "blocks-mismatch ... Run again on the column makes a fresh check": a dead end no try could pass (each retry reused the
  // same check), and one REPO-47 would have sent to the engine as its fault. The run's check is a snapshot of the lock (the
  // reference, the prompt, the base, the bar): those stay the run's. The versions of the blocks it is built from are not
  // the run's to freeze: a block that has moved on, to a version that is both live on Evani.app and this PC's own copy (the
  // main copy, folded: the heartbeat's block record, live = local), is what a build is held to from then on, at each
  // author's brief and at the hand-in, and the round's record (built_from) names exactly those versions, so the reviewer
  // scores and the trust record names the very versions that were built. Nothing else moves: a version that is not live, or
  // live but not this PC's copy (kept over live, TOOL-39, or not folded yet), keeps the check's, and a build that links
  // anything but these is refused as before.
  interface MovedBlock {
    block: string
    from: string
    to: string
    commit: string
  }
  function blocksNow(o: Open, list: BlockVersionRef[], canon: (b: string) => string): { blocks: BlockVersionRef[]; moved: MovedBlock[] } {
    const moved: MovedBlock[] = []
    const blocks = list.map((b) => {
      const rec = [b.block, canon(b.block)].map((x) => o.ledger.block(x)).find((x) => x != null) ?? null
      const live = rec?.live?.version ?? null
      const local = rec?.local ?? null
      if (live === null || local === null || local.version !== live || live === b.version || !COMMIT_RE.test(local.commit)) return b
      moved.push({ block: b.block, from: b.version, to: live, commit: local.commit })
      return { block: b.block, version: live }
    })
    return { blocks, moved }
  }
  // `stays`: nothing the author can do in this turn changes it (the part is still a turned-down round here, or both versions
  // were turned down): the column then waits with this line instead of the author being briefed again on the same base
  // (28 Nov 2026, Oceans rounds 3 and 4: built again three times on a base that still had Wave foam's round 13).
  // `now`: the blocks as they are now (blocksNow, by canonical ids): a block that moved on is held to its new version, and a
  // build that still links the version the check found is sent back to be built again from the main copy ('blocks-moved',
  // a failed try like 'blocks-put-back', never blocked: the next brief names the new version).
  async function partsMoved(o: Open, d: Desk, c: ColumnRecord, check: Check, linked: BlockVersionRef[], wanted: BlockVersionRef[], canon: (b: string) => string, now: { blocks: BlockVersionRef[]; moved: MovedBlock[] } = { blocks: wanted, moved: [] }): Promise<FlowNo & { stays?: boolean }> {
    const at = (x: BlockVersionRef[], b: string): string | null => x.find((y) => y.block === b)?.version ?? null
    const differ = [...new Set([...linked, ...now.blocks].map((b) => b.block))].filter((b) => at(linked, b) !== at(now.blocks, b))
    const when = `this run’s check (${check.at.slice(11, 16)}Z)`
    const said: string[] = []
    let putBack = 0
    let stale = 0
    let stays = false
    for (const b of differ) {
      const has = at(linked, b)
      const found = at(wanted, b)
      const mv = now.moved.find((m) => m.block === b) ?? null
      // What this build must link for the block: its version now (the one that moved on), else the check's.
      const want = at(now.blocks, b)
      if (has === null || want === null) {
        said.push(has === null ? `${plainBlock(b)} is not linked by this build, but ${when} found it at ${versionOf(o, canon, b, want as string).words}` : `${plainBlock(b)} is linked by this build, but ${when} did not find it among the blocks this one is built from`)
        continue
      }
      const h = versionOf(o, canon, b, has)
      const w = versionOf(o, canon, b, want)
      // A block that moved on: what the check found, and the version it is held to now.
      const nowWords = `${w.round !== null ? `round ${w.round} (${want})` : want} has since gone live and is in the main copy`
      const since = mv === null ? null : has === found ? `, as ${when} found; ${nowWords}` : `; ${when} found ${found !== null ? versionOf(o, canon, b, found).words : 'another version'}, and ${nowWords}`
      const lead = since !== null ? `${plainBlock(b)}: this build links ${h.words}${since}` : `${plainBlock(b)}: this build links ${h.words}; ${when} found ${w.words}`
      // The block moved on, and the main copy holds its new version: built from the main copy, the build links it.
      if (mv !== null && !h.down) {
        stale += 1
        said.push(`${lead}, so this round is built from it now`)
        continue
      }
      if (!h.down) {
        said.push(`${lead}. It changed after that check, so this round can’t be handed in under it: Run again on the column makes a fresh check`)
        continue
      }
      if (w.down) {
        stays = true
        said.push(`${lead}. Both were turned down, so this round waits until a version of it is live or its own column makes one`)
        continue
      }
      const back = await d.sync.putBack(b, c.column).catch((error): PutBack => ({ skipped: line((error as Error)?.message, 'it did not work', 160) }))
      if (('done' in back && back.done.version === want) || ('same' in back && back.same === want)) {
        putBack += 1
        said.push(`${lead}. Evani.App has put ${w.round !== null ? `round ${w.round}` : want} back into the main copy${'done' in back ? ` (commit ${back.done.commit.slice(0, 12)})` : ''}`)
      } else if ('none' in back) {
        stays = true
        said.push(`${lead}. Nothing of it is live on Evani.app, so it can’t be put back by itself: this round waits until a version of it is live`)
      } else if ('kept' in back) said.push(`${lead}. Its live version would break other work, so this PC’s copy was kept: Run again on the column makes a fresh check`)
      else if ('refused' in back) {
        stays = true
        said.push(back.refused.code === 'turned-down-clash' ? back.refused.words : `${lead}. It could not be put back by itself: ${line(back.refused.words, 'no reason was given', 160)}`)
      } else said.push(`${lead}. It is put back once Evani.app’s version is live here${'skipped' in back ? ` (${line(back.skipped, 'not now', 120)})` : ''}; call again then`)
    }
    // What to do first: a long list is cut at its end (one plain line), never the step the author takes.
    if (differ.length > 0 && putBack + stale === differ.length) return stale > 0 ? no('blocks-moved', `Merge the main branch into yours, build again from it and call again: ${said.join('. ')}. Nothing was recorded`) : no('blocks-put-back', `${said.join('. ')}: merge the main branch into yours, build again from it and call again. Nothing was recorded`)
    return { ...no('blocks-mismatch', `${said.join('. ') || `The build is made from other blocks or versions than ${when} found`}. Nothing was recorded`), ...(stays ? { stays } : {}) }
  }
  // The build proof's own line: the files the round's bundle names beside its record.
  // The references an author listed for a round (TOOL-41), as its build's proof line keeps them; null when none were listed.
  async function referencesOfRound(o: Open, round: string): Promise<Reference[] | null> {
    const l = await findLine(o, (x) => x.type === 'step.proof' && x.round === round && Array.isArray(x.data.references)).catch(() => null)
    if (l === null) return null
    const r = readReferences(JSON.stringify(l.data.references))
    return r.ok && r.list.length > 0 ? r.list : null
  }
  // The close-up evidence an author handed in for a round (TOOL-45), as its build's proof line keeps it; null when none.
  async function closeupOfRound(o: Open, round: string): Promise<CloseupKept | null> {
    const l = await findLine(o, (x) => x.type === 'step.proof' && x.round === round && typeof x.data.stats_sha256 === 'string').catch(() => null)
    return l === null ? null : readCloseupKept(l.data.closeup)
  }
  const builtLine = (o: Open, round: string): Promise<EventRecord | null> => findLine(o, (l) => l.type === 'step.proof' && l.round === round && typeof l.data.stats_sha256 === 'string')

  // ---- Research is a must in a column's first round (TOOL-41, the owner's words of 2026-11-28) ----
  // How long a round that must research waits before it looks at the internet search switch again.
  const RESEARCH_OFF_WAIT_MS = 5 * 60_000
  // Each round's references, as its newest build proof kept them: kept here as the log is read, so the card's count and a
  // brief's carry-forward never read the whole log again (the log is read in full once, then its newest lines).
  const refsSeen = new Map<string, { seq: number; list: Reference[] }>()
  let refsReadTo = -1
  let refsReading: Promise<void> | null = null
  const noteRefs = (l: EventRecord): void => {
    if (l.type !== 'step.proof' || typeof l.round !== 'string' || !Array.isArray(l.data.references)) return
    const k = refsSeen.get(l.round)
    if (k !== undefined && k.seq >= l.seq) return
    const r = readReferences(JSON.stringify(l.data.references))
    if (r.ok) refsSeen.set(l.round, { seq: l.seq, list: r.list })
  }
  // The newest lines (and the whole log once, or again when more than the tail was written since it was last read).
  function refsFromTail(o: Open): boolean {
    const tail = o.ledger.tail(1000)
    for (const l of tail) noteRefs(l)
    const top = tail.length ? tail[tail.length - 1].seq : refsReadTo
    const covered = tail.length < 1000 || (tail.length > 0 && tail[0].seq <= refsReadTo + 1)
    if (covered) refsReadTo = Math.max(refsReadTo, top)
    return covered
  }
  function refsReadAll(o: Open): Promise<void> {
    if (refsFromTail(o)) return Promise.resolve()
    if (refsReading === null) {
      refsReading = wholeLog()
        .then((events) => {
          for (const l of events) noteRefs(l)
          const last = events.length ? events[events.length - 1].seq : refsReadTo
          refsReadTo = Math.max(refsReadTo, last)
        })
        .catch(() => undefined)
        .finally(() => {
          refsReading = null
        })
    }
    return refsReading
  }
  async function referencesOfRounds(o: Open, rounds: readonly string[]): Promise<(Reference[] | null)[]> {
    if (rounds.length > 0) await refsReadAll(o)
    return rounds.map((r) => refsSeen.get(r)?.list ?? null)
  }
  // What the column's card shows of its research (TOOL-41): "Researched: N sources" and the list in plain words, joined over
  // its rounds in order. Read from what is kept; the first look reads the whole log in the background, then redraws.
  // The run's starting score, from its online check among the newest lines (for the card; the hand-in reads the check itself).
  const researchBase = (o: Open, c: ColumnRecord): ScoreRecord | null => {
    if (c.run === null) return null
    const tail = o.ledger.tail(1000)
    for (let i = tail.length - 1; i >= 0; i--) {
      const l = tail[i]
      if (l.type !== 'step.proof' || l.column !== c.column) continue
      const id = readStepId(l.step_id)
      if (id !== null && id.step === 'check_online' && id.run === c.run.id) return isObj(l.data.base_score) ? (l.data.base_score as ScoreRecord) : null
    }
    return null
  }
  // `needed`: the column's round at work owes research and has handed none in yet ("Research needed: …").
  function researchShown(o: Open, project: string, rounds: Record<string, RoundRecord>, c: ColumnRecord, base: ScoreRecord | null): { line: string; list: Reference[]; needed?: string } | { needed: string } | null {
    if (!refsFromTail(o) && refsReading === null) void refsReadAll(o).then(() => deps.changed(project))
    const mine = Object.values(rounds).filter((r) => r.column === c.column).sort((a, b) => a.n - b.n)
    const done = researchSummary(joinReferences(...mine.map((r) => refsSeen.get(r.round)?.list ?? null)))
    let needed: string | null = null
    if (deps.webCalls && c.run !== null && c.round !== null && c.step === 'build' && (o.ledger.round(c.round)?.build ?? null) === null) {
      const need = researchNeedNow(o, c, base)
      if (need.must !== null) needed = researchNeededWords(need)
    }
    if (done === null) return needed === null ? null : { needed }
    return needed === null ? done : { ...done, needed }
  }
  // Must this round of the column research, and what is on record from its earlier rounds (commonsResearch.ts researchNeedOf,
  // see TOOL-41). A run's first round is one opened since the run started with none of the column's before it in that run;
  // a round's gain is its trusted score less the trusted one before it in the run, or less the run's starting score for the
  // run's first (no trusted score: no gain). Under
  // any id the column was kept under. `base`: the run's starting score (its online check's), null when it has none. Read
  // from what is kept (referencesOfRounds reads the log first when it must).
  function researchNeedNow(o: Open, c: ColumnRecord, base: ScoreRecord | null): ResearchNeed {
    const earlier = Object.values(columnRounds(o, c)).filter((r) => r.round !== c.round && r.n < c.n).sort((x, y) => x.n - y.n)
    const runAt = c.run !== null ? roundOpenedAt(c.run.id) : null
    const inRun = runAt === null ? [] : earlier.filter((r) => (roundOpenedAt(r.round) ?? -1) >= runAt)
    const reviewed = inRun.filter((r) => r.review !== null)
    const last = reviewed[reviewed.length - 1]
    const trusted = (r: RoundRecord | undefined): number | null => (r !== undefined && r.verdict?.trusted === true ? pointsOf(r.review) : null)
    let gain: { last: number | null; before: number | null } | undefined
    if (last !== undefined) {
      const before = [...reviewed].reverse().find((r) => r.n < last.n && trusted(r) !== null)
      gain = { last: trusted(last), before: before !== undefined ? trusted(before) : pointsOf(base) }
    }
    const lastReview = [...earlier].reverse().find((r) => r.review !== null)
    const asks = lastReview?.review ? [...(lastReview.review.wrong ?? []), ...(lastReview.review.fixes ?? [])].filter((x): x is string => typeof x === 'string') : []
    return researchNeedOf({ n: Math.max(c.n, 1), firstOfRun: c.run !== null && inRun.length === 0, earlier: earlier.map((r) => refsSeen.get(r.round)?.list ?? null), asks, ...(gain !== undefined ? { gain } : {}) })
  }
  async function researchNeedFor(o: Open, c: ColumnRecord): Promise<ResearchNeed> {
    await refsReadAll(o)
    const check = await checkOf(o, c)
    return researchNeedNow(o, c, check !== null ? checkBar(o, c, check) : null)
  }
  // Web calls count for a round from when it was opened, and never from before its run started (a round carried on into a
  // new run researches again).
  const researchSince = (c: ColumnRecord): number => Math.max(roundOpenedAt(c.round) ?? 0, c.run !== null ? roundOpenedAt(c.run.id) ?? 0 : 0)
  // The brief's research part (briefs.ts BriefInput.research): must it, why, and the sources on record to carry forward.
  async function researchBriefOf(o: Open, c: ColumnRecord): Promise<{ research?: NonNullable<BriefInput['research']> }> {
    if (!deps.webCalls) return {}
    const need = await researchNeedFor(o, c)
    return { research: { must: need.must, earlier: need.earlier, ...(need.gain !== undefined ? { gain: need.gain } : {}) } }
  }
  // The hand-in's research check of a new build: the author's list held to the must, and every new source one its own session
  // really found or opened in this round (Evani.App's own record of its web calls, never the helper's word). null: it passes.
  // `kind`: 'off' when internet search was switched off since the build started and the round must research; 'no-record'
  // when the only thing wrong is that Evani.App has no readable record of the helper's web calls; null for the helper to put
  // right (researchRefused says what each does).
  async function researchRefusal(o: Open, project: string, caller: FlowCaller, c: ColumnRecord, list: Reference[] | null): Promise<{ no: FlowNo; kind: 'off' | 'no-record' | null } | null> {
    if (!deps.webCalls) return null
    const need = await researchNeedFor(o, c)
    const earlier = new Set(need.earlier.map((r) => linkKey(r.link)))
    const fresh = (list ?? []).some((r) => !earlier.has(linkKey(r.link)))
    let seen: WebSeen | { why: string } | null = null
    const read = async (): Promise<WebSeen | { why: string } | null> => {
      try {
        return await deps.webCalls!(project, caller.who, researchSince(c))
      } catch {
        return { why: 'its session could not be read' }
      }
    }
    if (fresh || need.must !== null) {
      seen = await read()
      // Research the record does not show yet (see webSettle): read it again after each wait before refusing. Never while
      // internet search is off (that refusal stands whatever the record shows).
      const off = need.must !== null && !!deps.webSearchOn && !deps.webSearchOn()
      if (deps.webSettle && !off) {
        for (let attempt = 0; researchProblem(need, list, seen) !== null && (await deps.webSettle(attempt)); attempt += 1) seen = await read()
      }
    }
    const why = researchProblem(need, list, seen)
    if (why === null) return null
    if (need.must !== null && deps.webSearchOn && !deps.webSearchOn()) return { no: no('no-research', why), kind: 'off' }
    const noRecord = seen === null || 'why' in seen
    if (noRecord && researchProblem(need, list, { calls: Number.MAX_SAFE_INTEGER, links: [], exact: false }) === null) return { no: no('no-research', why), kind: 'no-record' }
    return { no: no('no-research', why), kind: null }
  }
  // A research hand-in that the helper cannot put right is never refused for good with "call again" (the seventh safety
  // review's Q2 and Q3; TOOL-41):
  // - No readable record of the helper's web calls: once, the helper is told to call again (the record may not be written
  //   yet); the second time for the same step, the build fails as a final try with one plain line on the column, and the
  //   column waits for the owner's Go (a new run, which starts the build again). Nothing is ever taken on the helper's word.
  // - Internet search switched off while the round was built: the try fails with one plain line (not final), and its next
  //   try waits with the column's research line until the switch is on again (ensure, researchOff), then starts by itself.
  const noRecordTries = new Map<string, number>()
  // The steps whose latest hand-in was refused for its research (in memory; a step id is never used twice): the author's turn
  // that ends after it is a "no-research" try, which the column's five tries never count (commonsMachine.ts onFailed).
  const researchRefusedSteps = new Set<string>()
  const RESEARCH_NO_RECORD_WORDS = 'Research could not be confirmed: Evani.App has no record of this helper’s web visits, so the sources it lists can’t be checked and nothing was recorded. The column waits for your Go, which starts the build again'
  const RESEARCH_OFF_NOW_WORDS = 'Internet search was switched off while this round was being built, so its research can’t be done and nothing was recorded. The build waits until Allow internet search is on again in Settings (Chat & agents), then starts again by itself'
  async function researchRefused(project: string, d: Desk, caller: FlowCaller, asked: string | null, step_id: string, c: ColumnRecord, r: { no: FlowNo; kind: 'off' | 'no-record' | null }): Promise<FlowAnswer> {
    researchRefusedSteps.add(step_id)
    if (researchRefusedSteps.size > 500) for (const k of [...researchRefusedSteps].slice(0, 250)) researchRefusedSteps.delete(k)
    if (r.kind === null || asked === null || typeof caller.agent !== 'string') return r.no
    if (r.kind === 'no-record') {
      const key = `${step_id}#${caller.agent}`
      const n = (noRecordTries.get(key) ?? 0) + 1
      noRecordTries.set(key, n)
      if (n < 2) return r.no
      noRecordTries.delete(key)
    }
    const words = r.kind === 'off' ? RESEARCH_OFF_NOW_WORDS : RESEARCH_NO_RECORD_WORDS
    const p = await d.runner.post(c.column, { type: 'step.failed', step_id, hand_in: { agent: caller.agent, ask: asked }, code: r.kind === 'off' ? 'research-off' : 'no-research-record', words, final: r.kind !== 'off' }, { who: `helper:${caller.agent}` })
    if (!p.ok) return no('ledger', p.words)
    if (p.ignored !== null) return ignoredNo(p.ignored)
    deps.changed(project)
    return { ok: true, already: false, words: `Not recorded: ${words}. Its card says so. Remove any extra worktree and end your turn` }
  }
  // A round that must research waits, never starts, while internet search is switched off (never a silent skip).
  async function researchOff(o: Open, c: ColumnRecord): Promise<string | null> {
    if (!deps.webCalls || !deps.webSearchOn || deps.webSearchOn()) return null
    const need = await researchNeedFor(o, c)
    return need.must === null ? null : RESEARCH_OFF_WORDS(need)
  }

  // ---- What a round's review was scored against (the fourth safety review's P1, the fifth's R1 and R2; scoredAgainst.ts;
  // docs/evani-commons.md 5.41 and 5.43) ----
  // The online check of the run its review was recorded in: the review's own line names that run (`answered.run`). A line
  // from before runs were named is placed only when every online check its brief could have been made from (the newest
  // before the round's build, and every one between its build and its review) agrees, and agrees with what the review says
  // it was scored against. Only a review recorded at a review step counts: the cancel line of a re-score settled from the
  // record is never a scoring point (R1). null: it can't be proven, and the round is scored again before it is handed in.
  // The log is append-only, so a review's identity, once read, is kept (by its line).
  const scoredKept = new Map<string, ScoredAgainst | null>()
  // Every line that fits from `since` on (seq order), from the log's tail when that reaches back far enough, else the whole log.
  async function linesSince(o: Open, since: number, fits: (e: EventRecord) => boolean): Promise<EventRecord[]> {
    const tail = o.ledger.tail(1000)
    if (!(tail.length === 1000 && tail[0].seq > since)) return tail.filter((e) => e.seq >= since && fits(e))
    tail.length = 0
    return (await wholeLog()).filter((e) => e.seq >= since && fits(e)).map((e) => structuredClone(e))
  }
  async function scoredUnderOf(o: Open, round: RoundRecord): Promise<ScoredAgainst | null> {
    if (round.review === null) return null
    const reviewed = await findLine(o, (l) => isScoringLine(l, round))
    if (reviewed === null) return null
    const key = `${deps.dir}|${round.round}|${reviewed.seq}`
    if (scoredKept.has(key)) return scoredKept.get(key) ?? null
    const named = namedRunOf(reviewed)
    let checks: EventRecord[] = []
    if (named !== null) {
      const check = await findLine(o, (l) => isCheckLine(l, round.column) && l.seq < reviewed.seq && readStepId(l.step_id)?.run === named)
      checks = check === null ? [] : [check]
    } else {
      const built = await findLine(o, (l) => isBuildLine(l, round) && l.seq < reviewed.seq)
      const before = built === null ? null : await findLine(o, (l) => isCheckLine(l, round.column) && l.seq < built.seq)
      const between = built === null ? [] : await linesSince(o, built.seq, (l) => isCheckLine(l, round.column) && l.seq < reviewed.seq)
      checks = built === null ? [] : [...(before !== null ? [before] : []), ...between]
    }
    const was = scoredAgainstFrom(round.review, reviewed, checks)
    scoredKept.set(key, was)
    return was
  }
  // The column's lock now: its run's online check, or (a run whose check has not come yet, a column with no run) the newest
  // online check it has had; null: none at all.
  async function lockNowOf(o: Open, column: string): Promise<Lock | null> {
    const c = o.ledger.column(column)
    const runCheck = c !== null && c.run !== null ? await checkOf(o, c) : null
    if (runCheck !== null) return { reference_sha256: runCheck.reference_sha256, prompt_version: runCheck.prompt_version, prompt_sha256: runCheck.prompt_sha256 }
    const newest = await findLine(o, (l) => isCheckLine(l, column))
    return newest === null ? null : checkLockOf(newest.data)
  }
  // Why a round's scores may not go on (be folded, packed or sent) in the column's run now, or null: they can't be tied to
  // the lock they were given under, or the run's online check found another locked reference, or other words of the
  // certified prompt (REPO-09: a score counts only against the reference and prompt it was given under; the owner's Submit
  // has it scored again). The scores stand as they are; nothing of them is handed in under a lock they were not given under.
  // A column that never had an online check has nothing to compare with: its round is held back too (never guessed).
  async function scoredUnderProblem(o: Open, round: RoundRecord): Promise<{ out: StepOutcome } | null> {
    if (round.review === null || isCodeBlock(round.block)) return null
    const now1 = await lockNowOf(o, round.column)
    const bad = now1 === null ? scoredAgainstProblem(round, null, { reference_sha256: '', prompt_version: 0, prompt_sha256: '' }) : scoredAgainstProblem(round, await scoredUnderOf(o, round), now1)
    if (bad === null) return null
    return { out: { refused: { code: bad.code, words: line(`${bad.words}. The owner’s Submit has it scored again by a trusted reviewer`, bad.words, 380), final: true } } }
  }

  async function planOf(o: Open, round: RoundRecord): Promise<BundlePlan> {
    const e = await builtLine(o, round.round)
    if (e === null) return (await firstOf(o, round)) && round.review ? { files: { reference_original: round.review.against.reference_sha256 }, extra: { area: 'community' } } : {}
    const d = e.data
    const files: NonNullable<BundlePlan['files']> = {}
    if (typeof d.stats_sha256 === 'string') files.stats = d.stats_sha256
    // The certified prompt the round was scored against: the words its reviewer was briefed with, from the online check of
    // the run its review was recorded in (scoredUnderOf). Never the newest check with the same version (the fourth safety
    // review, P1: a first version's prompt is always version 1, so a later check with other words matched it). A review
    // line that can't be found leaves the build's own prompt (a round from before reviews were logged).
    // (A review whose identity can't be proven is never folded, packed or sent: scoredUnderProblem refuses it first.)
    let prompt = typeof d.prompt_sha256 === 'string' ? d.prompt_sha256 : null
    const against = round.review?.against
    if (against && prompt !== null) {
      const was = await scoredUnderOf(o, round)
      if (was !== null) prompt = was.prompt_sha256
    }
    if (prompt !== null) files.prompt = prompt
    if (round.review === null && typeof d.reference_sha256 === 'string') files.reference = d.reference_sha256
    // A first version is a new Community item (REPO-22): the package says so, and carries the untouched reference picture
    // whose content credentials the website checks (reference-original.png, the very picture the round was scored against).
    const first = await firstOf(o, round)
    if (first && against) files.reference_original = against.reference_sha256
    // The round's close-up evidence (TOOL-45), beside the bundle again whenever it is written out (the review, the pack).
    const ck = readCloseupKept(d.closeup)
    const closeup = ck !== null && ck.crops.every((x) => o.artefacts.has(x.sha256) !== null) && o.artefacts.has(ck.sha256) !== null ? { closeup: { sha256: ck.sha256, crops: ck.crops.map((x) => ({ file: x.file, sha256: x.sha256 })) } } : {}
    return { files, extra: { ...(prompt !== null ? { prompt_sha256: prompt } : {}), ...(isObj(d.budget) ? { budget: d.budget } : {}), ...(first ? { area: 'community' } : {}), ...(d.closeup_required === true && 'closeup' in closeup ? { closeup_required: true } : {}) }, ...closeup }
  }

  // ---- A first version goes to the Community area (2026-11-24, column 86) ----
  // The new flow sent every round to the Official area, and the website refused the first version of a block it holds
  // nothing of ("Official items are made by the owner; add it to the Community area instead"). By the owner's rule (Bible
  // REPO-22) a first version makes a Community item. So a round is sent to Community when the picture it was scored against was a
  // first version's own reference: an online check of this block (any of its columns) locked that very picture as a
  // first version. Every later round against it is checked against that item, which is a Community item too.
  const firstKnown = new Map<string, boolean>()
  async function firstOf(o: Open, round: RoundRecord): Promise<boolean> {
    const locked = round.review?.against.reference_sha256 ?? null
    if (locked === null) return false
    const known = firstKnown.get(`${round.round}:${locked}`)
    if (known !== undefined) return known
    const columns = new Set<string>([round.column, ...Object.values(o.ledger.rounds(round.block)).map((r) => r.column)])
    const seen = await findLine(o, (l) => l.type === 'step.proof' && typeof l.column === 'string' && columns.has(l.column) && readStepId(l.step_id)?.step === 'check_online' && l.data.first === true && l.data.reference_sha256 === locked)
    firstKnown.set(`${round.round}:${locked}`, seen !== null)
    return seen !== null
  }
  const areaOf = async (o: Open, round: RoundRecord): Promise<'official' | 'community'> => ((await firstOf(o, round)) ? 'community' : 'official')
  // A new Community item's reference must carry an image generator's content credentials (C2PA), or be exactly its art
  // style's own picture from the Styles page, by the website's own rules (platform/server/src/commons.ts finishChecks).
  // Anything else would be refused there, after the round's one hand-in was spent: here it is a plain refusal first, and
  // nothing is packed or sent.
  async function firstReferenceProblem(o: Open, round: RoundRecord, locked: string): Promise<{ words: string; code: string } | null> {
    const style = round.block.split('@')[1] ?? ''
    if (stylePictureOf(style)?.sha256 === locked) return null
    let bytes: Buffer
    try {
      bytes = await o.artefacts.get(locked)
    } catch (error) {
      return { code: 'no-credentials', words: `Round ${round.n}’s reference picture is not in Evani.App’s store (${line((error as Error)?.message, 'it is missing')}), so it can’t go with the block’s first version` }
    }
    const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    // Not a PNG at all (a Google AI Mode picture is a JPEG, column 84): said plainly, with what is needed instead.
    if (!isPng) return { code: 'no-png-original', words: `Not packed or sent: round ${round.n} is the first version of ${round.block} (a new Community item), and Evani.app takes one only with the image generator’s untouched PNG picture and its content credentials; this round’s reference picture is not a PNG (it is ${bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 ? 'a JPEG' : 'another kind of file'}, which carries no credentials), so no original can go with it` }
    const c = verifyC2paPng(bytes)
    if (c.ok) return null
    return { code: 'no-credentials', words: `Not packed or sent: round ${round.n} is the first version of ${round.block} (a new Community item), and Evani.app takes one only with the image generator’s untouched reference picture, which this one is not (${line(c.reason, 'its content credentials could not be checked').replace(/\.$/, '')})` }
  }

  // ---- Who made the round's locked reference (2026-11-24, column 81) ----
  // The website refused the new flow's first send, "The reference needs the generator that made it": the pack was never
  // told who made the locked reference (the old flow passed --reference-generator from its references store; the new one
  // passed nothing, so Evani.Dev's pack wrote ""). It is read, never made up, from:
  //   1. this ledger: an online check of the round's column that locked this very picture and named its maker (a first
  //      version's own reference, sync.ts OwnLock);
  //   2. the website's own record of the item's locked reference (its public page), when that is this very picture.
  // Neither: the pack is refused with the reason, and nothing is sent.
  const GENERATOR_MAX = 120
  const genOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' && v.trim().length <= GENERATOR_MAX && !/[\u0000-\u001f\u007f]/.test(v) ? v.trim() : null)
  const madeOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' && v.length <= 40 ? v.trim() : null)
  async function referenceOf(o: Open, round: RoundRecord): Promise<ReferenceMade | { out: StepOutcome }> {
    const locked = round.review?.against.reference_sha256 ?? null
    const no = (code: string, words: string, final: boolean): { out: StepOutcome } => ({ out: { refused: { code, words: line(words, 'The locked reference names no generator', 380), final } } })
    if (locked === null) return no('no-generator', `Round ${round.n} has no review, so there is no locked reference to name the maker of: it is not packed`, true)
    const seen = await findLine(o, (l) => l.type === 'step.proof' && l.column === round.column && readStepId(l.step_id)?.step === 'check_online' && l.data.reference_sha256 === locked && isObj(l.data.reference) && genOf(l.data.reference.generator) !== null)
    if (seen !== null) {
      // A first version's own reference: a new Community item's, so its content credentials are checked first.
      if (seen.data.first === true) {
        const bad = await firstReferenceProblem(o, round, locked)
        if (bad !== null) return no(bad.code, bad.words, true)
      }
      const r = seen.data.reference as Record<string, unknown>
      return { generator: genOf(r.generator) as string, made: madeOf(r.made), from: 'the column’s own reference' }
    }
    const [asset, style] = round.block.split('@')
    const r = await deps.site.request('GET', `/v1/public/commons/${encodeURIComponent(asset)}/${encodeURIComponent(style)}`)
    const wait = siteWait(r, now(), 'the pack')
    if (wait) return { out: wait }
    const item = r.status === 200 && isObj(r.data) && isObj(r.data.item) ? r.data.item : null
    const ref = item !== null && isObj(item.reference) ? item.reference : null
    if (item !== null && (ref === null || typeof ref.sha256 !== 'string')) return no('no-generator', `Evani.app’s page of ${round.block} does not say who made its locked reference, so round ${round.n} is not packed or sent: no generator is made up for it`, true)
    if (ref !== null && ref.sha256 !== locked) return no('reference-changed', `Evani.app’s locked reference of ${round.block} is not the picture round ${round.n} was scored against, so it is not packed or sent`, true)
    if (ref !== null) {
      const g = genOf(ref.generator)
      if (g === null) return no('no-generator', `Evani.app’s record of ${round.block}’s locked reference names no generator, so round ${round.n} is not packed or sent: no generator is made up for it`, true)
      return { generator: g, made: madeOf(ref.made), from: 'Evani.app’s locked reference' }
    }
    if (r.status !== 404) return no('site-error', `Evani.app did not say who made ${round.block}’s locked reference (${r.status}), so round ${round.n} is not packed yet`, false)
    return no('no-generator', `Nothing says who made round ${round.n}’s reference picture (Evani.app has no ${round.block} yet and this column recorded no maker for its own reference), so it is not packed or sent: no generator is made up for it`, true)
  }

  // ---- A round whose picture is gone (tab 1.5.132) ----
  // Column 76 (Snow, fresh powder · Photoreal), 2026-11-23: a round's picture was lost, so no reviewer could score it,
  // and the owner's Submit had nothing to hand one. The files a round's record names by hash that are no longer in the
  // store, looked at on the disk (a sweep may have taken one since the store was opened). Only a round not packed yet
  // still needs them: a package carries its own copy.
  const goneOf = (o: Open, round: RoundRecord): string[] => {
    // A code item has no picture to lose (its run report is small, and its review reads the code at its commit).
    if (round.build === null || round.pack !== null || isCodeBlock(round.block)) return []
    const out: string[] = []
    for (const sha of [round.build.picture_sha256, ...round.build.views_sha256]) {
      const kept = o.artefacts.has(sha)
      if (kept === null || !fs.existsSync(path.join(o.artefacts.dir, `${sha}.${kept.ext}`))) out.push(sha)
    }
    return out
  }
  // Rounds whose commit this PC found gone from the project's repository, by `<project>:<commit>`: the card's reading
  // (each Submit asks the repository again).
  const commitsGone = new Set<string>()
  // Why a round whose picture is gone cannot be shot again, or null.
  const reshootBar = (round: RoundRecord, commitThere: boolean): string | null => {
    if (round.build === null) return 'it has no build to shoot again'
    if (round.fold !== null) return `it was folded in already (commit ${round.fold.commit.slice(0, 12)}), so a new picture can no longer go with it`
    if (!commitThere) return `its commit ${round.build.commit.slice(0, 12)} is no longer in the project’s repository, so nothing is left to shoot it from`
    return null
  }
  // ---- A column the migration brought over (tab 1.5.135) ----
  // A round's verdict, as far as weighing an old round against it needs.
  type Judged = { trusted: boolean; beats_base: boolean }
  // The old rounds a Submit (or a tree run, 2026-11-24) may keep, best first by adopt.ts: all of them while the column's
  // newest round is a round of the old flow (a legacy record). Once a round of this flow came after them, the old rounds
  // stay candidates (Evani.App's orchestrator, 2026-11-24: "keep the best old-flow round as a re-score candidate even after
  // new-flow rounds exist", so column 81's round 3 is weighed against its round 4): the ones that scored higher than that
  // round, when a trusted reviewer judged it and it was not handed in (nothing of this flow better stands in their way).
  // `verdict`: that round's verdict as the click judged it again (the card reads the record's). null: none.
  // `legacyLast`: only while the column's newest round is an old one (a Build tree run's block, 2026-11-26, column 78: once
  // a round of this flow was judged and not handed in, the tree's next run, or the owner's Go it takes as its own, builds a
  // new round from the best base with the reviewer's fixes; keeping an old round after that is a Submit's alone).
  const oldOnly = (o: Open, c: ColumnRecord, verdict?: Judged | null, legacyLast = false): RoundRecord[] | null => {
    const mine = Object.values(o.ledger.rounds(c.block)).filter((r) => r.column === c.column)
    if (mine.length === 0) return null
    const last = mine.reduce((a, b) => (b.n > a.n ? b : a))
    if (last.legacy !== undefined) return last.n === c.n ? mine : null
    if (legacyLast) return null
    if (last.n !== c.n || last.send !== null || last.review === null) return null
    const v = verdict === undefined ? last.verdict : verdict
    if (v === null || v.trusted !== true || v.beats_base === true) return null
    const bar = rankOf(last.review)
    if (bar < 0) return null
    const better = mine.filter((r) => r.legacy !== undefined && rankOf(r.legacy.score) > bar)
    return better.length > 0 ? better : null
  }
  // The commits the project's repository has for a column of the old flow (adapters.ts roundCommits), by
  // `<project>:<column number>`: the card's reading, asked once in the background (each Submit asks again).
  const roundsSeen = new Map<string, { commit: string; at: string; subject: string }[]>()
  const roundsAsking = new Set<string>()
  const roundCommitsSeen = (o: Open, project: string, column: number): { commit: string; at: string; subject: string }[] | null => {
    const key = `${project}:${column}`
    const seen = roundsSeen.get(key)
    if (seen !== undefined) return seen
    if (!roundsAsking.has(key)) {
      roundsAsking.add(key)
      void track(
        (async (): Promise<void> => {
          try {
            const d = await deskOf(o, project)
            if ('ok' in d || !d.repo.roundCommits) return
            const list = await d.repo.roundCommits(column).catch(() => [])
            roundsSeen.set(key, list)
            if (list.length > 0) deps.changed(project)
          } finally {
            roundsAsking.delete(key)
          }
        })()
      )
    }
    return null
  }
  // What the card knows of an old round's evidence: its picture on the disk, its commit (its record's, or the one found in
  // the repository) as this PC last saw it. Whether Evani.app holds the item at all only the click finds out.
  const cardFacts = (o: Open, project: string, column: string, block?: string): AdoptFacts => {
    const list = roundCommitsSeen(o, project, Number(column.slice(column.lastIndexOf(':') + 1)))
    const b = block === undefined ? null : o.ledger.block(block)
    return { kept: (sha) => keptOnDisk(o, sha), there: (k) => commitSeen(o, project, k), first: null, found: (r) => foundIn(list, column, r), inMain: (k) => inMainOf(o, project, k), live: b === null ? null : b.live !== null, ...(block === undefined ? {} : { rescored: rescoredIn(o, block, column) }) }
  }
  // 2026-11-26, column 78: the round of this flow (the column's newest) that was built from this commit, or scored this
  // very picture, and has its review: the old round's work has been scored again already (adopt.ts `rescored`).
  const rescoredIn = (o: Open, block: string, column: string): NonNullable<AdoptFacts['rescored']> => {
    const mine = Object.values(o.ledger.rounds(block)).filter((r) => r.column === column && r.legacy === undefined && r.build !== null && r.review !== null)
    return (commit, picture) => {
      const hit = mine.filter((r) => (commit !== null && r.build?.commit === commit) || (picture !== null && r.review?.against.picture_sha256 === picture)).sort((a, b) => b.n - a.n)[0]
      return hit === undefined ? null : { n: hit.n, total: scoreTotal(hit.review) }
    }
  }
  // Does the main branch hold an old round's commit already (a missed hand-in)? The card's reading, asked once in the
  // background by `<project>:<commit>` (each Submit asks again). null: not known yet.
  const inMainSeen = new Map<string, boolean>()
  const inMainAsking = new Set<string>()
  const inMainOf = (o: Open, project: string, commit: string): boolean | null => {
    const key = `${project}:${commit}`
    const seen = inMainSeen.get(key)
    if (seen !== undefined) return seen
    if (!inMainAsking.has(key)) {
      inMainAsking.add(key)
      void track(
        (async (): Promise<void> => {
          try {
            const d = await deskOf(o, project)
            if ('ok' in d || !d.repo.joinedFrom || !d.repo.head) return
            const head = await d.repo.head().catch(() => null)
            if (head === null || !COMMIT_RE.test(head)) return
            const yes = await d.repo.ancestor(commit, head).catch(() => false)
            inMainSeen.set(key, yes)
            if (yes) deps.changed(project)
          } finally {
            inMainAsking.delete(key)
          }
        })()
      )
    }
    return null
  }
  // An old round's own commit, out of the repository's commits for its column (none: not found, or not read yet).
  const foundIn = (list: readonly { commit: string; at: string; subject: string }[] | null, column: string, r: RoundRecord): string | null => {
    if (list === null || r.legacy === undefined) return null
    const col = Number(column.slice(column.lastIndexOf(':') + 1))
    return pickRoundCommit(list.filter((x) => isRoundSubject(x.subject, col, r.n)), r.legacy.at)
  }
  // Is this picture in Evani.App's store, on the disk?
  const keptOnDisk = (o: Open, sha: string): boolean => {
    const kept = o.artefacts.has(sha)
    return kept !== null && fs.existsSync(path.join(o.artefacts.dir, `${sha}.${kept.ext}`))
  }
  // What this PC found of an old round's commit in the project's repository, by `<project>:<commit>`: the card's
  // reading, asked once in the background (each Submit asks the repository again). null: not known yet.
  const commitsSeen = new Map<string, boolean>()
  const asking = new Set<string>()
  const commitSeen = (o: Open, project: string, commit: string): boolean | null => {
    const key = `${project}:${commit}`
    const seen = commitsSeen.get(key)
    if (seen !== undefined) return seen
    if (!asking.has(key)) {
      asking.add(key)
      void track(
        (async (): Promise<void> => {
          try {
            const d = await deskOf(o, project)
            if ('ok' in d) return
            const there = await d.repo.commit(commit).catch(() => false)
            commitsSeen.set(key, there)
            if (!there) deps.changed(project)
          } finally {
            asking.delete(key)
          }
        })()
      )
    }
    return null
  }
  // The online check of a Submit on such a column: the old round it keeps (`adopt`), or why a new round is built
  // (`fresh`). Its commits are asked of the repository now, and a block with nothing live never keeps one (a first
  // version needs a maker Evani.App saw itself: commonsTrust.ts firstMakerProblem).
  // `verdict`: the column's own round of this flow as the click judged it again (a carried Submit); `freshOk`: a new round
  // is this run's other way (a Submit with no round of its own), so its card's reason is said too.
  // `legacyLast`: a Build tree run's (oldOnly's): an old round is kept only while the column has no round of this flow after it.
  async function adoptFor(o: Open, d: Desk, c: ColumnRecord, out: Awaited<ReturnType<Sync['checkOnline']>>, opts: { verdict?: Judged | null; freshOk?: boolean; legacyLast?: boolean } = {}): Promise<Awaited<ReturnType<Sync['checkOnline']>>> {
    if (!('done' in out) && !('already' in out)) return out
    const mine = oldOnly(o, c, opts.verdict, opts.legacyLast === true)
    if (mine === null) return out
    const data: Record<string, unknown> = { ...('done' in out ? out.done : out.already) }
    if (typeof data.reference_sha256 !== 'string' || !Number.isInteger(data.prompt_version)) return out
    // An old round whose record names no commit finds its own in the repository (adopt.ts commitOf).
    const old = oldRoundsOf(mine, c.column)
    const col = Number(c.column.slice(c.column.lastIndexOf(':') + 1))
    const list = old.some((r) => !(typeof r.legacy?.commit === 'string' && COMMIT_RE.test(r.legacy.commit))) && d.repo.roundCommits ? await d.repo.roundCommits(col).catch(() => []) : []
    roundsSeen.set(`${d.project}:${col}`, list)
    const found = (r: RoundRecord): string | null => foundIn(list, c.column, r)
    const there = new Map<string, boolean>()
    for (const r of old) {
      const k = commitOf(r, { found })
      if (k === null || there.has(k)) continue
      const yes = await d.repo.commit(k).catch(() => false)
      there.set(k, yes)
      commitsSeen.set(`${d.project}:${k}`, yes)
    }
    // Which of them the main branch holds already (a missed hand-in: kept as it stands there, with no fold).
    const inMain = new Map<string, boolean>()
    if (d.repo.joinedFrom) {
      const head = d.repo.head ? await d.repo.head().catch(() => null) : null
      const base = isObj(data.base) && typeof data.base.commit === 'string' ? data.base.commit : null
      const tip = head !== null && COMMIT_RE.test(head) ? head : base
      for (const [k, yes] of there) if (yes && tip !== null) inMain.set(k, await d.repo.ancestor(k, tip).catch(() => false))
      for (const [k, yes] of inMain) inMainSeen.set(`${d.project}:${k}`, yes)
    }
    const live = 'live_version' in data ? data.live_version !== null : null
    const plan = adoptPlan(mine, c.column, { kept: (sha) => keptOnDisk(o, sha), there: (k) => there.get(k) ?? false, first: data.first === true, found, inMain: (k) => inMain.get(k) ?? false, live, rescored: rescoredIn(o, c.block, c.column) })
    if ('adopt' in plan) {
      const a = plan.adopt
      data.submit = { adopt: { from: a.round.round, n: a.round.n, round_n: c.n + 1, path: a.path, commit: a.commit, picture: a.picture, author: a.author, ...(a.in_main ? { in_main: true } : {}) } }
    } else if (opts.verdict !== undefined && typeof plan.spent === 'string') {
      // 2026-11-26, column 78: a Submit on a round that is not handed in, whose better old round was scored again already
      // from the same work: never a re-score of it again. The column stops with that one plain line (the machine's
      // `same_rescore`), and no helper is asked for anything; the owner's Go builds a new round.
      data.submit = { ...(isObj(data.submit) ? data.submit : {}), same_rescore: plan.spent }
    } else if (plan.round !== null && opts.freshOk === true) data.submit = { fresh: plan.fresh }
    else return out
    return 'done' in out ? { done: data, records: out.records ?? {} } : { already: data, records: out.records ?? {} }
  }
  // The old round a build of this column keeps, when the run's online check chose one for exactly this round.
  const adoptOf = (check: Check | null, c: ColumnRecord): CheckAdopt | null => (check !== null && check.adopt !== null && check.adopt.round_n === c.n ? check.adopt : null)
  // A picture shot again, with the shot record asset-shoot.mjs writes beside it: drawn at the tier asked, the round's.
  async function shotOf(folder: string, work: string, asked: Tier): Promise<FlowNo | { bytes: Buffer; entry: Record<string, unknown> }> {
    const bytes = await readFile(path.join(folder, WORK_FILES.shot), MAX_STATS)
    if (bytes === null) return no('file-missing', `${work}/${WORK_FILES.shot} is not there: shoot with asset-shoot.mjs --out ${work} so its shot record is written beside the picture, then call again`)
    let shot: unknown
    try {
      shot = JSON.parse(bytes.toString('utf8'))
    } catch {
      shot = null
    }
    const entry = isObj(shot) && isObj(shot[WORK_FILES.picture]) ? (shot[WORK_FILES.picture] as Record<string, unknown>) : null
    if (entry === null) return no('file-missing', `${WORK_FILES.shot} has no record of ${WORK_FILES.picture}: shoot view 0 as ${WORK_FILES.picture} with asset-shoot.mjs --out ${work}, then call again`)
    if (entry.tier_asked !== asked) return no('wrong-tier', `The picture was asked for at the ${line(entry.tier_asked, 'unknown', 20)} tier, and the round is shot at the ${asked} tier: shoot it again with --tier ${asked}`)
    if (typeof entry.tier !== 'string') return no('wrong-tier', `The build does not say which tier it drew (its tier is unknown), so the picture is not taken for the ${asked} tier asked: shoot it with a build that says its tier`)
    if (entry.tier !== asked) return no('wrong-tier', `The picture was drawn at the ${line(entry.tier, 'unknown', 20)} tier, not the ${asked} tier asked: shoot it again`)
    return { bytes, entry }
  }

  const reshootStepOf = async (o: Open, c: ColumnRecord, round: RoundRecord): Promise<number> => {
    const last = await findLine(o, (l) => l.column === c.column && l.round === round.round && readStepId(l.step_id)?.step === 'build')
    return Math.min(99, (last === null ? 1 : (readStepId(last.step_id)?.attempt ?? 1)) + 1)
  }
  // A re-shoot that would only be the same one again (2026-11-25, column 90), or null: the round's newest re-shoot proof
  // handed in the very picture its record names now, and that picture still reads as gone. The one plain line says what
  // is missing, so the column is blocked with it rather than its author asked for the same bytes once more.
  const sameReshootOf = async (o: Open, c: ColumnRecord, round: RoundRecord): Promise<string | null> => {
    if (round.build === null) return null
    const last = await findLine(o, (l) => l.column === c.column && l.round === round.round && l.type === 'step.proof' && isObj(l.data.reshot))
    const shot = last !== null && isObj(last.data.reshot) ? last.data.reshot : null
    if (shot === null || shot.picture_sha256 !== round.build.picture_sha256) return null
    // Only its picture: views that went missing are dropped by a re-shoot (reshotNow), which then moves on.
    if (!goneOf(o, round).includes(round.build.picture_sha256)) return null
    return `Round ${round.n} was re-shot already and handed in the very picture its record names (${round.build.picture_sha256.slice(0, 12)}…), yet that picture cannot be found in Evani.App’s store, so it is not re-shot again for the same picture: Evani.App’s store needs looking at first`
  }

  // ---- A lock put back (25 Nov 2026, column 84; makeReference.ts restoreOwnLock) ----
  // When a project's desk opens, each lock of LOCK_RESTORES found in its folder is put back (only the very picture it
  // names as replaced is ever replaced), and every column of that block in the project gets one history line saying
  // why, which picture was replaced (kept as a backup) and which is the lock now. Nothing is started, held or lifted here:
  // a round scored against the replaced picture is no longer a trusted score for the lock, so the owner's Submit (or the
  // orchestrator's, on his own words) has it scored again by a fresh trusted reviewer, with no rebuild (checkFor's
  // `rescore`). A restore refused is said in the log once per opening and changes nothing.
  async function restoreLocks(o: Open, d: Desk): Promise<void> {
    for (const r of deps.lockRestores ?? []) {
      // A block Start again retired is left alone: its lock was moved to the holding folder on purpose.
      if (o.ledger.retired(r.block) !== null) continue
      let out
      try {
        out = restoreOwnLock(d.dir, r, iso(), deps.lockCredentials)
      } catch (error) {
        out = { refused: line((error as Error)?.message, 'it failed') }
      }
      if ('skipped' in out) continue
      const columns = Object.values(o.ledger.columns(d.project)).filter((c) => c.block === r.block)
      if ('refused' in out) {
        console.warn(`[commons] the lock of ${r.block} was not put back: ${out.refused}`)
        continue
      }
      const done = out.done
      const rounds = (c: ColumnRecord): string => {
        const scored = Object.values(o.ledger.rounds(c.block)).filter((x) => x.column === c.column && x.review?.against.reference_sha256 === done.from).map((x) => x.n)
        return scored.length === 0 ? '' : ` Round${scored.length === 1 ? '' : 's'} ${scored.join(', ')} ${scored.length === 1 ? 'was' : 'were'} scored against the replaced picture, so a Submit has ${scored.length === 1 ? 'it' : 'them'} scored again by a trusted reviewer against this lock, with no rebuild.`
      }
      const lines = columns.map((c) => ({
        at: iso(),
        who: 'sync',
        type: 'lock.restored' as const,
        column: c.column,
        words: line(`The locked reference picture is put back to the earlier one with its content credentials (${done.to.slice(0, 12)}…); the picture that had replaced it (${done.from.slice(0, 12)}…, with none) is kept as a backup.${rounds(c)}`, 'The locked reference picture is put back', 400),
        data: { block: done.block, from: done.from, to: done.to, backup: done.backup, why: line(done.why, '', 400) }
      }))
      for (const l of lines) await o.ledger.append(l).catch((error) => console.warn(`[commons] the lock restore of ${r.block} could not be written in column ${l.column}’s history: ${line((error as Error)?.message, 'no reason')}`))
      console.log(`[commons] the lock of ${r.block} is put back to ${done.to.slice(0, 12)} (it replaced ${done.from.slice(0, 12)}, kept in ${done.backup})`)
    }
  }

  // ---- An adopt conflict's end (24 Nov 2026, columns 80, 83 and 100) ----
  // A run built on this PC's own copy, with Evani.app's live version as the bar (sync.ts OverLive), has ended. When none
  // of its rounds beat the live version (its rounds used up, or the owner's Submit found no trusted round that does), the
  // live version is taken over that copy, and the replaced commit is logged so it can be brought back. When that needs the
  // owner's decision (files other blocks share, uncommitted changes, an engine that can't yet), the finished column is
  // blocked with the one reason and its one notice (the machine's `take_live.refused`). When the engine shows that taking
  // it would break the build, the catalogue or other blocks, this PC's copy is kept instead (sync.ts keepLocal, Bible
  // TOOL-39): no block and no notice, the column's line says "Kept this PC's copy: …", and the next run builds on it.
  async function keepAfterOpen(o: Open, d: Desk, c: ColumnRecord): Promise<void> {
    const check = await checkOf(o, c)
    if (check === null || check.over_live === null) return
    const took = await d.sync.takeLive(c.block, c.column, check.over_live.version, check.over_live.files, { keepOnly: true })
    if ('kept' in took) await d.runner.post(c.column, { type: 'take_live.kept', run: c.run?.id ?? '', words: took.kept.words }, { who: 'sync' })
  }
  // ---- A review recorded without its reviewer's model, read again (27 Nov 2026, Evani.Dev column 143) ----
  // Rounds 11 and 12 of Wave foam were scored by the column's Fable 5.2 reviewer, the same helper and the same session that
  // scored rounds 7 to 10, but by then that session's file had passed the 40 MB the reading took (its pictures are kept in
  // it), so the reading refused it, `whoOf` wrote the reviewer down with no model, and both verdicts said "not from Evani.App's
  // own record of its session". The reading now takes a session of any length (commonsAttestCore.ts sessionFileModelSeen),
  // and a review left like that is read again from Evani.App's own record, by its normal path: when the project's desk opens
  // (after a start: reattestAfterOpen), and in a Submit's check before a re-score is asked for (checkFor). It counts only
  // when the helper the tab started for that very seat, in this project, holds in its own session its own round_reviewed
  // call for that round with exactly the recorded scores, and every response of that session is one exact model, the one
  // Evani.App started it as (deps.reviewedBy). Then the round is judged by the one bar again (the machine's
  // `review.attested`): trusted only when that model is on the trusted list, and handed in only when it is also better.
  // Nothing else is ever read again: an attested reviewer, a review with a model, a round folded, packed or sent, a code item.
  // The 27 Nov 2026 safety review (F1): only from the session that handed it in. Its review line keeps the run that handed
  // it in (roundReviewedNow), and whether its refusal then was only its file's (`recheck`): only such a review is read
  // again, from that run alone. A review saved before runs were kept (column 143's rounds 11 and 12) counts only by a call
  // written within its hand-in time before it was written down, in the one session of that seat that holds it
  // (commonsAttestCore.ts reviewerOfRecordCore). A review whose line can't be found is never read again.
  const WHO_MODEL_RE = /^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/
  const reviewUnattested = (r: RoundRecord): boolean =>
    r.review !== null && r.build !== null && !isCodeBlock(r.block) && r.review.reviewer.attested === false && r.review.reviewer.model === '' && r.review.reviewer.seat !== '' && r.review.cats !== undefined && r.review.cats !== null && r.fold === null && r.pack === null && r.send === null
  // A build recorded with no model for its author (2 Dec 2026, Evani.Dev columns 174, 177, 180: its author's work was carried
  // on after the usage limit), with a review: read again from Evani.App's own records of the author seat's carry-on line
  // (deps.builtBy), by the same paths as a review, and judged by the one bar again. Never an adopted round of the old flow
  // (its author is the old board's word), never one folded, packed or sent.
  const authorUnattested = (r: RoundRecord): boolean =>
    r.review !== null && r.build !== null && !isCodeBlock(r.block) && r.build.author.attested === false && r.build.author.model === '' && r.build.author.seat !== '' && r.fold === null && r.pack === null && r.send === null
  const unattested = (r: RoundRecord): boolean => reviewUnattested(r) || (deps.builtBy !== undefined && authorUnattested(r))
  async function authorReattestOf(o: Open, project: string, round: RoundRecord): Promise<RoundRecord | null> {
    if (deps.builtBy === undefined || !authorUnattested(round)) return null
    const built = await builtLine(o, round.round)
    if (built === null || isObj(built.data.adopted) || built.who !== `helper:${(round.build as NonNullable<RoundRecord['build']>).author.seat}`) return null
    const before = Date.parse(built.at)
    if (!Number.isFinite(before)) return null
    let seen: { model: string; provider: string } | { why: string }
    try {
      seen = await deps.builtBy(project, (round.build as NonNullable<RoundRecord['build']>).author.seat, { before })
    } catch {
      return null
    }
    if ('why' in seen || !WHO_MODEL_RE.test(seen.model) || typeof seen.provider !== 'string' || seen.provider === '') return null
    const build = round.build as NonNullable<RoundRecord['build']>
    const fixed: RoundRecord = { ...structuredClone(round), build: { ...structuredClone(build), author: { seat: build.author.seat, model: seen.model, provider: seen.provider, attested: true } } }
    return roundProblem(fixed) === null ? fixed : null
  }
  async function reattestOf(o: Open, project: string, round0: RoundRecord): Promise<RoundRecord | null> {
    if (!unattested(round0)) return null
    const authored = await authorReattestOf(o, project, round0)
    const round = authored ?? round0
    if (deps.reviewedBy === undefined || !reviewUnattested(round)) return authored
    const rv = round.review as NonNullable<RoundRecord['review']>
    const before = Date.parse(rv.at)
    if (!Number.isFinite(before)) return null
    // The line that wrote this review down: the newest review of that round by that seat.
    const recorded = await findLine(o, (l) => l.type === 'review.recorded' && l.column === round.column && l.round === round.round && l.who === `helper:${rv.reviewer.seat}` && readStepId(l.step_id)?.step === 'review')
    if (recorded === null || recorded.data.total !== (rv.total ?? null)) return null
    const kept = recorded.data.run
    if (kept !== undefined && (typeof kept !== 'string' || !HANDIN_RUN_RE.test(kept) || recorded.data.recheck !== true)) return null
    const how = typeof kept === 'string' ? { run: kept } : { windowMs: REVIEW_HANDIN_WINDOW_MS }
    let seen: { model: string; provider: string } | { why: string }
    try {
      seen = await deps.reviewedBy(project, rv.reviewer.seat, { column: round.column, round: round.round, cats: { ...(rv.cats as Record<string, number>) }, before, ...how })
    } catch {
      return null
    }
    if ('why' in seen || !WHO_MODEL_RE.test(seen.model) || typeof seen.provider !== 'string' || seen.provider === '') return null
    const reviewer: WhoRecord = { seat: rv.reviewer.seat, model: seen.model, provider: seen.provider, attested: true }
    const fixed: RoundRecord = { ...structuredClone(round), review: { ...structuredClone(rv), reviewer } }
    return roundProblem(fixed) === null ? fixed : null
  }
  // What a round of the column's current run was judged against: its run's online check, and the latest round of that run
  // handed in before it was reviewed (baseOf, at the time of that review).
  function baseAt(o: Open, c: ColumnRecord, check: Check, r: RoundRecord): QualityBase {
    let best: RoundRecord | null = null
    for (const x of Object.values(o.ledger.rounds(c.block))) {
      if (x.column !== c.column || x.round === r.round || x.build === null || x.review === null || x.pack === null || r.review === null) continue
      if (!(x.verdict?.trusted && x.verdict.beats_base) || x.review.at < check.at || x.n >= r.n || ownerRejection(x.send) !== null) continue
      if (best === null || x.n > best.n) best = x
    }
    const lock = { reference_sha256: check.reference_sha256, prompt_version: check.prompt_version, first: check.first }
    // A bar the owner has since turned down is no bar (checkBar, as baseOf).
    if (best === null || best.review === null) return { score: checkBar(o, c, check), lock }
    const v = best.review
    return { score: { ...(v.total !== undefined ? { total: v.total } : {}), ...(v.stars !== undefined ? { stars: v.stars } : {}), ...(v.cats !== undefined ? { cats: { ...v.cats } } : {}) }, lock }
  }
  // When the desk opens: every round of a finished column's last run whose review is recorded with no model, oldest first.
  // A column at work, stopped or blocked is left alone (its next Submit's check reads it again).
  async function reattestAfterOpen(o: Open, d: Desk, c0: ColumnRecord): Promise<void> {
    if (deps.reviewedBy === undefined || c0.step !== 'done' || c0.stop !== null || c0.blocked !== null || c0.run === null) return
    const check = await checkOf(o, c0)
    if (check === null) return
    const mine = Object.values(o.ledger.rounds(c0.block))
      .filter((r) => r.column === c0.column && r.review !== null && r.review.at >= check.at && unattested(r))
      .sort((a, b) => a.n - b.n)
    for (const r of mine) {
      const fixed = await reattestOf(o, d.project, r)
      if (fixed === null) continue
      await serial(d, async () => {
        const c = o.ledger.column(c0.column)
        const was = o.ledger.round(r.round)
        // Only while nothing changed meanwhile: the column still finished on the same run, the review still the one read.
        if (c === null || c.step !== 'done' || c.stop !== null || c.blocked !== null || c.run?.id !== c0.run?.id || was === null || !unattested(was) || canon(was.review) !== canon(r.review)) return
        await d.runner.post(c.column, { type: 'review.attested', run: c0.run?.id ?? '', round: fixed, base: baseAt(o, c, check, fixed), list: await deps.trusted(), ...(authorUnattested(r) && fixed.build?.author.attested ? { author: fixed.build.author.model } : {}) })
        deps.changed(d.project)
      })
    }
  }
  async function takeLiveNow(o: Open, d: Desk, c: ColumnRecord): Promise<void> {
    const check = await checkOf(o, c)
    if (check === null || check.over_live === null || c.run === null) return
    // A round of this run that beat it (the run's last round, or one reviewed after the run's check, as baseOf reads it).
    const beat = c.progress?.good === true || Object.values(o.ledger.rounds(c.block)).some((r) => r.column === c.column && r.review !== null && r.review.at > check.at && r.verdict?.trusted === true && r.verdict.beats_base === true)
    if (beat) return
    const took = await d.sync.takeLive(c.block, c.column, check.over_live.version, check.over_live.files)
    if ('refused' in took) await d.runner.post(c.column, { type: 'take_live.refused', run: c.run.id, code: took.refused.code, words: took.refused.words }, { who: 'sync' })
  }

  // ---- The owner's Submit (tab 1.5.131) ----
  // The online check of a Submit run, and what the round still needs for the lock and the live version it found: a
  // trusted re-score when its score is not a trusted one for that lock, else its score judged again against what is live
  // now (a score is never asked for twice of the same picture against the same lock). The machine reads it as
  // `submit` in the check's proof (commonsMachine.ts submitChecked).
  // Tab 1.5.132: first of all, a round whose picture is gone from the store is shot again from its own commit (`reshoot`,
  // a new try of its build), or the run ends with the one reason it cannot be (`cannot`).
  async function checkFor(o: Open, d: Desk, e: Parameters<Sync['checkOnline']>[0]): Promise<Awaited<ReturnType<Sync['checkOnline']>>> {
    const out = await checkForRun(o, d, e)
    if (!('done' in out) && !('already' in out)) return out
    // A round this run carries on (a Go, Run again or Submit on a column stopped or blocked part-way): its next build and
    // review are tries the round never had (the machine's `tries`; the 27 Nov 2026 second safety review, P4), so a late
    // hand-in of an earlier run, under the step id it was given then, is never filed against this check.
    const c = o.ledger.column(e.column)
    if (c === null || c.round === null || c.progress === null) return out
    const tries = { round: c.round, ...(await triesOf(o, c.column, c.round)) }
    return 'done' in out ? { ...out, done: { ...out.done, tries } } : { ...out, already: { ...out.already, tries } }
  }
  // One more than the highest try of the round's build and of its review that the log has ever named. Never the newest
  // line's try plus one: before the second safety review a Go asked a carried-on round's step at try 1 again, so the
  // newest line need not hold the highest.
  async function triesOf(o: Open, column: string, round: string): Promise<{ build: number; review: number }> {
    const most = { build: 0, review: 0 }
    const see = (l: EventRecord): void => {
      const x = l.column === column ? readStepId(l.step_id) : null
      if (x !== null && x.column === column && x.round === round && (x.step === 'build' || x.step === 'review')) most[x.step] = Math.max(most[x.step], x.attempt)
    }
    const tail = o.ledger.tail(1000)
    if (tail.length < 1000) tail.forEach(see)
    else {
      tail.length = 0
      ;(await wholeLog()).forEach(see)
    }
    return { build: Math.min(99, most.build + 1), review: Math.min(99, most.review + 1) }
  }
  async function checkForRun(o: Open, d: Desk, e: Parameters<Sync['checkOnline']>[0]): Promise<Awaited<ReturnType<Sync['checkOnline']>>> {
    // A code item (tab 1.5.138) is checked against its own spec here: Evani.app is never asked about it.
    const out = isCodeBlock(e.block) ? await codeCheckFor(o, d, e) : await d.sync.checkOnline(e)
    if (!('done' in out) && !('already' in out)) return out
    const c = o.ledger.column(e.column)
    if (c !== null && c.run?.submit === true && c.round === null) return adoptFor(o, d, c, out, { freshOk: true })
    // A Build tree run's block (2026-11-24, Evani.App's orchestrator: "When a block already has a kept round that can be
    // re-scored, the tree should re-score that round rather than build a new one"): its column keeps its best old round
    // as a Submit does; otherwise it builds its new round as before.
    // 2026-11-26, column 78: only while the column has no round of this flow yet. After one was judged and not handed in,
    // the tree's run (and the owner's Go, which a running tree takes as its own) builds a new round from the best base
    // with the reviewer's fixes: rounds 6 to 9 each kept old round 4 again instead, and scored 64 against 70 each time.
    if (c !== null && c.run !== null && c.run.submit !== true && c.round === null && d.tree.owns(c.column, c.run.id)) return adoptFor(o, d, c, out, { legacyLast: true })
    if (c === null || c.run?.submit !== true || c.round === null || c.progress === null) return out
    const round = o.ledger.round(c.round)
    if (round === null || round.build === null) return out
    const data: Record<string, unknown> = { ...('done' in out ? out.done : out.already) }
    if (typeof data.reference_sha256 !== 'string' || !Number.isInteger(data.prompt_version)) return out
    // Its work is live already (column 71): nothing to fold, pack or send, and the run ends saying so.
    const live = typeof data.live_version === 'string' ? data.live_version : null
    const already = live !== null ? await alreadyLiveWhy(d, round, live) : null
    if (already !== null) {
      data.submit = { already_live: already }
      return 'done' in out ? { done: data, records: out.records ?? {} } : { already: data, records: out.records ?? {} }
    }
    if (goneOf(o, round).length > 0) {
      const there = await d.repo.commit(round.build.commit).catch(() => false)
      if (!there) commitsGone.add(`${d.project}:${round.build.commit}`)
      const bar = reshootBar(round, there)
      // 2026-11-25, column 90: never the same re-shoot asked for again. When the round's last re-shoot already handed in
      // the very picture its record names and that picture still reads as gone, another re-shoot would only bring the
      // same bytes back: the column is blocked with one plain notice instead (the machine's `same_reshoot`).
      const same = bar === null ? await sameReshootOf(o, c, round) : null
      data.submit = bar !== null ? { cannot: bar } : same !== null ? { same_reshoot: same } : { reshoot: true, attempt: await reshootStepOf(o, c, round) }
      return 'done' in out ? { done: data, records: out.records ?? {} } : { already: data, records: out.records ?? {} }
    }
    // 2026-11-25, column 90: a round whose build is recorded whole (its commit still in the repository, its picture and
    // views in the store, a passed dry-run pack) is built, whatever the column's progress says. A merge again that ended
    // (its author's merge-conflict) leaves the column's `built` off while the round's own build still stands; without
    // this the next Submit sent it to its build again, its author was asked to re-shoot a picture that was never gone,
    // and the byte-identical picture was "already recorded" with nothing moving on. The machine reads `build_stands`.
    if (!c.progress.built) {
      const whole = round.build.preflight.ok && round.fold === null && round.pack === null && (await d.repo.commit(round.build.commit).catch(() => false))
      if (!whole) return out
      data.build_stands = true
    }
    const lock: QualityLock = { reference_sha256: data.reference_sha256, prompt_version: data.prompt_version as number, first: data.first === true }
    // What it is judged against: what the check chose, but never the round itself (a round folded in and never sent is
    // this PC's version now; it is then compared with what is live, as the send's rule says).
    const block = out.records?.block ?? o.ledger.block(c.block)
    if (block?.local?.round === round.round) {
      const live = block.live
      data.base = { kind: live ? 'live' : 'none', version: live?.version ?? null, commit: isObj(data.base) && typeof data.base.commit === 'string' ? data.base.commit : round.base.commit }
      data.base_score = live ? live.score : null
    }
    const list = await deps.trusted()
    let t = trustedWhy(round, list, lock)
    const records = { ...(out.records ?? {}) }
    // A review recorded with no model for its reviewer (its session could not be read then) is read again from Evani.App's
    // own record before a fresh reviewer is asked for (reattestOf): a review that record proves is judged as it stands.
    let judged = round
    if (!t.ok) {
      const fixed = await reattestOf(o, d.project, round)
      if (fixed !== null) {
        judged = fixed
        records.round = fixed
        t = trustedWhy(fixed, list, lock)
        // The log says so, as the start's reading does (the 27 Nov 2026 safety review, F2): the machine writes its line.
        const by = (fixed.review as NonNullable<RoundRecord['review']>).reviewer
        const author = authorUnattested(round) && fixed.build !== null && fixed.build.author.attested ? fixed.build.author : null
        data.reattested = { round: fixed.round, n: fixed.n, seat: by.seat, model: by.model, provider: by.provider, ...(author !== null ? { author: author.model } : {}) }
      }
    }
    // The words the round was scored under (the fourth safety review, P1; the fifth's R1): a first version's prompt is always
    // version 1, so the version alone (trustedWhy) can't tell that its words changed since the review. The one identity
    // check (scoredAgainst.ts): other words, another prompt version or another reference than its review's own run checked,
    // or a review that can't be tied to the lock it was given under, and it is scored again under this check's, never
    // handed in on the old scores.
    if (t.ok) {
      const now1 = checkLockOf(data)
      const bad = now1 === null ? scoredAgainstProblem(judged, null, { reference_sha256: '', prompt_version: 0, prompt_sha256: '' }) : scoredAgainstProblem(judged, await scoredUnderOf(o, judged), now1)
      if (bad !== null) t = { ok: false, why: bad.code === 'reference-changed' ? 'it was scored against another locked reference picture than this check found' : bad.code === 'prompt-changed' ? 'it was scored under other words of the certified prompt than this check found' : 'its scores can’t be tied to the reference picture and prompt words they were given under' }
    }
    if (!t.ok) {
      // The re-score's try number: one more than the round's newest try of a review, so its step id is a new one.
      const last = await findLine(o, (l) => l.column === c.column && l.round === round.round && readStepId(l.step_id)?.step === 'review')
      const tried = last === null ? 0 : (readStepId(last.step_id)?.attempt ?? 0)
      data.submit = { rescore: true, why: t.why, attempt: Math.min(99, tried + 1) }
      // A package made from the old scores and never sent names the prompt and reference they were given under: it is
      // never sent with the new ones. It is made again after the re-score (the machine's `repack`, as below).
      if (judged.pack !== null && judged.send === null) {
        data.submit = { ...(data.submit as Record<string, unknown>), repack: 'it is scored again, so its package is made again under this check' }
        records.round = { ...structuredClone(records.round ?? judged), pack: null }
      }
    } else {
      const v = judge(judged, { score: (isObj(data.base_score) ? data.base_score : null) as ScoreRecord | null, lock }, list)
      // Both totals ride along for the round's result line (4 Dec 2026: withheld says its score and Evani.app's): the very
      // numbers the one bar compared (qualityTotal), so the line never shows one number and decides by another.
      const shown = (s: Parameters<typeof qualityTotal>[0]): number | null => qualityTotal(s) ?? scoreTotal(s)
      data.submit = { rescore: false, good: handInOk(v), trusted: v.trusted, beats_base: v.beats_base, why: v.why, round_total: judged.review === null ? null : shown(judged.review), live_total: isObj(data.base_score) ? shown(data.base_score as ScoreRecord) : null }
      // The round's verdict as it stands now, while nothing of it is handed in yet (the record keeps a hand-in only
      // under a trusted-and-better verdict).
      if (judged.fold === null && judged.pack === null && judged.send === null && (judged !== round || canon(judged.verdict) !== canon(v))) records.round = { ...judged, verdict: v }
      // Not handed in: an old round of the flow before that scored higher is kept instead, as a new round built from its
      // commit and scored again by a trusted reviewer (so the better of the two goes on; adoptFor says when there is one).
      if (!handInOk(v)) return adoptFor(o, d, c, 'done' in out ? { done: data, records } : { already: data, records }, { verdict: v })
      // 2026-11-24, column 81: a round handed in and refused for its package's form (the reference's generator was left
      // out), or packed into one the website would refuse and never sent, is packed again and sent again: its fold
      // stands, its review and verdict stand, only the package and the send are made anew (commonsMachine.ts
      // submitChecked `repack`).
      // 2026-11-24, column 86: a package made for the Official area before a first version went to Community is packed
      // again the same way (repackWhy's `area`).
      const repack = round.verdict !== null && handInOk(round.verdict) ? repackWhy(round, d.dir, { area: await areaOf(o, round), prompt: planPrompt(await planOf(o, round)) }) : null
      if (repack !== null) {
        data.submit = { ...(data.submit as Record<string, unknown>), repack }
        records.round = { ...structuredClone(records.round ?? round), pack: null, send: null }
      }
    }
    return 'done' in out ? { done: data, records } : { already: data, records }
  }
  // Is the round's score a trusted one for the lock this PC last saw for its block (the card's reading; the click asks
  // Evani.app again)?
  const scoreTrusted = (round: RoundRecord, block: BlockRecord | null, list: TrustedList): boolean => {
    if (round.review === null || round.verdict === null || !round.verdict.trusted) return false
    const live = block?.live ?? null
    if (live === null) return true
    return trustedWhy(round, list, { reference_sha256: live.reference_sha256, prompt_version: live.prompt.version, first: false }).ok
  }
  // What the owner's Submit does for this column, in one plain line; null: no round yet (Go is the button).
  function submitOf(o: Open, c: ColumnRecord, gate: GateRecord, list: TrustedList): { can: boolean; words: string } | null {
    if (c.round === null && c.n === 0) return null
    const hold = gate.hold.on && !(gate.passes !== undefined && Object.hasOwn(gate.passes, c.column))
    const tail = hold ? ' Only this block moves: Hold all stays on for the others.' : ''
    if (isCodeBlock(c.block)) return codeSubmitOf(o, c, tail)
    const round = c.round !== null ? o.ledger.round(c.round) : null
    const working = SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working')
    const n = Math.max(c.n, 1)
    if (round !== null && round.send !== null && round.send.state !== 'refused') return { can: false, words: round.send.state === 'live' ? `Round ${round.n} is live on Evani.app: there is nothing more to send. ${SUBMIT_NEXT_WORDS}` : `Round ${round.n} is on Evani.app, waiting for Evani.app approval: there is nothing more to send` }
    // The owner turned this round down on Evani.app: it is never sent again (the website keeps his answer for that very
    // package, and a new pack of the same round is turned away the same way), so Submit has nothing to do. A new round
    // does: Run again sets one up, and his reason goes into its briefs. (Before 2026-11-26 this read "Submit checks it and
    // sends it again if it passes the rules", which it never did: the send step ended blocked on the same refusal.)
    const rejectedWhy = round !== null ? ownerRejection(round.send) : null
    if (round !== null && rejectedWhy !== null) return { can: false, words: line(`${rejectedWords({ round: round.n, why: rejectedWhy })}. Press Run again for a new round: his reason goes into its brief.`, 'Turned down on Evani.app', 300) }
    const atWork = (WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null && (working || c.wait === null || c.wait.reason !== 'held')
    if (atWork) return { can: true, words: `At work on round ${n}: it is sent by itself when it passes the rules` }
    // A column whose last round came over from the old flow: never sent as it is, but its best old round is kept when its
    // evidence allows (its picture re-scored, or re-shot from its commit), else Submit builds a new round and says why
    // (tab 1.5.135; adopt.ts). The click asks the repository and Evani.app again.
    if (c.round === null) {
      const mine = oldOnly(o, c)
      if (mine !== null) {
        const project = projectOf(c.column)
        // Whether Evani.app holds the item at all (a first version needs a maker Evani.App saw itself) only the click's
        // online check knows: the card does not guess it (it says so when the click finds it).
        const plan = adoptPlan(mine, c.column, cardFacts(o, project, c.column, c.block))
        return { can: true, words: line(adoptWords(plan, tail), '', 300) }
      }
    }
    if (round === null || round.build === null || c.progress === null) return { can: true, words: `Submit ${c.round !== null && c.progress !== null ? `finishes round ${n}` : 'makes a new round'}: built, scored by a trusted reviewer, and sent if it beats Evani.app.${tail}` }
    // Its picture is gone from the store: re-shot first, or the one reason it cannot be (tab 1.5.132).
    if (goneOf(o, round).length > 0) {
      if (round.fold !== null) return { can: false, words: line(`Not sent (round ${round.n}): its picture is gone and it was folded in already, so it can’t be re-shot. ${SUBMIT_NEXT_WORDS}`, 'Not sent', 300) }
      if (commitsGone.has(`${projectOf(c.column)}:${round.build.commit}`)) return { can: false, words: line(`Not sent (round ${round.n}): its picture is gone and its commit ${round.build.commit.slice(0, 12)} is no longer in the project’s repository, so it can’t be re-shot. ${SUBMIT_NEXT_WORDS}`, 'Not sent', 300) }
      return { can: true, words: line(`Round ${round.n}’s picture is gone: Submit has its author re-shoot it from the round’s own commit, then a trusted reviewer scores the new picture, and it is sent if it beats Evani.app.${tail}`, '', 300) }
    }
    // Refused by the website's own checks: Submit packs it again and sends it only when the refusal was of its package, not
    // of the round (handin.ts repackWhy; tests/commonsFlow/submit.test.mjs, column 81); any other answer is the round's for
    // good (Evani.app keeps one hand-in per round), so Submit has nothing to send.
    if (round.send !== null && round.send.state === 'refused') {
      const said = line(round.send.reason, 'no reason was given')
      return repackWhy(round, '') !== null
        ? { can: true, words: line(`Evani.app refused round ${round.n}’s package, not the round: ${said}. Submit packs it again and sends it.${tail}`, '', 300) }
        : { can: false, words: line(`Evani.app refused round ${round.n}: ${said}. That answer is the round’s for good, so it is never sent again: Run again makes a new round`, 'Not sent', 300) }
    }
    if (!scoreTrusted(round, o.ledger.block(c.block), list)) return { can: true, words: `Submit has round ${round.n} scored again by a trusted reviewer, then folds, packs and sends it if it beats Evani.app.${tail}` }
    if (round.verdict !== null && !round.verdict.beats_base) {
      // An old round of the flow before that scored higher stays a candidate (oldOnly): Submit keeps it instead.
      const older = oldOnly(o, c)
      const plan = older !== null ? adoptPlan(older, c.column, cardFacts(o, projectOf(c.column), c.column, c.block)) : null
      if (plan !== null && 'adopt' in plan) return { can: true, words: line(`Round ${round.n} does not beat Evani.app (${line(round.verdict.why, 'not better')}). ${adoptWords(plan, tail)}`, '', 300) }
      // Its better old round was scored again already from the same work (column 78): never again; Go builds a new round.
      const spent = plan !== null && 'spent' in plan && typeof plan.spent === 'string' ? ` ${plan.spent}.` : ''
      return { can: false, words: line(`Not sent (round ${round.n}): ${round.verdict.why}.${spent} ${SUBMIT_NEXT_WORDS}`, 'Not sent', 300) }
    }
    return { can: true, words: `Round ${round.n} is trusted and beats Evani.app: Submit folds, packs and sends it now.${tail}` }
  }

  // ---- Code items (tab 1.5.138): a mechanic of the home checkout's catalogue (mechanics.ts says the rules) ----
  const mechanicOf = (d: Desk, block: string): { m: Mechanic; checks: MechanicCheck[] } | null => {
    const id = mechanicIdOf(block)
    const cat = id === null ? null : readMechanics(d.dir)
    const m = cat?.list.find((x) => x.id === id)
    return cat && m && cat.checks.length > 0 ? { m, checks: cat.checks } : null
  }
  // The mechanic's best kept round against its current spec: what a new round must beat (the old flow's "only if its
  // score beats the mechanic's best so far").
  const codeBest = (o: Open, block: string, reference: string): ScoreRecord | null => {
    let best: number | null = null
    for (const r of Object.values(o.ledger.rounds(block))) {
      if (r.review === null || !(r.verdict?.trusted && r.verdict.beats_base) || r.review.against.reference_sha256 !== reference || typeof r.review.stars !== 'number') continue
      if (best === null || r.review.stars > best) best = r.review.stars
    }
    return best === null ? null : { stars: best }
  }
  async function codeCheckFor(o: Open, d: Desk, e: { column: string; block: string }): Promise<StepOutcome> {
    const closed = o.gate.closed(e.column)
    if (closed !== null) return { wait: 'held', until: HOLD_UNTIL, words: closed.words }
    const k = mechanicOf(d, e.block)
    if (k === null) return { refused: { code: 'no-mechanic', words: `${e.block} is not a mechanic of this checkout’s catalogue (catalog/mechanics/mechanics.json, with its review checks)`, final: true } }
    const head = d.repo.head ? await d.repo.head().catch(() => null) : null
    if (head === null || !COMMIT_RE.test(head)) return { refused: { code: 'error', words: 'The main branch’s commit could not be read, so the round has no base to build on', final: false } }
    const ref = await o.artefacts.put(Buffer.from(specText(k.m, k.checks)), 'json')
    const prompt = await o.artefacts.put(Buffer.from(promptText(k.m, k.checks)), 'txt')
    return { done: { live_version: null, base: { kind: 'none', version: null, commit: head }, base_score: codeBest(o, e.block, ref.sha256), reference_sha256: ref.sha256, prompt_id: `${e.block}/prompt`, prompt_version: 1, prompt_sha256: prompt.sha256, first: false, blocks: [], mechanic: k.m.id } }
  }
  // The helper type a column's own settings run on (the roster's worker for that trusted Claude model and effort). null:
  // none is switched on; undefined: the host's own default (no roster to ask).
  // `role`: the Reviewer runs on the column's reviewer_model when it has one (tab 1.5.153), the Designer on its model.
  // 2 Dec 2026 (workshopModels.ts): a ChatGPT or model provider's model runs on a helper type of the project (the one at
  // the column's effort, else the first), started on the account that runs that model (seatRoute); null when none does.
  const settingsWorker = async (d: Desk, s: ColumnSettings, role: SeatRole = 'author'): Promise<string | null | undefined> => {
    if (!deps.treeWorker) return undefined
    const model = role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model
    if (seatKindOf(model) !== 'anthropic') {
      const r = await seatRoute(d.project, s, role)
      if (r === null || 'why' in r || !deps.roster) return null
      const rows = await Promise.resolve(deps.roster(d.project)).catch(() => null)
      const named = (Array.isArray(rows) ? rows : []).filter((w): w is { name: string; effort?: unknown } => isObj(w) && typeof w.name === 'string' && w.name !== '')
      return (named.find((w) => w.effort === s.effort) ?? named[0])?.name ?? null
    }
    const [family, version] = model.split('@')
    const list = await deps.trusted()
    // A Claude model outside the trusted list runs on a helper type of exactly that version, never a newer stand-in under
    // its name (a trusted one keeps "that version or newer", as before).
    if (version !== undefined && !trustedSeat(model, list) && deps.roster) {
      const rows = await Promise.resolve(deps.roster(d.project)).catch(() => null)
      const exact = (Array.isArray(rows) ? rows : []).filter((w): w is { name: string; model_identity: string; effort?: unknown } => isObj(w) && typeof w.name === 'string' && w.name !== '' && w.model_identity === model)
      return (exact.find((w) => w.effort === s.effort) ?? null)?.name ?? null
    }
    const t = list.models.find((x) => x.provider === 'anthropic' && x.family === family)
    return deps.treeWorker(d.project, { family, min: version ?? t?.min ?? '', effort: s.effort })
  }
  const noWorker = (s: ColumnSettings, then: string, role: SeatRole = 'author'): FlowNo => seatKindOf(role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model) !== 'anthropic'
    ? no('no-trusted-worker', `${seatModelName(role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model, [rosterSeenAny()])} can’t start now: none of your signed-in ChatGPT accounts or model providers runs it (check Settings › Models), then ${then}. Nothing was moved to another model`)
    : no('no-trusted-worker', `No helper type of this project runs ${role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model} at ${s.effort}${s.reviewer_model !== undefined && s.reviewer_model !== s.model ? ` (the ${role === 'reviewer' ? 'Reviewer' : 'Designer'}’s model)` : ''}: switch one on for this project in Settings, then ${then}. Nothing was moved to another model`)
  // Both seats' helper types, Designer first: the first that none runs, or null when both have one.
  const noSeatWorker = async (d: Desk, s: ColumnSettings, then: string): Promise<FlowNo | null> => {
    for (const role of ['author', 'reviewer'] as const) if ((await settingsWorker(d, s, role)) === null) return noWorker(s, then, role)
    return null
  }
  async function codeBriefFor(o: Open, d: Desk, e: EnsureEffect, c: ColumnRecord, check: Check, common: Omit<BriefInput, 'role' | 'reference' | 'prompt'>, lane: BriefLane): Promise<ReturnType<typeof briefOf>> {
    const k = mechanicOf(d, c.block)
    if (k === null) return { ok: false, why: `${c.block} is not a mechanic of this checkout’s catalogue` }
    const code = { mechanic: { id: k.m.id, name: k.m.name, feature: k.m.feature, marks: marksWords(k.m) }, checks: k.checks }
    const named = { name: `${k.m.name} · mechanic` }
    if (e.role === 'author') {
      const work = workFolderOf(e.round)
      const folder = path.join(d.dir, ...work.split('/'))
      await fs.promises.mkdir(folder, { recursive: true })
      const lock = handedLock(check)
      const reference = await writeOut(o, lock.reference, folder, 'spec', lane)
      const prompt = await writeOut(o, lock.prompt, folder, 'spec-words', lane)
      if (reference === null || prompt === null) return { ok: false, why: 'The mechanic’s spec is not in Evani.App’s store, so no brief can be written' }
      const handed = await handedProblem(lane, folder, { spec: reference, 'spec-words': prompt }, CODE_STEMS(lock), { folder: path.join(d.dir, ...ROUNDS_FOLDER, e.round), stems: CODE_STEMS(lock) })
      if (handed !== null) return { ok: false, why: handed }
      const last = Object.values(columnRounds(o, c)).filter((r) => r.n < c.n && r.review !== null).sort((a, b) => b.n - a.n)[0]
      // An earlier try of this build that never handed its proof in (the step's own count, or the run report it left).
      const again = (await triedBefore(o, c, e.step_id)) || (await anyFile(folder, [RUN_FILE]))
      return briefOf({ ...common, ...named, role: 'author', reference: { path: `${work}/${reference}`, sha256: check.reference_sha256 }, prompt: { path: `${work}/${prompt}`, sha256: check.prompt_sha256, version: check.prompt_version }, ...worktreeOf(d, c), work, ...(last && last.review ? { fixes: { round: last.n, total: typeof last.review.stars === 'number' ? last.review.stars * 20 : null, wrong: last.review.wrong, fixes: last.review.fixes } } : {}), code, ...(again ? { again: true } : {}), ...(await researchBriefOf(o, c)) })
    }
    const round = o.ledger.round(e.round)
    if (round === null || round.build === null) return { ok: false, why: 'The round has no build to review yet' }
    const rel = `${ROUNDS_FOLDER.join('/')}/${e.round}`
    const folder = path.join(d.dir, ...ROUNDS_FOLDER, e.round)
    await fs.promises.mkdir(folder, { recursive: true })
    const lock = handedLock(check)
    const reference = await writeOut(o, lock.reference, folder, 'spec', lane)
    const prompt = await writeOut(o, lock.prompt, folder, 'spec-words', lane)
    const run = await writeOut(o, round.build.picture_sha256, folder, 'run', lane)
    if (reference === null || prompt === null || run === null) return { ok: false, why: 'The round’s spec or run report could not be written out for the reviewer' }
    const handed = await handedProblem(lane, folder, { spec: reference, 'spec-words': prompt, run }, { ...CODE_STEMS(lock), run: round.build.picture_sha256 }, { folder: path.join(d.dir, ...workFolderOf(e.round).split('/')), stems: CODE_STEMS(lock) })
    if (handed !== null) return { ok: false, why: handed }
    const b = briefOf({ ...common, ...named, role: 'reviewer', reference: { path: `${rel}/${reference}`, sha256: check.reference_sha256 }, prompt: { path: `${rel}/${prompt}`, sha256: check.prompt_sha256, version: check.prompt_version }, picture: { path: `${rel}/${run}`, sha256: round.build.picture_sha256 }, code: { ...code, commit: round.build.commit, branch: worktreeOf(d, c).branch }, references: await referencesOfRound(o, e.round), ...((await triedBefore(o, c, e.step_id)) ? { again: true } : {}) })
    if (!b.ok || c.run?.submit !== true) return b
    // The owner's Submit: a fresh reviewer on a trusted model (the column's own, when it has settings).
    const worker = c.settings ? await settingsWorker(d, c.settings, 'reviewer') : deps.reviewerWorker ? await deps.reviewerWorker(d.project) : undefined
    if (worker === null) return { ok: false, why: NO_TRUSTED_WORDS }
    return { ...b, spec: { ...b.spec, fresh: true, freshFor: c.run.id, ...(worker ? { worker } : {}) } }
  }
  // What the owner's Submit does for a code item's column, in one plain line.
  function codeSubmitOf(o: Open, c: ColumnRecord, tail: string): { can: boolean; words: string } {
    const round = c.round !== null ? o.ledger.round(c.round) : null
    const n = Math.max(c.n, 1)
    const working = SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working')
    if ((WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null && (working || c.wait === null || c.wait.reason !== 'held')) return { can: true, words: `At work on round ${n}: it is kept by itself when its trusted code review beats the mechanic’s best` }
    if (round === null || round.review === null || round.verdict === null || !round.verdict.trusted) return { can: true, words: line(`Submit has round ${n}’s code ${round !== null && round.build !== null ? 'reviewed again' : 'written and reviewed'} by a trusted reviewer, and keeps it if it beats the mechanic’s best.${tail}`, '', 300) }
    if (round.verdict.beats_base) return { can: false, words: `Round ${round.n} passed its trusted code review and is kept: a mechanic stays in this project and is never sent` }
    return { can: false, words: line(`Not kept (round ${round.n}): ${round.verdict.why}. Next: Go makes a new round`, 'Not kept', 300) }
  }

  // ---- The engine's index row of a block (its plain name, its category), kept for ten minutes. ----
  async function factsOf(d: Desk, block: string): Promise<BlockFacts> {
    if (d.rows === null || now() - d.rows.at > 600_000) {
      const a = await d.engine.commons(['status'])
      const rows = new Map<string, Record<string, unknown>>()
      if (a.ok && Array.isArray(a.proof.blocks)) for (const r of a.proof.blocks as unknown[]) if (isObj(r) && typeof r.block === 'string') rows.set(r.block, r)
      if (a.ok) d.rows = { at: now(), rows }
      else return {}
    }
    const r = d.rows.rows.get(block)
    if (!r) return {}
    return { ...(typeof r.name === 'string' ? { name: r.name } : {}), ...(typeof r.category === 'string' ? { category: r.category } : {}), ...(typeof r.ref_class === 'string' ? { ref_class: r.ref_class } : r.kind === 'scene' ? { ref_class: 'scene' } : {}) }
  }
  const budgetOf = (block: string, f: BlockFacts): { triangles: number; kind: BudgetKind; tier: Tier } => {
    const kind = budgetKindOf({ refClass: f.ref_class ?? null, category: f.category ?? null, asset: block.split('@')[0] })
    return { triangles: triangleBudget(kind, COMMONS_RENDER_TIER), kind, tier: COMMONS_RENDER_TIER }
  }
  const worktreeOf = (d: Desk, c: ColumnRecord): { worktree: string; branch: string } => {
    if (deps.worktreeOf) return deps.worktreeOf(d.dir, c)
    const name = `col${numberOf(c.column)}-${c.block.replace('@', '-')}`
    // Evani.App's own copy is shared by every project without the code: each project's worktrees and branches carry its mark.
    if (d.managed) {
      const mark = `p${crypto.createHash('sha256').update(d.project).digest('hex').slice(0, 8)}`
      return { worktree: path.join(d.dir, '.evani', 'worktrees', `commons-${mark}-${name}`).replace(/\\/g, '/'), branch: `asset-studio/${mark}/${name}` }
    }
    return { worktree: path.join(d.dir, '.evani', 'worktrees', `commons-${name}`).replace(/\\/g, '/'), branch: `asset-studio/${name}` }
  }

  // ---- What a helper is handed: its run's own online check, and nothing else (the sixth safety review, S1; docs 5.45) ----
  // Every brief hands its helper the locked reference picture and the certified prompt words of the column's run's online
  // check: the very lock its hand-in is recorded against (5.40) and its review is identified by (5.43). The author's (a
  // first build, a later round, a re-shoot, a merge again, a kept old round), the reviewer's (a first review, a retry, a
  // re-score in any run, a fresh reviewer, another model) and a code item's spec alike; never the build's lock, never an
  // older review's. `handedLock` is the one place that says which files those are.
  // Then `handedProblem` makes sure of it on disk: copies of the reference or the prompt an earlier brief left in the round's
  // folders under another name (another kind of picture) or with other bytes are removed, so no later helper can open them,
  // and what was written is read back and hashed. Any file that is not the check's: no helper is started or woken. The
  // step's try fails with HANDED_WORDS; its next try writes the files again from the same check (one run has one online
  // check, 5.41, so a new check comes only with the owner's Go or Submit), and after the last try the column is blocked
  // with that line. The brief's own "stop if a SHA-256 is another" stays as a second line of defence, never the only one.
  const handedLock = (check: Check): { reference: string; prompt: string } => ({ reference: check.reference_sha256, prompt: check.prompt_sha256 })
  const HANDED_WORDS = 'The locked reference picture or the certified prompt written out for the helper is not the one this run’s check of Evani.app found, so no helper was started. The next try writes them out again; the owner’s Go or Submit checks Evani.app again'
  // The stems of the files each folder hands out, and which of the check's files each must be.
  const WORK_STEMS = (lock: { reference: string; prompt: string }): Record<string, string> => ({ reference: lock.reference, prompt: lock.prompt })
  const ROUND_STEMS = (lock: { reference: string; prompt: string }): Record<string, string> => ({ reference: lock.reference, reference_original: lock.reference, prompt: lock.prompt })
  const CODE_STEMS = (lock: { reference: string; prompt: string }): Record<string, string> => ({ spec: lock.reference, 'spec-words': lock.prompt })
  // A handed file's stem: its name before the first dot, without the content tag a handed name carries ("prompt-1a2b3c4d5e6f.txt"
  // is a "prompt"; "prompt.txt", a copy written before the seventh safety review, too).
  const stemOf = (name: string): string => name.split('.')[0].replace(/-[0-9a-f]{12}$/, '')
  // The name a handed file is written under: its stem and the first 12 hex digits of its own SHA-256 (the seventh safety review,
  // T1, its second guard). Two different files therefore never share a path: a brief for another check (an older run's, or a
  // newer one's) writes beside it, never over it, and the read-back checks the name and the bytes agree.
  const handedName = (stem: string, sha: string, ext: string): string => `${stem}-${sha.slice(0, 12)}.${ext}`
  // Removes, in `folder`, every file of a handed stem that is not the check's own bytes and is not one of `keep`. A folder
  // that is not there has nothing stale.
  async function sweepStale(folder: string, stems: Record<string, string>, keep: ReadonlySet<string>): Promise<void> {
    let names: string[]
    try {
      names = await fs.promises.readdir(folder)
    } catch {
      return
    }
    for (const name of names) {
      const want = stems[stemOf(name)]
      if (want === undefined || keep.has(name)) continue
      const file = path.join(folder, name)
      let same = false
      try {
        same = sha256Of(await fs.promises.readFile(file)) === want
      } catch {
        same = false
      }
      if (!same) await fs.promises.rm(file, { force: true, recursive: true })
    }
  }
  // Null when every handed file in `folder` is exactly the check's (read back and hashed), after the stale copies there and in
  // the round's other folder (`other`, with its own stems) are removed; otherwise HANDED_WORDS.
  // `lane`: the brief's lane, which keeps every file it checked (by its full path and SHA-256) for the last look before the
  // helper is started (BriefLane). Only ever called inside that lane.
  async function handedProblem(lane: BriefLane, folder: string, handed: Record<string, string | null>, stems: Record<string, string>, other?: { folder: string; stems: Record<string, string> }): Promise<string | null> {
    if (!lane.inside) return HANDED_WORDS
    const names = Object.values(handed).filter((n): n is string => n !== null)
    await sweepStale(folder, stems, new Set(names))
    if (other) await sweepStale(other.folder, other.stems, new Set())
    for (const [stem, name] of Object.entries(handed)) {
      const want = stems[stem]
      if (name === null || want === undefined || stemOf(name) !== stem || name.split('.')[0] !== `${stem}-${want.slice(0, 12)}`) return HANDED_WORDS
      const file = path.join(folder, name)
      try {
        if (sha256Of(await fs.promises.readFile(file)) !== want) return HANDED_WORDS
      } catch {
        return HANDED_WORDS
      }
      lane.files.set(file, want)
    }
    return null
  }

  // ---- One brief at a time per round folder (the seventh safety review, T1; docs 5.48) ----
  // A brief reads the column's run once, then waits (the run's check, the engine's index row, the main branch) before it
  // writes the helper's files. An older run's brief still on its way after the owner's Stop, edit and Go could write its own
  // lock's words over the files a newer run's helper had just been told to read, after their read-back. So every brief of a
  // round (both seats, every kind) writes, reads back and starts or wakes its helper inside one lane per round folder, one
  // brief after the other (`enterLane`, keyed by the folder the round's files are written in, so a desk in another copy of
  // the project has its own). Inside the lane the column is read again before anything is written, and again right before
  // the helper is started or woken (`briefGone`): a run that is no longer the column's, a step the column has moved on from,
  // an ask withdrawn, a stop, a block or a wait writes nothing and starts nobody; Hold all is the starter's own held wait. And
  // right before the start, every file the brief checked is read back once more (`laneFilesProblem`). The helper's own
  // "stop if a SHA-256 is another" stays the third line, never the only one.
  interface BriefLane {
    key: string
    run: string | null
    inside: boolean
    // Why the brief writes nothing and starts nobody, once found (the answer ensure gives instead of a start).
    gone: Ensured | null
    // Every handed file the brief wrote and read back: its full path and the SHA-256 it must hold.
    files: Map<string, string>
    // The brief is a new build's and states the close-up crop rule (TOOL-45): its ask is marked so (SeatAsk.closeup).
    closeup?: boolean
    // The column read again (briefGone for this brief's step and run).
    still: () => Ensured | null
    release: () => void
  }
  const lanes = new Map<string, Promise<void>>()
  async function enterLane(key: string): Promise<() => void> {
    const before = lanes.get(key) ?? Promise.resolve()
    let free!: () => void
    const mine = new Promise<void>((r) => (free = r))
    const tail = before.then(() => mine)
    lanes.set(key, tail)
    await before
    let done = false
    return () => {
      if (done) return
      done = true
      free()
      if (lanes.get(key) === tail) lanes.delete(key)
    }
  }
  const laneKeyOf = (d: Desk, round: string): string => `${path.resolve(d.dir).replace(/\\/g, '/').toLowerCase()}#${round}`
  const GONE_TAIL = 'this brief wrote nothing and started nobody'
  // Why this brief may no longer write or start anything, as the answer ensure gives, or null when the column still asks for
  // exactly this step in exactly the run the brief began in. Read from the ledger and the gate with no wait.
  function briefGone(o: Open, e: EnsureEffect, run: string | null): Ensured | null {
    const closed = o.gate.closed(e.column)
    if (closed !== null) return { wait: 'held', until: HOLD_UNTIL, words: closed.words }
    const c = o.ledger.column(e.column)
    const gone = (why: string): Ensured => ({ settled: `${why}: ${GONE_TAIL}` })
    if (c === null || c.run === null || run === null || c.run.id !== run) return gone('The column has a new run since this brief began')
    if (c.stop !== null) return gone('The column was stopped')
    if (c.blocked !== null) return gone('The column is blocked')
    if (c.round !== e.round) return gone('The column is no longer on that round')
    const asked = effectOf(c)
    if (asked === null || asked.do !== 'starter.ensure' || asked.step_id !== e.step_id) return gone('The column no longer asks for this step')
    if (c.wait !== null || c.tries.retry_at !== null) return gone('The column is waiting')
    return null
  }
  // Inside the brief's lane, with the column still asking for its step in its run (read again now)?
  function laneStill(lane: BriefLane): boolean {
    if (!lane.inside) return false
    if (lane.gone === null) lane.gone = lane.still()
    return lane.gone === null
  }
  // Enters the brief's lane (once) and reads the column again there.
  async function laneEnter(lane: BriefLane): Promise<Ensured | null> {
    if (!lane.inside) {
      lane.release = await enterLane(lane.key)
      lane.inside = true
    }
    lane.gone = lane.still()
    return lane.gone
  }
  // Every file the brief checked, read back once more right before its helper is started: null when each still holds its bytes.
  async function laneFilesProblem(lane: BriefLane): Promise<string | null> {
    for (const [file, want] of lane.files) {
      try {
        if (sha256Of(await fs.promises.readFile(file)) !== want) return HANDED_WORDS
      } catch {
        return HANDED_WORDS
      }
    }
    return null
  }

  // A kept file written out for a helper to open (never read back here). `plain`: under its stem alone (a file the helper
  // hands back in, such as an old round's picture); otherwise under its handed name, tagged with its own content (handedName).
  // Only inside the brief's lane, and only while the column still asks for the brief's step in its run (read again right
  // before each write): otherwise nothing is written (null), and the brief starts nobody.
  async function writeOut(o: Open, sha: string, folder: string, name: string, lane: BriefLane, plain = false): Promise<string | null> {
    if (!laneStill(lane)) return null
    const kept = o.artefacts.has(sha)
    if (kept === null) return null
    const file = plain ? `${name}.${kept.ext}` : handedName(name, sha, kept.ext)
    const bytes = await o.artefacts.get(sha)
    const to = path.join(folder, file)
    let same = false
    try {
      same = (await fs.promises.readFile(to)).equals(bytes)
    } catch {
      same = false
    }
    // Read again right before the write itself: a column that moved on while the bytes were fetched gets nothing written.
    if (!same && !laneStill(lane)) return null
    if (!same) await writeFileAtomic(to, bytes)
    return file
  }

  // The brief's notes file (7 Dec 2026; briefs.ts NOTES_FILE): written only inside the brief's lane, only in this step's own
  // round folder (the author's work folder, the reviewer's round folder: where its helper reads already), never through a
  // link: every folder from the project down to it, and the file's place, must be a plain folder or file of the project
  // (SAFE-48's rule for links, kept for writes too). Written again on every try (its words change with the try), read back
  // and hashed, and kept on the lane's list so the last look before the start checks it with the other files. With no notes
  // (the whole brief fits), a notes file an earlier try of this step left is removed, so no helper reads a stale one.
  // Null when done; otherwise why nobody is started (NO_BRIEF: the brief can't go out without its file).
  const notesFolderOf = (e: EnsureEffect): string => (e.role === 'author' ? workFolderOf(e.round) : `${ROUNDS_FOLDER.join('/')}/${e.round}`)
  async function notesOut(d: Desk, e: EnsureEffect, lane: BriefLane, notes: BriefNotes | null): Promise<Ensured | null> {
    const no = (why: string): Ensured => ({ fail: `${NO_BRIEF_HEAD}: ${why}`, code: NO_BRIEF, final: true })
    if (!laneStill(lane)) return lane.gone ?? { fail: HANDED_WORDS }
    const rel = notesFolderOf(e)
    const at = `${rel}/${NOTES_FILE(e.role)}`
    if (notes !== null && notes.path !== at) return no('its notes file would go outside the round’s own folder')
    const root = path.resolve(d.dir)
    const folder = path.join(root, ...rel.split('/'))
    const target = path.join(folder, NOTES_FILE(e.role))
    // A link (or a file) on the way from the project down to the round's folder, as far as the folders are there: true when
    // one is. Read before any folder is made (so nothing is ever made through a link) and again after.
    const linkOnWay = async (): Promise<boolean> => {
      let p = root
      for (const part of rel.split('/')) {
        p = path.join(p, part)
        const s = await fs.promises.lstat(p).catch(() => null)
        if (s === null) return false
        if (s.isSymbolicLink() || !s.isDirectory()) return true
      }
      return false
    }
    // The round's folder, all of it there, is that very folder of the project once every link is resolved.
    const inside = async (): Promise<boolean> => {
      const real = await fs.promises.realpath(folder).catch(() => null)
      const realRoot = await fs.promises.realpath(root).catch(() => null)
      return real !== null && realRoot !== null && path.relative(realRoot, real) === path.join(...rel.split('/'))
    }
    const LINKED = 'the round’s folder for its notes file is a link, or not a folder of the project'
    try {
      if (notes === null) {
        // Nothing to write: only an earlier try's plain notes file is taken away (never a link, never a folder).
        if (await linkOnWay()) return null
        const s = await fs.promises.lstat(target).catch(() => null)
        if (s !== null && s.isFile() && !s.isSymbolicLink() && (await inside())) await fs.promises.rm(target, { force: true })
        return null
      }
      if (await linkOnWay()) return no(LINKED)
      await fs.promises.mkdir(folder, { recursive: true })
      if ((await linkOnWay()) || !(await inside())) return no(LINKED)
      const s = await fs.promises.lstat(target).catch(() => null)
      if (s !== null && (s.isSymbolicLink() || !s.isFile())) return no('the place of its notes file holds a link or a folder')
      const bytes = Buffer.from(notes.text, 'utf8')
      if (sha256Of(bytes) !== notes.sha256) return no('its notes file’s words do not hash to what the brief names')
      const same = s !== null && (await fs.promises.readFile(target).catch(() => null))?.equals(bytes) === true
      if (!same) {
        if (!laneStill(lane)) return lane.gone ?? { fail: HANDED_WORDS }
        await writeFileAtomic(target, bytes)
      }
      const back = await fs.promises.lstat(target).catch(() => null)
      if (back === null || back.isSymbolicLink() || !back.isFile() || sha256Of(await fs.promises.readFile(target)) !== notes.sha256) return no('its notes file could not be written and read back')
      lane.files.set(target, notes.sha256)
      return null
    } catch (error) {
      return no(line(`its notes file could not be written: ${(error as Error)?.message ?? ''}`, 'its notes file could not be written', 300))
    }
  }

  // A column's model as the owner reads it: "fable@5.2" is "Fable 5.2", "opus" is "Opus".
  const modelName = (model: string): string => seatModelName(model, [rosterSeenAny()])
  // ---- The starter's request, with the step's brief made for it. ----
  async function ensure(o: Open, d: Desk, e: EnsureEffect): Promise<Ensured> {
    // The run this request was made in, read before anything waits (the runner calls this as it applies the request): the
    // brief's lane holds every write and the start to it (BriefLane).
    const run = o.ledger.column(e.column)?.run?.id ?? null
    const lane: BriefLane = { key: laneKeyOf(d, e.round), run, inside: false, gone: null, files: new Map(), still: () => briefGone(o, e, run), release: () => {} }
    try {
      return await ensureIn(o, d, e, lane)
    } finally {
      lane.release()
    }
  }
  async function ensureIn(o: Open, d: Desk, e: EnsureEffect, lane: BriefLane): Promise<Ensured> {
    // A tree run's seat: the owner's words are asked for again first (a newer "hold" of his takes them back, and its
    // block's pass with them: the starter then finds the column held).
    await d.tree.stillAsked(e.column)
    // A review asked for again only because its reviewer's model was missing, which Evani.App's own record now settles: it
    // is cancelled as not needed, on whatever path came back to the review (rescoreSettled), and nobody is woken.
    if (e.role === 'reviewer') {
      const settled = await rescoreSettled(o, d, e)
      if (settled !== null) return settled
    }
    // A new build that must research (its column's first round, TOOL-41) waits while internet search is switched off, with
    // one plain line, and starts by itself once it is on: research is never skipped silently.
    if (e.role === 'author') {
      const c1 = o.ledger.column(e.column)
      const fresh = c1 !== null && c1.run !== null && c1.round === e.round && (o.ledger.round(e.round)?.build ?? null) === null && adoptOf(await checkOf(o, c1), c1) === null
      const off = fresh ? await researchOff(o, c1 as ColumnRecord) : null
      if (off !== null) return { wait: 'research', until: new Date(deps.now() + RESEARCH_OFF_WAIT_MS).toISOString(), words: off }
    }
    // The column as briefFor reads it (read here with no wait in between): the stay and run the brief is made in, and the
    // lock it is made from, for the ask the runner records when the brief goes out (the hand-in binding).
    const c0 = o.ledger.column(e.column)
    const b = await briefFor(o, d, e, lane)
    // A brief that found, inside its lane, that the column no longer asks for it: nothing was written and nobody is started.
    // A brief that cannot be made (7 Dec 2026, column 150) is no try of the step: nobody got anything. It blocks at once with
    // its reason (NO_BRIEF), never five failed builds; the owner's Retry asks for it again.
    if (!b.ok) return lane.gone ?? (lane.inside ? briefGone(o, e, lane.run) : null) ?? (b.why.startsWith(NO_BRIEF_HEAD) ? { fail: b.why, code: NO_BRIEF, final: true } : { fail: b.why })
    // The brief's notes file (its long parts, when the whole brief does not fit), written in the round's own folder before
    // anyone is started, and checked again at the last look with the other files; a stale one from an earlier try is removed.
    const noted = await notesOut(d, e, lane, b.notes ?? null)
    if (noted !== null) return lane.gone ?? noted
    const told = (text: string): NonNullable<BriefMade['brief']> => ({ sha256: sha256Of(Buffer.from(text, 'utf8')), ...(b.notes ? { notes: { path: b.notes.path, sha256: b.notes.sha256 } } : {}) })
    const check0 = c0 !== null && c0.run !== null ? await checkOf(o, c0) : null
    const made: BriefMade | null = c0 !== null && c0.run !== null ? { stay: stayOf(c0), run: c0.run.id, ...(check0 !== null ? { lock: { reference_sha256: check0.reference_sha256, prompt_version: check0.prompt_version } } : {}), ...(lane.closeup === true ? { closeup: true as const } : {}) } : null
    // The last look, inside the lane and right before the helper is told where to read: the column still asks for this very
    // step in this very run, the brief was made in that run, and every file it checked still holds its bytes. Then the start.
    const start = async (spec: BriefSpec): Promise<Ensured> => {
      if (!lane.inside) return { fail: HANDED_WORDS }
      const gone = briefGone(o, e, lane.run)
      if (gone !== null) return gone
      if (made === null || made.run !== lane.run) return { settled: `The column has a new run since this brief began: ${GONE_TAIL}` }
      const files = await laneFilesProblem(lane)
      if (files !== null) return { fail: files }
      const again = briefGone(o, e, lane.run)
      if (again !== null) return again
      const r = await d.starter.ensure({ column: e.column, role: e.role }, e.step_id, spec)
      // What the helper was told, for the record: the text that went out (the wake on a wake) and the notes file it names.
      return 'started' in r ? { ...r, asked: { ...made, brief: told(r.how === 'woken' ? (spec.wake ?? spec.brief) : (r.sentBrief ?? spec.brief)) } } : r
    }
    // Its author and reviewer run on the helper type the tree asked for, a fresh helper of that type for each.
    const c = o.ledger.column(e.column)
    const worker = c?.run ? d.tree.workerFor(e.column, c.run.id) : null
    if (worker) return start({ ...b.spec, worker, fresh: true })
    // A column with its own settings (tab 1.5.138): its helpers start on the helper type for its model and effort.
    // 2 Dec 2026: a seat on a ChatGPT or model provider's model starts on the account that runs it (workshopModels.ts):
    // its account, and on ChatGPT its model and effort, go with the start; the tab's own gate asks the owner first for an
    // account that spends money (tabAbilitiesCore.ts runGate). Never another model in its place.
    const routed = c?.settings ? await seatRoute(d.project, c.settings, e.role) : null
    if (routed !== null && 'why' in routed) return { fail: routed.why }
    const route = routed !== null ? { route: routed.route } : {}
    if (c?.settings && b.spec.worker === undefined) {
      const own = await settingsWorker(d, c.settings, e.role)
      if (own === null) return { fail: noWorker(c.settings, 'press Go again', e.role).words }
      // A seat a Run again draft moved to another model or effort starts a fresh helper on it (goOne, freshSeats).
      // The model by name, so a start held for room says what it waits for ("Waiting for Fable 5.2 until …").
      if (own) return start({ ...b.spec, worker: own, model: modelName(e.role === 'reviewer' && c.settings.reviewer_model !== undefined ? c.settings.reviewer_model : c.settings.model), ...route, ...(freshSeats.has(`${e.column}#${e.role}`) ? { fresh: true } : {}) })
    }
    // The owner's Submit's re-score on a column with its own settings: its worker is the column's own model for the seat, so
    // a start held for room says what it waits for ("Waiting for Fable 5.2 until …"), the model kept as chosen.
    if (c?.settings && b.spec.fresh === true && b.spec.worker !== undefined && b.spec.model === undefined) return start({ ...b.spec, model: modelName(e.role === 'reviewer' && c.settings.reviewer_model !== undefined ? c.settings.reviewer_model : c.settings.model), ...route })
    return start(b.spec)
  }
  // ---- A re-score that is no longer needed (27 Nov 2026, Evani.Dev column 143) ----
  // Round 12's review was recorded with no model (its reviewer's session was too long to read then), so the owner's Submit
  // asked for a re-score. Evani.App's own record now settles who reviewed it (reattestOf), but the column was stopped with
  // that re-score pending, and a Go, a Retry or the stuck sweep would have come back to it: woken the reviewer on Fable (at its
  // weekly limit) and scored the round again for nothing. So on every path that comes back to the review step of a round
  // whose review is on record with no model: when that record proves its reviewer and the review is trusted for the run's
  // lock as it stands, the review is settled from it (the machine's review.attested at the review step: the re-score is
  // cancelled with its own line, the round judged by the one bar, against baseOf's bar) and nobody is started or woken.
  // Otherwise (nothing proves it, or it is not trusted for this lock for another reason) the review goes ahead as asked.
  // The record is read only under the trust re-check's own rule (reattestOf, the 27 Nov 2026 safety review: from the very
  // run that handed the review in, never a looser test; a review whose hand-in line can't be found keeps its re-score).
  async function rescoreSettled(o: Open, d: Desk, e: EnsureEffect): Promise<Ensured | null> {
    const c = o.ledger.column(e.column)
    const round = o.ledger.round(e.round)
    if (c === null || round === null || c.run === null || c.step !== 'review' || c.round !== e.round || c.progress === null || !c.progress.built || c.progress.reviewed || !unattested(round)) return null
    if (o.gate.closed(c.column) !== null || c.stop !== null || c.blocked !== null) return null
    const check = await checkOf(o, c)
    if (check === null) return null
    const fixed = await reattestOf(o, d.project, round)
    if (fixed === null) return null
    const list = await deps.trusted()
    const lock: QualityLock = { reference_sha256: check.reference_sha256, prompt_version: check.prompt_version, first: check.first }
    if (!trustedWhy(fixed, list, lock).ok) return null
    // Settled only when the review on record was scored under this very run's lock: the same reference and the same prompt
    // words (the fifth safety review, R1: the version alone can't tell, a first version's prompt is always version 1). A
    // review scored under other words, or one that can't be tied to its lock, is scored again as asked.
    if (scoredAgainstProblem(fixed, await scoredUnderOf(o, fixed), { reference_sha256: check.reference_sha256, prompt_version: check.prompt_version, prompt_sha256: check.prompt_sha256 }) !== null) return null
    // The run it was judged in (the fourth safety review, N1): reading the reviewer's session takes a while, and a Stop then
    // Go (or a Submit) meanwhile makes a new run with its own check; this judgement is never taken there (runBoundProblem).
    const p = await d.runner.post(c.column, { type: 'review.attested', run: c.run.id, round: fixed, base: { score: baseOf(o, c, check).score, lock }, list, ...(authorUnattested(round) && fixed.build?.author.attested ? { author: fixed.build.author.model } : {}) })
    if (!p.ok || p.ignored !== null) return null
    deps.changed(d.project)
    return { settled: `Round ${round.n}’s re-score is not needed: its review on record is settled from Evani.App’s own record of its reviewer’s session` }
  }
  async function briefFor(o: Open, d: Desk, e: EnsureEffect, lane: BriefLane): Promise<ReturnType<typeof briefOf>> {
    const c = o.ledger.column(e.column)
    if (c === null || c.run === null || c.round !== e.round) return { ok: false, why: 'The column is no longer on that round' }
    const check = await checkOf(o, c)
    if (check === null) return { ok: false, why: 'The run’s online check cannot be found in the log, so there is no locked reference to work to' }
    const facts = await factsOf(d, c.block)
    const budget = budgetOf(c.block, facts)
    const { base } = baseOf(o, c, check)
    // The owner turned down the column's last round sent: his reason goes into both seats' briefs (the author answers it,
    // the reviewer judges whether this round did), and the brief says when the base is that round itself.
    const turned = turnedDownOf(o, c, c.n)
    // Tab 1.5.180: the owner's own note for this run (his Run again draft's, kept on the run's run.started line). The
    // Designer's briefs quote it, marked as his; the Reviewer's leave it out, as it scores against the locked reference and
    // the certified prompt only (a note could otherwise tilt the score). It changes no lock, prompt, score or trust check.
    const note = e.role === 'author' ? await ownerNoteOf(o, c) : null
    // The blocks it is built from (8 Dec 2026, column 150): the author is briefed with each at its version now (blocksNow:
    // a block that moved on since the run's check, to a version live and folded, at that version), which is what its
    // hand-in is held to; the reviewer, with the versions the round's record names as built, so both judge the same build.
    const builtRound = e.role === 'reviewer' ? o.ledger.round(e.round) : null
    const builtFrom = builtRound !== null && builtRound.build !== null ? builtRound.built_from : blocksNow(o, check.blocks, (b) => canonicalBlock(readBlockForms(d.dir), b)).blocks
    const common = {
      step_id: e.step_id,
      block: c.block,
      ...(facts.name ? { name: facts.name } : {}),
      round: e.round,
      n: c.n,
      round_cap: c.run.round_cap,
      goal: c.run.goal,
      project: d.dir.replace(/\\/g, '/'),
      main: await d.repo.branch(),
      base,
      // Built on this PC's own copy over an adopt conflict, until a round of this run beats the live version.
      ...(check.over_live !== null && base.commit === check.base.commit ? { bar: { version: check.over_live.version } } : {}),
      budget: { triangles: budget.triangles, tier: budget.tier },
      ...(builtFrom.length ? { built_from: builtFrom } : {}),
      ...(turned !== null ? { turned_down: { round: turned.round, why: turned.why, ...(base.kind === 'local' && turned.version !== null && base.version === turned.version ? { base: true } : {}) } } : {}),
      ...(note !== null ? { owner_note: note } : {}),
      // Where the brief's notes file goes when the whole brief does not fit: this step's own round folder (notesOut).
      notes: notesFolderOf(e)
    }
    // From here on the brief writes its helper's files: one brief of this round at a time, and only while the column still
    // asks for exactly this step in the run the brief began in (the seventh safety review, T1; BriefLane).
    const gone = await laneEnter(lane)
    if (gone !== null) return { ok: false, why: 'settled' in gone ? gone.settled : 'The column is held' }
    if (c.run.id !== lane.run) return { ok: false, why: `The column has a new run since this brief began: ${GONE_TAIL}` }
    try {
      if (isCodeBlock(c.block)) return await codeBriefFor(o, d, e, c, check, common, lane)
      if (e.role === 'author') {
        const work = workFolderOf(e.round)
        const folder = path.join(d.dir, ...work.split('/'))
        const lock = handedLock(check)
        const reference = await writeOut(o, lock.reference, folder, 'reference', lane)
        const prompt = await writeOut(o, lock.prompt, folder, 'prompt', lane)
        if (reference === null || prompt === null) return { ok: false, why: 'The locked reference picture or the certified prompt is not in Evani.App’s store, so no brief can be written' }
        const handed = await handedProblem(lane, folder, { reference, prompt }, WORK_STEMS(lock), { folder: path.join(d.dir, ...ROUNDS_FOLDER, e.round), stems: ROUND_STEMS(lock) })
        if (handed !== null) return { ok: false, why: handed }
        // A round that has its build already is on its build again only to be shot again (its picture is gone, tab
        // 1.5.132): the re-shoot brief, from the round's own commit.
        const kept = o.ledger.round(e.round)
        // Or, after a conflict with Evani.App's own import, to merge the main branch in again (the same round).
        const remergeLine = kept !== null && kept.build !== null ? await remergeLineOf(o, c, e.step_id) : null
        const remerge = remergeLine === null ? null : line(remergeLine.words, '', 300)
        if (kept !== null && kept.build !== null && remergeLine !== null && remerge !== null) {
          const clashed = Array.isArray(remergeLine.data.files) ? (remergeLine.data.files as unknown[]).filter((f): f is string => typeof f === 'string' && f !== '').slice(0, 30) : []
          return briefOf({
            ...common,
            role: 'author',
            reference: { path: `${work}/${reference}`, sha256: check.reference_sha256 },
            prompt: { path: `${work}/${prompt}`, sha256: check.prompt_sha256, version: check.prompt_version },
            ...worktreeOf(d, c),
            work,
            remerge: { commit: kept.build.commit, picture: kept.build.picture_sha256, conflict: remerge, ...(clashed.length > 0 ? { files: clashed } : {}), ...(remergeLine.data.one_time_merge === true ? { one_time_merge: true } : {}), ...(kept.pack !== null && kept.fold === null ? { packed: kept.pack.version } : {}) }
          })
        }
        if (kept !== null && kept.build !== null) {
          return briefOf({
            ...common,
            role: 'author',
            reference: { path: `${work}/${reference}`, sha256: check.reference_sha256 },
            prompt: { path: `${work}/${prompt}`, sha256: check.prompt_sha256, version: check.prompt_version },
            ...worktreeOf(d, c),
            work,
            reshoot: { commit: kept.build.commit, lost: kept.build.picture_sha256 }
          })
        }
        // A new round that keeps a round of the old flow (tab 1.5.135): its commit measured unchanged, and its picture
        // (written into the work folder from the store) or, gone, shot again from that commit.
        const adopt = kept === null ? adoptOf(check, c) : null
        if (adopt !== null) {
          let picture: { path: string; sha256: string } | null = null
          if (adopt.path === 'rescore') {
            const name = adopt.picture !== null && keptOnDisk(o, adopt.picture) ? await writeOut(o, adopt.picture, folder, 'picture', lane, true) : null
            if (name === null) return { ok: false, why: 'The old round’s picture is no longer in Evani.App’s store: a new Submit has it re-shot from its commit' }
            picture = { path: `${work}/${name}`, sha256: adopt.picture as string }
          }
          return briefOf({
            ...common,
            role: 'author',
            reference: { path: `${work}/${reference}`, sha256: check.reference_sha256 },
            prompt: { path: `${work}/${prompt}`, sha256: check.prompt_sha256, version: check.prompt_version },
            ...worktreeOf(d, c),
            work,
            adopt: { n: adopt.n, commit: adopt.commit, path: adopt.path, picture }
          })
        }
        // The owner's re-pack of the live version (29 Nov 2026): the block's own files as the live version has them, written
        // into the work folder from the live package Evani.App holds, and the shared files whose live change no longer
        // applies to the main branch as it is now.
        const rb = c.run.rebase
        if (rb !== undefined && kept === null) {
          const l = liveRebaseOf(o, c, true)
          if ('why' in l) return { ok: false, why: l.why }
          if (l.version !== rb.live || l.round.round !== rb.round || l.code === null) return { ok: false, why: 'Evani.app’s live version is not the one this re-pack was started for' }
          // A Cargo.toml the live version changes, worked out against the main branch's own copy as this re-pack would
          // apply or merge it: only its [features] may change (commonsPatchGate.ts cargoMergeProblem).
          const cargo = cargoMergeProblem(l.code, (p) => {
            try {
              return fs.readFileSync(path.join(d.dir, ...p.split('/')))
            } catch {
              return null
            }
          })
          if (cargo !== null) return { ok: false, why: line(`Not re-packed: ${cargo}`, 'Not re-packed: its Cargo.toml change reaches outside its features') }
          const own: { path: string; file: string; sha256: string }[] = []
          const shared: string[] = []
          const merged: { path: string; file: string; sha256: string }[] = []
          for (const p of l.code.paths) {
            const after = l.code.after.get(p) ?? null
            if (isOwnPath(p)) {
              if (after === null) continue
              const name = `${String(own.length + 1).padStart(2, '0')}-${p.slice(p.lastIndexOf('/') + 1)}`
              fs.mkdirSync(path.join(folder, 'live-own'), { recursive: true })
              fs.writeFileSync(path.join(folder, 'live-own', name), after)
              own.push({ path: p, file: `${work}/live-own/${name}`, sha256: sha256Of(after) })
              continue
            }
            const fp = l.code.patches.get(p)
            let here: Buffer | null = null
            try {
              here = fs.readFileSync(path.join(d.dir, ...p.split('/')))
            } catch {
              here = null
            }
            // A Windows checkout writes its files with CRLF line ends (core.autocrlf) where git and every package keep LF:
            // read the copy as git holds it when the live version's own copy has none. The pack's own check holds the
            // re-pack to the base copy git gives, so a copy read otherwise is refused there, never taken.
            const liveBase = l.code.base.get(p) ?? null
            if (here !== null && (liveBase === null || !liveBase.includes(13)) && here.includes(13)) here = Buffer.from(here.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
            if (fp === undefined || !('fail' in applyPatch(here, fp, { exact: false }))) continue
            // Live's change no longer applies here: the re-pack's file is exactly its clean three-way merge onto the main
            // branch's copy (commonsRebase.ts rebaseMerge, the very rule both Evani.App and the website hold it to), written
            // here for the maker to copy as it is. A conflict: nothing starts, and the block goes through an ordinary round.
            const m = rebaseMerge(p, fp.status, liveBase, here, after)
            if ('problem' in m) return { ok: false, why: line(`Not re-packed: ${m.problem}`, 'Not re-packed: its shared files can’t be merged') }
            shared.push(p)
            if (m.body === null) continue
            const name = `${String(merged.length + 1).padStart(2, '0')}-${p.slice(p.lastIndexOf('/') + 1)}`
            fs.mkdirSync(path.join(folder, 'live-merged'), { recursive: true })
            fs.writeFileSync(path.join(folder, 'live-merged', name), m.body)
            merged.push({ path: p, file: `${work}/live-merged/${name}`, sha256: sha256Of(m.body) })
          }
          if (own.length === 0) return { ok: false, why: 'The live version holds none of the block’s own files, so a re-pack could not show the same look' }
          return briefOf({
            ...common,
            role: 'author',
            reference: { path: `${work}/${reference}`, sha256: check.reference_sha256 },
            prompt: { path: `${work}/${prompt}`, sha256: check.prompt_sha256, version: check.prompt_version },
            ...worktreeOf(d, c),
            work,
            rebase: { version: l.version, package: l.dir, own, shared, merged }
          })
        }
        // The last review of this column, and a fold's conflict when that is why the round was opened.
        // Under any id the column was kept under (a column moved to its block's canonical id keeps its review history).
        const last = Object.values(columnRounds(o, c)).filter((r) => r.n < c.n && r.review !== null).sort((a, b) => b.n - a.n)[0]
        const conflict = await findLine(o, (l) => l.column === c.column && l.type === 'step.failed' && l.data.back_to_author !== undefined)
        const conflictIsLast = conflict !== null && last !== undefined && conflict.round === last.round
        // An earlier try of this build that never handed its proof in: the step's own count, or what that try left in the
        // round's work folder (the same step asked again after a restart or a wait has the same try number).
        const again = (await triedBefore(o, c, e.step_id)) || (await anyFile(folder, [WORK_FILES.picture, WORK_FILES.stats]))
        const input: BriefInput = {
          ...common,
          role: 'author',
          reference: { path: `${work}/${reference}`, sha256: check.reference_sha256 },
          prompt: { path: `${work}/${prompt}`, sha256: check.prompt_sha256, version: check.prompt_version },
          ...worktreeOf(d, c),
          work,
          ...(last && last.review ? { fixes: { round: last.n, total: last.review.total ?? null, wrong: last.review.wrong, fixes: last.review.fixes } } : {}),
          ...(conflictIsLast ? { conflict: line(conflict.words, 'It did not merge into the main branch') } : {}),
          ...(again ? { again: true } : {}),
          ...fixBriefOf(c, 'build'),
          ...(await researchBriefOf(o, c)),
          // A new build states the close-up crop rule (TOOL-45), and its ask says so: its hand-in must carry the crops.
          closeup: true
        }
        const made = briefOf(input)
        if (made.ok) lane.closeup = true
        return made
      }
      const round = o.ledger.round(e.round)
      if (round === null || round.build === null) return { ok: false, why: 'The round has no build to review yet' }
      // The owner's Submit: the score is made again by a FRESH helper on a model of the trusted list (never the earlier
      // reviewer woken), against the lock this run's online check found.
      let worker: string | null | undefined
      if (c.run.submit === true) {
        worker = c.settings ? await settingsWorker(d, c.settings, 'reviewer') : deps.reviewerWorker ? await deps.reviewerWorker(d.project) : undefined
        if (worker === null) return { ok: false, why: NO_TRUSTED_WORDS }
      }
      // The round's own files, written out from the store: the reviewer reads these and nothing else. Its reference and
      // prompt are its run's check's (handedLock), for every review: a first review, a retry, a re-score in a Go run or a
      // Submit run (the sixth safety review, S1: before, only a Submit's re-score was; a first review carried over a lock
      // change was handed the build's words and picture, and a re-score in a Go run the old review's, while the brief named
      // the check's and the review was recorded against it). The round is written as not reviewed yet, so its old review's
      // lock is not the one written out. A first version's original reference is the lock it is scored against now (column
      // 84, 25 Nov 2026: the lock was put back to its credentialed PNG, and the old review's JPEG must not ride along).
      const plan = await planOf(o, round)
      const lock = handedLock(check)
      const files = { ...(plan.files ?? {}), reference: lock.reference, prompt: lock.prompt, ...(plan.files?.reference_original !== undefined ? { reference_original: lock.reference } : {}) }
      if (!laneStill(lane)) return { ok: false, why: `The column no longer asks for this review: ${GONE_TAIL}` }
      const m = await o.artefacts.materialise({ ...round, review: null, verdict: null, fold: null, pack: null, send: null }, d.dir, { ...plan, files, extra: { ...(plan.extra ?? {}), prompt_sha256: lock.prompt } }, { still: () => laneStill(lane), step: handedIn(round) })
      const rel = `${ROUNDS_FOLDER.join('/')}/${e.round}`
      // The bundle above keeps its plain names for the engine; the reviewer is handed copies named by their own content
      // (handedName), written from the store (hash-checked as it reads) and read back: the reference, the prompt, a first
      // version's original reference, the round's picture and its views.
      const reference = await writeOut(o, lock.reference, m.dir, 'reference', lane)
      const prompt = await writeOut(o, lock.prompt, m.dir, 'prompt', lane)
      const original = files.reference_original !== undefined ? await writeOut(o, lock.reference, m.dir, 'reference_original', lane) : undefined
      const picture = await writeOut(o, round.build.picture_sha256, m.dir, 'picture', lane)
      const views: (string | null)[] = []
      for (const [i, sha] of round.build.views_sha256.entries()) views.push(await writeOut(o, sha, m.dir, `view${i + 1}`, lane))
      if (picture === null || reference === null || prompt === null || original === null || views.includes(null)) return { ok: false, why: 'The round’s picture, reference or prompt could not be written out for the reviewer' }
      const stems: Record<string, string> = { ...ROUND_STEMS(lock), picture: round.build.picture_sha256, ...Object.fromEntries(round.build.views_sha256.map((sha, i) => [`view${i + 1}`, sha])) }
      const handedFiles: Record<string, string | null> = { reference, prompt, ...(original !== undefined ? { reference_original: original } : {}), picture, ...Object.fromEntries(views.map((n, i) => [`view${i + 1}`, n])) }
      // The author's close-up evidence (TOOL-45), as its build's proof line keeps it: each crop written out from the store
      // under its handed name. A crop no longer in the store is left out of the list, never stood in for.
      const kept = await closeupOfRound(o, e.round)
      let crops: BriefInput['crops'] = null
      if (kept !== null) {
        const files: NonNullable<BriefInput['crops']>['crops'] = []
        for (const [k, x] of kept.crops.entries()) {
          const name = await writeOut(o, x.sha256, m.dir, `close-up-${k + 1}`, lane)
          if (name === null) continue
          stems[`close-up-${k + 1}`] = x.sha256
          handedFiles[`close-up-${k + 1}`] = name
          files.push({ path: `${rel}/${name}`, sha256: x.sha256, region: x.region, covers: x.covers, verdict: x.verdict, ...(x.note !== undefined ? { note: x.note } : {}) })
        }
        crops = { outcome: kept.outcome, crops: files, changes: kept.changes, reused: kept.reused ?? [], remaining: kept.remaining_differences ?? [], ...(kept.stopped_because !== undefined ? { stopped: kept.stopped_because } : {}) }
      }
      const handed = await handedProblem(lane, m.dir, handedFiles, stems, { folder: path.join(d.dir, ...workFolderOf(e.round).split('/')), stems: WORK_STEMS(lock) })
      if (handed !== null) return { ok: false, why: handed }
      const input: BriefInput = {
        ...common,
        role: 'reviewer',
        reference: { path: `${rel}/${reference}`, sha256: check.reference_sha256 },
        prompt: { path: `${rel}/${prompt}`, sha256: check.prompt_sha256, version: check.prompt_version },
        picture: { path: `${rel}/${picture}`, sha256: round.build.picture_sha256 },
        views: round.build.views_sha256.map((sha, i) => ({ path: `${rel}/${views[i] as string}`, sha256: sha })),
        stats: { triangles: round.build.stats.triangles, tier: round.build.stats.tier },
        // What the author learned from (TOOL-41): the reviewer checks the round is its own work.
        references: await referencesOfRound(o, e.round),
        // The author's close-up crops, verdicts and notes (TOOL-45), written out beside the round's files.
        ...(crops !== null ? { crops } : {}),
        // An earlier try of this very review that never handed its score in (a Submit's re-score counts from its own start).
        ...((await triedBefore(o, c, e.step_id)) ? { again: true } : {}),
        ...fixBriefOf(c, 'review')
      }
      const b = briefOf(input)
      // Keyed by the Submit's own run (`freshFor`): a helper an earlier fresh start made on the same model is not this one.
      return b.ok && c.run.submit === true ? { ...b, spec: { ...b.spec, fresh: true, freshFor: c.run.id, ...(worker ? { worker } : {}) } } : b
    } catch (error) {
      return { ok: false, why: line((error as Error)?.message, 'The brief’s files could not be written out') }
    }
  }

  // An automatic fix of this step (commonsMachine.ts fixOrFail): which fix, and what went wrong before, for the brief.
  function fixBriefOf(c: ColumnRecord, step: 'build' | 'review'): Pick<BriefInput, 'fix'> {
    const r = c.repair
    if (r === undefined || r.round !== c.round || r.fixes < 1 || r.causes.length === 0 || r.causes[r.causes.length - 1].step !== step) return {}
    return { fix: { n: r.fixes, of: MAX_FIXES, causes: r.causes.map((x) => ({ step: x.step, code: x.code, words: x.words })) } }
  }

  // ---- Rounds left with no final result (4 Dec 2026, docs/evani-commons.md 5.66) ----
  // When the desk opens (a start, a restart, an update): every column of the project whose round has no result is decided
  // (commonsMachine.ts undecidedOf): a blocked step an automatic fix may still put right is taken back into the fix cycle
  // once, and any other is given its result from what its round reached. A trusted, better round that was not sent is left
  // to its own automatic Submit (autoSubmitSweep). Nothing is sent from here.
  async function decideSweep(o: Open, d: Desk): Promise<void> {
    if (closed || deps.flow() !== 'new') return
    const gate = o.gate.read()
    for (const c of Object.values(o.ledger.columns(d.project))) {
      if (closed) return
      if (undecidedOf(c, gate) === null) continue
      const r = c.round === null ? null : o.ledger.round(c.round)
      const live = o.ledger.block(c.block)?.live?.score ?? null
      await d.runner.post(c.column, { type: 'decide', round: r, live: live === null ? null : (qualityTotal(live) ?? scoreTotal(live)) }, { who: 'repair' }).catch(() => undefined)
    }
  }

  // ---- state ----
  // A log line as the owner reads it: words the helper host wrote for the tab's code (a wait or a block kept in the ledger
  // before 27 Nov 2026, Evani.Dev column 143) are shown as plain words, never as they were (commonsOwnerWords.ts).
  const eventWords = (e: EventRecord): string => ownerLine(e.words, e.type === 'step.wait' ? plainWaitWords(e.data?.reason) : 'A step could not go on as asked')
  async function state(project: string): Promise<FlowAnswer<FlowState>> {
    const versions = deps.versions()
    if (deps.flow() !== 'new') return { ok: true, flow: 'old', versions }
    let o: Open
    try {
      o = await open()
    } catch (error) {
      return ledgerNo(error)
    }
    // The Workshop is this project's own (REPO-43): its own columns, and only those, whatever the home is.
    const d = await deskOf(o, project)
    if ('ok' in d && d.code === 'no-project') return d
    // A tab start (its first read of the board) runs the reconcile pass, at most once a RECONCILE_READ_GAP_MS a project.
    if (!('ok' in d)) reconcileOnRead(o, d)
    const home = homeOf()
    // The Tree is the same from every project: its tree run is the one on the tree's desk (the home, where the code lives).
    const td = await treeDeskOf(o, project)
    const gate = o.gate.read()
    let list: TrustedList
    try {
      list = await deps.trusted()
    } catch {
      list = { version: 0, models: [] }
    }
    // The own locks of this project's styled blocks, read before the board is drawn with non-blocking calls (stylePreview.ts
    // ownLocksOf; before 10 Dec 2026 each column read and hashed its picture with blocking calls as it was drawn).
    const ownLocks = 'ok' in d ? null : await ownLocksOf(d.dir, Object.values(o.ledger.columns(project)).map((c) => c.block))
    // From here to the end of the columns the read runs straight through, on one copy of the ledger's rounds and tail
    // (readOnce), timed: a long one is named in the health log's lag and stall lines (lagWatchCore.ts noteSlowTask).
    const drawStart = performance.now()
    const m = readOnce(o)
    // What the tab draws is the owner's to read (eventWords, above).
    const lineOf = (c: ColumnRecord): string => { const e = m.ledger.lastEvent(c.column); return e ? eventWords(e) : '' }
    const shownOf = <T extends ColumnRecord>(c: T): T => ({
      ...c,
      ...(c.wait ? { wait: { ...c.wait, words: ownerWords(c.wait.words, plainWaitWords(c.wait.reason)) } } : {}),
      ...(c.blocked ? { blocked: { ...c.blocked, words: ownerLine(c.blocked.words, 'Its step could not go on: open it to see its history') } } : {})
    })
    const tail = m.ledger.tail(1000)
    // Each column's newest online check over the whole log (ledger.ts checkProofs), then the tail: a check pushed out of the
    // last 1000 lines still names the column's locked reference (3 Dec 2026, columns 152 and 206: "No reference yet").
    const checks = checksOf(typeof m.ledger.checkProofs === 'function' ? [...m.ledger.checkProofs(), ...tail] : tail)
    const blocks = m.ledger.blocks()
    const everyRound = m.ledger.rounds()
    // What Evani.app last confirmed about each round waiting for approval (sync.ts checkHeld, every 2 minutes).
    const confirmed = 'sync' in d && d.sync ? d.sync.handins() : {}
    const handinFor = (c: ColumnRecord): HandinView | null => {
      const r = c.round !== null ? everyRound[c.round] ?? null : null
      return r ? handinOf(r.send, r.n, confirmed[r.round], now()) : null
    }
    // A style whose preview picture changed marks its columns' references made from the earlier one (tab 1.5.208,
    // src/shared/commonsStylePreview.ts): shown on the column, nothing else changes.
    const previews = 'ok' in d ? null : openStylePreviews({ ledgerDir: deps.dir, projectRoot: d.dir, roots: deps.styleRoots?.() ?? [], now, ...(ownLocks !== null ? { own: { home: d.dir, locks: ownLocks } } : {}) })
    const renewFor = (c: ColumnRecord): RenewView | null => {
      if (previews === null || 'ok' in d) return null
      try {
        const v = previews.renew({ block: c.block, checked: checks.get(c.column)?.reference ?? null, website: blocks[c.block]?.live?.reference_sha256 ?? null, home: d.dir, own_renew: true })
        // An own lock's mark carries the owner's Make new reference (1.5.211): whether his click can start it now, and how
        // the last one went. A making just ended shows its words even once the mark is gone.
        const job = renewals.view(d.project, c.block)
        if (v === null) {
          const done = job !== null && job.state !== 'making' && now() - Date.parse(job.at) < 10 * 60_000 ? renewDoneView(c, job.words) : null
          return done === null || job === null ? null : { ...done, act: { can: false, state: job.state, words: job.words } }
        }
        if (v.where !== 'own') return v
        const busy = renewBusy(m, c, d)
        return { ...v, act: job?.state === 'making' ? { can: false, state: 'making', words: job.words } : { can: busy === null && !!deps.renewPicture, ...(job ? { state: job.state } : {}), words: busy ?? (deps.renewPicture ? (job?.state === 'failed' ? job.words : '') : 'Make new reference isn’t available in this Evani.App') } }
      } catch {
        return null
      }
    }
    const columns = Object.values(m.ledger.columns(project))
      .sort((a, b) => numberOf(a.column) - numberOf(b.column))
      .map((c) => {
        // The block's rounds, and the column's own under an id it was kept under before (column.rekey): its history stays.
        const rounds: Record<string, RoundRecord> = {}
        for (const [id, r] of Object.entries(everyRound)) if (r.block === c.block || r.column === c.column) rounds[id] = r
        const history = historyOf(rounds, c.column)
        const turned = turnedDownOf(m, c)
        const cleared = turned === null ? null : m.ledger.dismissed(turned.id)
        // Past REJECTED_SHOWN_MS it is no longer shown as rejected (`expired`): the column rests with the finished ones.
        const gone = turned !== null && turned.at !== '' && now() - Date.parse(turned.at) >= REJECTED_SHOWN_MS ? new Date(Date.parse(turned.at) + REJECTED_SHOWN_MS).toISOString() : null
        const rejected = turned === null ? null : { round: turned.round, why: turned.why, words: `Rejected: ${turned.why.trim() === '' ? 'no reason given' : line(turned.why, 'no reason given', 220)}`, ...(turned.at ? { at: turned.at } : {}), ...(gone !== null ? { expired: gone } : {}), ...(cleared !== null ? { dismissed: cleared.at } : {}) }
        return { ...shownOf(c), line: lineOf(c), submit: submitOf(m, c, gate, list), rebase: rebaseViewOf(m, c), fly_page: flyPageViewOf(m, c, 'ok' in d ? null : d.dir), history, target: targetOf(history, rounds, blocks[c.block] ?? null, checks.get(c.column)), rejected, handin: handinFor(c), result: resultBadgeOf(c), repair_view: repairViewOf(c), research: researchShown(m, project, rounds, c, researchBase(m, c)), renew: renewFor(c) }
      })
    previews?.flush()
    // Every project's columns, for the Tree: a block's state is the same wherever its tab is opened. `engine`: that
    // project's Workshop can work on blocks (only then does its column hold the block for the whole PC).
    const works = new Map<string, boolean>()
    const worksNow = (p: string): boolean => {
      let v = works.get(p)
      if (v === undefined) works.set(p, (v = worksOn(p)))
      return v
    }
    const tree_columns = Object.values(m.ledger.columns())
      .sort((a, b) => (projectOf(a.column) === projectOf(b.column) ? numberOf(a.column) - numberOf(b.column) : projectOf(a.column) < projectOf(b.column) ? -1 : 1))
      .map((c) => ({ ...shownOf(c), line: lineOf(c), project: projectOf(c.column), project_name: nameOf(projectOf(c.column)), own: projectOf(c.column) === project, engine: worksNow(projectOf(c.column)) }))
    const log = tail.filter((e) => e.column === undefined || projectOf(e.column) === project).slice(-200).map((e) => (typeof e.words === 'string' && e.words !== '' ? { ...e, words: eventWords(e) } : e))
    const drawMs = performance.now() - drawStart
    if (drawMs >= SLOW_TASK_MS) noteSlowTask('Evani.commons board read', drawStart, drawMs)
    // The draft columns (tab 1.5.153): this project's own Workshop's. A draft confirmed under Hold all that finds Hold all
    // lifted (by another project's tab, or before a restart) gets its column now, once.
    let drafts: DraftRecord[] = []
    let draft_models: DraftModel[] | null = null
    let reviewer_models: DraftModel[] | null = null
    let block_ids: Record<string, string> = {}
    let column_default: FlowState['column_default'] = null
    if (!('ok' in d)) {
      try {
        drafts = (await draftsOf(project)).list()
      } catch {
        drafts = []
      }
      if (!gate.hold.on && o.gate.known() !== null && drafts.some((x) => x.confirmed !== null)) void track(flushDrafts(o, project).catch(() => undefined))
      const lists = await modelListsNow(project, list)
      draft_models = lists.models
      reviewer_models = lists.reviewer
      for (const [id, long] of readBlockForms(d.dir).byId) block_ids[`material:${id}`] = long
      // The default as the tab shows it: checked against the trusted list and the models the row's lists offer here (no
      // helper is asked on a read; a Go or a fill still checks a helper type runs it, columnDefaultNow).
      const saved = readColumnDefault(columnDefaultFileOf(deps.dir))
      const kept = saved ?? BUILT_IN_DEFAULT
      const s1 = await settingsOf({ model: kept.model, reviewer_model: kept.reviewer_model, effort: kept.effort, max_rounds: 1 }).catch(() => undefined)
      const offeredIn = (l: DraftModel[] | null, m: string): boolean => l === null || l.some((x) => x.model === m && (x.efforts.length === 0 || x.efforts.includes(kept.effort)))
      const why = s1 === undefined ? 'it names no model' : 'ok' in s1 ? s1.words : !offeredIn(draft_models, kept.model) || !offeredIn(reviewer_models ?? draft_models, kept.reviewer_model) ? `No helper type of this project runs ${kept.model === kept.reviewer_model ? kept.model : `${kept.model} and ${kept.reviewer_model}`} at ${kept.effort}` : ''
      column_default = { model: kept.model, reviewer_model: kept.reviewer_model, effort: kept.effort, saved: saved !== null, why }
    }
    return {
      ok: true,
      flow: 'new',
      versions,
      project,
      // Can this project's Workshop hold columns: its folder holds the blocks' code, or Evani.App keeps its own copy for it.
      engine: !('ok' in d) || deps.managed !== undefined,
      // Where its columns are worked on: the project's own folder, or Evani.App's own copy (the project's files untouched).
      where: !('ok' in d) ? (d.managed ? 'app' : 'project') : deps.managed !== undefined ? 'app' : 'none',
      ...((): { focus?: { column: string; id: string } } => {
        const f = o.focus.get(project)
        return f && f.until > now() ? { focus: { column: f.column, id: f.id } } : {}
      })(),
      ...(home !== null && home !== project ? { home, home_name: nameOf(home) } : {}),
      gate: { ...gate, words: o.gate.known() === null ? 'Hold all cannot be read for sure (the log is damaged): nothing starts' : holdWords(gate) },
      columns,
      tree_columns,
      blocks,
      retired: Object.fromEntries(o.ledger.retirements().filter((r) => r.restored === null && !r.started).map((r) => [r.block, { at: r.at, rounds: r.rounds.length, held: r.held !== null }])),
      pictures: picturesOf(blocks, everyRound, checks, o.ledger.columns()),
      log,
      tree: 'ok' in td ? null : td.tree.read(),
      drafts,
      draft_models,
      reviewer_models,
      block_ids,
      model_room: roomOf(draft_models),
      column_default,
      presses: presses.pending(project),
      fly_all: flyAllStateOf(o, 'ok' in d ? null : d.dir)
    }
  }

  // ---- attention ----
  // state()'s own columns, sorted as the Workshop sorts them, with each one's newest log lines (the ledger keeps its newest
  // TAIL_KEPT lines in memory; a column with none of them gets its own last line).
  async function attention(project: string, args: AttentionArgs = {}): Promise<FlowAnswer<FlowState | AttentionState>> {
    const s = await state(project)
    if (!s.ok || s.flow !== 'new') return s
    let tail: EventRecord[] = []
    try {
      tail = (await open()).ledger.tail(TAIL_KEPT)
    } catch {
      tail = []
    }
    const events = tail.filter((e) => e.column !== undefined && projectOf(e.column) === project).map((e) => ({ at: e.at, column: e.column, type: e.type, words: eventWords(e) }))
    const v = attentionView(s.columns ?? [], events, args)
    return {
      ok: true,
      flow: 'new',
      versions: s.versions,
      project,
      gate: s.gate ? { hold: s.gate.hold.on, words: s.gate.words } : null,
      ...v,
      note: `${v.columns.length} of this project's ${s.columns?.length ?? 0} Workshop columns need attention (needs_you: only the owner's click clears it; automatic: it clears or retries by itself). Log lines: from the newest ${TAIL_KEPT} lines of the Evani.commons log.`
    }
  }

  // ---- file ----
  // A kept picture or prompt for the cards (tab 1.5.141): read through the store, which hands out only bytes that still
  // hash to their name. It opens nothing new and writes nothing.
  async function file(_project: string, args: unknown): Promise<PictureAnswer | FlowNo> {
    if (deps.flow() !== 'new') return { ok: false, code: 'flow-off', words: 'Evani.commons runs the old flow here' }
    let o: Open
    try {
      o = await open()
    } catch (error) {
      return ledgerNo(error)
    }
    return pictureOf(o.artefacts, args)
  }

  // A column's own rounds, whatever id of its block each was made under (a column moved by column.rekey keeps the rounds
  // it made under the old id: each keeps the block it was made for, and stays unsendable under it).
  function columnRounds(o: Open, c: ColumnRecord): Record<string, RoundRecord> {
    const out: Record<string, RoundRecord> = {}
    for (const [id, r] of Object.entries(o.ledger.rounds())) if (r.column === c.column) out[id] = r
    return out
  }
  // The owner's Reject (2026-11-26): the column's last round sent (below `before`, when given), when he turned it down on
  // Evani.app: its number, its version and his reason ('' when he gave none). null when the last one sent wasn't.
  function turnedDownOf(o: Open, c: ColumnRecord, before?: number): { round: number; id: string; version: string | null; why: string; at: string } | null {
    const sent = Object.values(columnRounds(o, c)).filter((r) => r.send !== null && (before === undefined || r.n < before)).sort((a, b) => b.n - a.n)[0]
    const why = sent ? ownerRejection(sent.send) : null
    return sent && why !== null ? { round: sent.n, id: sent.round, version: sent.pack?.version ?? null, why, at: sent.send?.at ?? '' } : null
  }
  // Dismiss (tab 1.5.172; the owner, 27 Nov 2026: "if something is rejected it's fine thta we have the ability to rerun,
  // but also be good to allow it to be dismissed"): his own click on a rejected column in the Blocked section. One
  // `rejection.dismissed` line in the column's history, for that rejected round only: the column leaves Blocked and rests
  // with the finished ones. Nothing is deleted (the round, its pictures, scores and threads stay), nothing is sent to
  // Evani.app, nothing starts, and Run again works as before; Submit still never sends that round (submitOf). A later
  // round he rejects is a new rejection, shown again. Agents can't dismiss: only the visible tab's click is `owner`.
  async function dismissCmd(o: Open, c: ColumnRecord, raw: Record<string, unknown>, by: string, at: string, project: string): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'column'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of rejection.dismiss (column)`)
    if (by !== 'owner') return no('not-the-owner', 'Dismiss is the owner’s own click in the visible tab: nothing was changed')
    const n = numberOf(c.column)
    const turned = turnedDownOf(o, c)
    if (turned === null) return no('refused', `Column ${n} has no rejection from Evani.app to dismiss: nothing was changed`)
    if (o.ledger.dismissed(turned.id) !== null) return { ok: true, already: true, words: `Round ${turned.round}’s rejection was dismissed already` }
    const words = `Round ${turned.round}’s rejection dismissed by the owner: cleared from Blocked. Nothing was deleted or sent; Run again still sets up a new round`
    try {
      await o.ledger.append({ at, who: by, type: 'rejection.dismissed', column: c.column, round: turned.id, words, data: { n: turned.round } })
    } catch (error) {
      return no('ledger', line((error as Error)?.message, 'The rejection could not be dismissed'))
    }
    deps.changed(project)
    return { ok: true, words: `Column ${n}: ${words}` }
  }
  // The row's model and effort (tab 1.5.180; the owner, 28 Nov 2026, of the Workshop's Queue / Waiting row: "we need to be
  // able to edit the model and model effort in this area"): his own click changes the Designer's or the Reviewer's model, or
  // the effort, of a column that is not at work. Each is checked as Add column checks it (settingsOf: a trusted Claude model
  // only, never another provider; noSeatWorker: a helper type of this project runs it at that effort), the column keeps
  // them (the machine's settings.set, one plain line in its history), and a seat whose model or effort changed gets a
  // fresh helper at the next Go, never the old one woken. Nothing starts and nothing is sent by the change itself. A model
  // with no room in the Claude bundle now is still taken: its next start waits for it plainly, never on another model.
  async function columnSettingsCmd(o: Open, d: Desk, c: ColumnRecord, raw: Record<string, unknown>, by: string, project: string): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'column', 'model', 'reviewer_model', 'effort'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of column.settings (column, model, reviewer_model, effort)`)
    if (by !== 'owner') return no('not-the-owner', 'A column’s models and effort change only on the owner’s own click in the visible tab: nothing was changed')
    if (raw.model === undefined && raw.reviewer_model === undefined && raw.effort === undefined) return no('bad-arguments', 'column.settings changes model, reviewer_model or effort: none was given')
    const n = numberOf(c.column)
    if (SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working') || d.runner.running(c.column)) return no('busy', `Column ${n}: ${SETTINGS_BUSY_WORDS}`)
    // Its settings now: its own, else (a column added before settings) the models its latest round was made and reviewed on.
    const s = c.settings
    const r = c.round !== null ? o.ledger.round(c.round) : null
    const attested = (m: unknown): string | undefined => (typeof m === 'string' && /^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/.test(m) ? m : undefined)
    const rb = r?.build as { author?: { model?: unknown } } | null | undefined
    const rv = r?.review as { reviewer?: { model?: unknown } } | null | undefined
    const model0 = s ? s.model : attested(rb?.author?.model)
    const reviewer0 = s ? (s.reviewer_model ?? s.model) : attested(rv?.reviewer?.model) ?? model0
    const model = raw.model !== undefined ? raw.model : model0
    if (model === undefined) return no('bad-arguments', `Column ${n} has no Designer model yet: pick the Designer’s model first`)
    const settings = await settingsOf({ model, reviewer_model: raw.reviewer_model !== undefined ? raw.reviewer_model : reviewer0 ?? model, effort: raw.effort !== undefined ? raw.effort : s?.effort ?? 'high', max_rounds: s?.max_rounds ?? 1, ...(s?.goal !== undefined ? { goal: s.goal } : {}) })
    if (settings === undefined) return no('bad-arguments', 'column.settings changes model, reviewer_model or effort: none was given')
    if ('ok' in settings) return settings
    const none = await noSeatWorker(d, settings, 'pick it again')
    if (none !== null) return none
    const parts = settingsChangeParts(c.settings, settings)
    const marked = markFreshSeats(c.column, c.settings, settings)
    const p = await d.runner.post(c.column, { type: 'settings.set', by, settings }, { who: by })
    if (!p.ok || p.ignored !== null) {
      for (const k of marked) freshSeats.delete(k)
      return p.ok ? no(/at work/.test(p.ignored as string) ? 'busy' : 'refused', `Column ${n}: ${p.ignored as string}`) : no('ledger', p.words)
    }
    deps.changed(project)
    return { ok: true, column: c.column, settings: p.column.settings ?? settings, words: `Column ${n}: ${parts.length ? settingsChangeWords(parts, by) : 'nothing changed'}` }
  }
  // His Reject in one plain line ("no reason given" when he gave none), as the column, Submit and the notice say it.
  const rejectedWords = (t: { round: number; why: string }): string => `Round ${t.round} was turned down on Evani.app: ${t.why.trim() === '' ? 'no reason given' : line(t.why, 'no reason given', 220)}`


  // ---- Draft columns (tab 1.5.153; the machine's draft functions, commonsMachine.ts; their store, drafts.ts) ----
  // The owner's Add column makes an empty draft; his picks set it; Confirm adds its column with column.add, once, under
  // the block's canonical id and with the models he chose (or, under Hold all, waits for the lift); Close drops it.
  // One draft command of a project at a time, so a draft is confirmed (and its column added) exactly once.
  const draftStores = new Map<string, Promise<Drafts>>()
  const draftsOf = (project: string): Promise<Drafts> => {
    let p = draftStores.get(project)
    if (p === undefined) {
      p = openDrafts(draftsFileOf(deps.dir, project), project)
      draftStores.set(project, p)
      p.catch(() => draftStores.delete(project))
    }
    return p
  }
  const draftQueues = new Map<string, Promise<unknown>>()
  function draftSerial<T>(project: string, run: () => Promise<T>): Promise<T> {
    const was = draftQueues.get(project) ?? Promise.resolve()
    const next = was.then(run, run)
    draftQueues.set(project, next.catch(() => undefined))
    return next
  }
  const newDraftId = (): string => `d-${Buffer.from(deps.random ? deps.random(6) : crypto.randomBytes(6)).toString('hex').slice(0, 12)}`
  // The models a draft card offers, read from the project's helper types (and, 2 Dec 2026, its ChatGPT accounts' and model
  // providers' models: deps.models) at most every 30 seconds. `models`: the Designer's list; `reviewer`: the Reviewer's.
  const rosterSeen = new Map<string, { at: number; models: DraftModel[] | null; reviewer: DraftModel[] | null; sources: WorkshopSources | null }>()
  // The row's "no allowance until …" beside a model (tab 1.5.180): display only, never a refusal.
  function roomOf(models: DraftModel[] | null): Record<string, string> {
    const out: Record<string, string> = {}
    if (!deps.modelRoom || !Array.isArray(models)) return out
    for (const m of models) {
      try {
        const w = deps.modelRoom(m.model)
        if (typeof w === 'string' && w !== '') out[m.model] = line(w, 'no allowance now', 120)
      } catch {
        /* nothing says it has no room */
      }
    }
    return out
  }
  // The last lists read for any project (only for a model's name in words).
  function rosterSeenAny(): DraftModel[] {
    const out: DraftModel[] = []
    for (const v of rosterSeen.values()) out.push(...(v.models ?? []))
    return out
  }
  async function draftModelsNow(project: string, list: TrustedList): Promise<DraftModel[] | null> {
    return (await modelListsNow(project, list)).models
  }
  async function modelListsNow(project: string, list: TrustedList): Promise<{ models: DraftModel[] | null; reviewer: DraftModel[] | null; sources: WorkshopSources | null }> {
    if (!deps.roster) return { models: null, reviewer: null, sources: null }
    const had = rosterSeen.get(project)
    if (had !== undefined && now() - had.at < 30_000) return had
    let next: { models: DraftModel[] | null; reviewer: DraftModel[] | null; sources: WorkshopSources | null }
    try {
      const sources = deps.models ? await Promise.resolve(deps.models(project)).catch(() => had?.sources ?? null) : null
      const both = workshopModelsOf(await deps.roster(project), list, sources)
      next = { models: both.designer, reviewer: both.reviewer, sources }
    } catch {
      next = { models: had?.models ?? null, reviewer: had?.reviewer ?? null, sources: had?.sources ?? null }
    }
    rosterSeen.set(project, { at: now(), ...next })
    return next
  }
  // Why a column's seat can't start now for want of room, as a wait, or null (3 Dec 2026, the stuck-start sweep: a start that
  // sat with no helper during a usage limit is a wait, never a failed try). Read with no wait: the column's own model; a
  // ChatGPT or provider seat's account (deps.accountRoom, from the last model lists read), a Claude one's room in the bundle.
  function roomWaitOf(project: string, c: ColumnRecord | null, role: SeatRole): { reason: 'usage' | 'credit'; until: string; words: string } | null {
    const s = c?.settings
    if (!s) return null
    const model = role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model
    if (seatKindOf(model) !== 'anthropic') {
      const sources = rosterSeen.get(project)?.sources ?? null
      const routed = sources === null ? null : seatRouteOf(model, s.effort, sources)
      const room = routed !== null && 'route' in routed && deps.accountRoom ? deps.accountRoom(routed.route.account) : null
      if (room === null || !isCreditRefusal(room.why)) return null
      const w = creditWait(room.why, room.until, now())
      return { reason: 'credit', until: w.until, words: w.words }
    }
    const said = deps.modelRoom?.(model) ?? null
    if (said === null) return null
    return { reason: 'usage', until: new Date(now() + USAGE_WAIT_MS).toISOString(), words: usageWords('', modelName(model)) }
  }
  // 3 Dec 2026 (Evani.Dev columns 216, 220, 221, 223, 224, 226-230): columns blocked "failed 5 times" by credit refusals
  // before those were waits. Each waits for credit now (the machine takes the block back only for such words): until its
  // account's reset when Evani.App can read it, else a minute, after which its start reads the account first.
  async function creditUnblock(d: Desk, ledger: Ledger): Promise<void> {
    for (const c of Object.values(ledger.columns(d.project))) {
      if (c.blocked === null || c.blocked.code !== 'tries' || c.stop !== null || !isCreditRefusal(c.blocked.words)) continue
      const step_id = currentStepId(c)
      const role: SeatRole | null = c.step === 'build' ? 'author' : c.step === 'review' ? 'reviewer' : null
      if (step_id === null || role === null) continue
      let room: ReturnType<typeof roomWaitOf> = null
      try {
        room = roomWaitOf(d.project, c, role)
      } catch {
        room = null
      }
      const w: { until: string; words: string } = room?.reason === 'credit' ? room : creditWait(c.blocked.words.replace(/^.*?failed \d+ times:\s*/i, ''), now() + 60_000, now())
      await d.runner.post(c.column, { type: 'step.wait', step_id, run: c.run?.id ?? '', reason: 'credit', until: w.until, words: w.words, unblock: true }, { who: 'repair' }).catch(() => undefined)
    }
  }
  // Where a column's seat runs when its model isn't a Claude one (workshopModels.ts seatRouteOf): null for a Claude model.
  async function seatRoute(project: string, s: ColumnSettings, role: SeatRole): Promise<{ route: SeatRoute } | { why: string } | null> {
    const model = role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model
    if (seatKindOf(model) === 'anthropic') return null
    const l = await modelListsNow(project, await deps.trusted())
    return seatRouteOf(model, s.effort, l.sources)
  }
  // The block a draft names, as its canonical id (blockId.ts), or why it names none.
  function draftBlock(forms: BlockForms, x: DraftRecord): { block: string } | { why: string } {
    if (x.asset === null || x.style === null) return { why: 'pick the block and the style first' }
    let asset = x.asset
    if (asset.startsWith('material:')) {
      const long = forms.byId.get(asset.slice('material:'.length))
      if (long === undefined) return { why: `${asset} has no row in this checkout’s material catalogue (catalog/materials/materials.json), so it has no block id to add a column under` }
      asset = long
    }
    const block = canonicalBlock(forms, `${asset}@${x.style}`)
    const bad = blockIdProblem(block, forms)
    return bad === null ? { block } : { why: bad }
  }
  // A draft for a block picked in the tree (Add column's pop-up): its own column here is shown instead; one in another
  // project's Workshop takes the owner there (elsewhereNo); otherwise a draft with the block and style picked.
  async function pickedDraft(o: Open, d: Desk, store: Drafts, raw: unknown, by: string, at: string): Promise<FlowAnswer> {
    const forms = readBlockForms(d.dir)
    const malformed = blockIdProblem(raw, forms)
    if (malformed !== null || typeof raw !== 'string') return no('bad-arguments', malformed ?? 'draft.add names its block (“<asset>@<style>”)')
    const block = canonicalBlock(forms, raw)
    const here = Object.values(o.ledger.columns(d.project)).find((c) => sameBlock(forms, c.block, block))
    if (here) return { ok: true, already: true, column: here.column, words: `${block} already has column ${numberOf(here.column)} in this Workshop` }
    const held = Object.values(o.ledger.columns()).find((c) => sameBlock(forms, c.block, block) && projectOf(c.column) !== d.project && holdsBlock(o, c))
    if (held) return elsewhereNo(o, held, block)
    // One item, one draft (tab 1.5.185; the owner, 1 Dec 2026, on Work on this: "Target should be near instant", so two
    // quick clicks must not make two drafts): an open draft of this block here is the answer, and nothing more is added.
    for (const x of store.list()) {
      if (x.column !== undefined) continue
      const had = draftBlock(forms, x)
      if ('block' in had && sameBlock(forms, had.block, block)) return { ok: true, already: true, draft: x.draft, block, words: `${block} already has a draft column in this Workshop: pick its two models there, then press Confirm. Nothing more was added` }
    }
    const r0 = draftNew(d.project, newDraftId(), by, at)
    if ('refused' in r0) return no(r0.refused.code, r0.refused.words)
    const cut = block.lastIndexOf('@')
    const r = draftSet(r0.draft, { asset: block.slice(0, cut), style: block.slice(cut + 1) })
    if ('refused' in r) return no(r.refused.code, r.refused.words)
    if (!(await store.put(r.draft))) return no('refused', `This Workshop has ${DRAFTS_MAX} draft columns open already: confirm or close one first. Nothing was added`)
    deps.changed(d.project)
    return { ok: true, draft: r.draft.draft, block, words: `A draft column for ${block} was added: pick its two models, then press Confirm. Nothing is added or started before that` }
  }
  async function draftCmd(o: Open, d: Desk, raw: Record<string, unknown>, by: string, at: string): Promise<FlowAnswer> {
    const type = raw.type as (typeof DRAFT_COMMANDS)[number]
    if (by !== 'owner') return no('not-the-owner', 'A draft column is the owner’s own card: only his clicks make, change, confirm or close one. Nothing was changed')
    let store: Drafts
    try {
      store = await draftsOf(d.project)
    } catch (error) {
      return no('ledger', `The draft columns could not be read: ${line((error as Error)?.message, 'no reason was given')}`)
    }
    if (type === 'draft.add') {
      // Run again (tab 1.5.159): a draft for an existing column, filled from its last settings.
      if (raw.column !== undefined) {
        const bad = onlyKeys(raw, ['type', 'column', 'replace'])
        if (bad || (raw.replace !== undefined && typeof raw.replace !== 'boolean')) return no('bad-arguments', `draft.add for Run again takes column (“<project>:<number>”) and replace (true to replace that column’s unsent draft)${bad ? `: “${bad.slice(0, 40)}” is not one of them` : ''}`)
        return againDraft(o, d, store, raw.column, raw.replace === true, by, at)
      }
      // Picked from the tree in Add column's pop-up (28 Nov 2026): the draft starts with that block and style.
      if (raw.block !== undefined) {
        const bad1 = onlyKeys(raw, ['type', 'block'])
        if (bad1) return no('bad-arguments', `“${bad1.slice(0, 40)}” is not a field of draft.add with a block (block)`)
        return pickedDraft(o, d, store, raw.block, by, at)
      }
      const bad = onlyKeys(raw, ['type'])
      if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of draft.add: a draft starts with nothing picked (or, for Run again, names its column)`)
      const r = draftNew(d.project, newDraftId(), by, at)
      if ('refused' in r) return no(r.refused.code, r.refused.words)
      if (!(await store.put(r.draft))) return no('refused', `This Workshop has ${DRAFTS_MAX} draft columns open already: confirm or close one first. Nothing was added`)
      deps.changed(d.project)
      return { ok: true, draft: r.draft.draft, words: 'A draft column was added: pick its block, style and models, then press Confirm. Nothing is added or started before that' }
    }
    const id = raw.draft
    if (typeof id !== 'string' || !DRAFT_ID_RE.test(id)) return no('bad-arguments', `${type} names its draft (“d-” and 12 hex digits)`)
    const x = store.get(id)
    if (x === null) return no('no-draft', 'There is no such draft in this Workshop (it was confirmed or closed already). Nothing was changed')
    if (type === 'draft.discard') {
      const bad = onlyKeys(raw, ['type', 'draft'])
      if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of draft.discard (draft)`)
      await store.drop(id)
      deps.changed(d.project)
      return { ok: true, draft: id, words: x.column !== undefined ? `The draft was closed: nothing was started, and column ${numberOf(x.column)} is as it was` : 'The draft was closed: nothing was added' }
    }
    if (type === 'draft.go') {
      const bad = onlyKeys(raw, ['type', 'draft'])
      if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of draft.go (draft): its picks are on the draft`)
      return goDraft(o, d, store, x, by, at)
    }
    if (type === 'draft.set') {
      const set: Record<string, unknown> = { ...raw }
      delete set.type
      delete set.draft
      const r = draftSet(x, set)
      if ('refused' in r) return no(r.refused.code, r.refused.words)
      await store.put(r.draft)
      deps.changed(d.project)
      return { ok: true, draft: id, words: r.draft.words }
    }
    const bad = onlyKeys(raw, ['type', 'draft'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of draft.confirm (draft): its picks are on the draft`)
    if (x.column !== undefined) return no('bad-arguments', `This draft runs column ${numberOf(x.column)} again: press its Go. Nothing was added`)
    return confirmDraft(o, d, store, x, by, at)
  }
  // Run again (tab 1.5.159; the owner, 26 Nov 2026: "when we hit run again set that up in the workshop ready for me to
  // press Go then i can change the model etc.."): a draft for column `column0`, filled from its last settings (its own
  // settings; else the models its latest round was made and reviewed on). Nothing starts: its Go (draft.go) does. A column
  // with an unsent Run again draft keeps it unless `replace` (the owner's yes to the tab's question), never silently.
  async function againDraft(o: Open, d: Desk, store: Drafts, column0: unknown, replace: boolean, by: string, at: string): Promise<FlowAnswer> {
    if (typeof column0 !== 'string' || !COLUMN_ID_RE.test(column0)) return no('bad-arguments', 'Run again names its column by id (“<project>:<number>”)')
    const column = column0
    if (projectOf(column) !== d.project) return no('no-column', `Column ${numberOf(column)} is in ${nameOf(projectOf(column))}’s Workshop, not this project’s: it is worked on there. Nothing was changed`)
    const c = o.ledger.column(column)
    if (c === null) return no('no-column', `There is no column ${numberOf(column)} in this project`)
    const stops = o.gate.known() === null ? {} : o.gate.read().stops
    const working = SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working') || d.runner.running(column)
    const active = (WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null && !Object.hasOwn(stops, column)
    if (working || active) return no('busy', `Column ${numberOf(column)} is at work already, so there is nothing to run again yet. Nothing was changed`)
    const had = store.list().find((x) => x.column === column)
    if (had !== undefined && !replace) return { ...no('draft-exists', `Column ${numberOf(column)} already has a Run again draft that hasn’t been started. Replace it with a new one from the column’s last settings? Nothing was changed`), draft: had.draft } as FlowNo
    // Its last settings: the column's own, else the models its latest round was made and reviewed on (as Evani.App
    // attested them). A model without a version is the one of that family switched on here, when there is just one.
    const s = c.settings
    const r = c.round !== null ? o.ledger.round(c.round) : null
    const attested = (m: unknown): string | null => (typeof m === 'string' && /^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/.test(m) ? m : null)
    const models = await draftModelsNow(d.project, await deps.trusted()).catch(() => null)
    const fit = (m: string | null): string | null => {
      if (m === null || m.includes('@') || !Array.isArray(models)) return m
      const one = models.filter((x) => x.model.split('@')[0] === m)
      return one.length === 1 ? one[0].model : m
    }
    const rb = r?.build as { author?: { model?: unknown } } | null | undefined
    const rv = r?.review as { reviewer?: { model?: unknown } } | null | undefined
    const model = fit(s ? s.model : attested(rb?.author?.model))
    const reviewer = fit(s ? (s.reviewer_model ?? s.model) : attested(rv?.reviewer?.model) ?? model)
    const goal = c.run !== null ? c.run.goal : s?.goal
    const a = draftAgain(d.project, newDraftId(), by, at, { column, block: c.block }, { model, reviewer_model: reviewer, ...(s ? { effort: s.effort, max_rounds: s.max_rounds } : {}), ...(goal !== undefined ? { goal } : {}) })
    if ('refused' in a) return no(a.refused.code, a.refused.words)
    if (had !== undefined) await store.drop(had.draft)
    if (!(await store.put(a.draft))) return no('refused', `This Workshop has ${DRAFTS_MAX} draft columns open already: start or close one first. Nothing was changed`)
    deps.changed(d.project)
    return { ok: true, draft: a.draft.draft, column, replaced: had !== undefined, words: `Column ${numberOf(column)} is set up as a draft in the Workshop, from its last settings: change anything you like, then press Go. Nothing starts before that` }
  }
  // A Run again draft's Go: the column's own Go (goOne, the one dispatch) with the draft's picks, which the column keeps
  // from this run on. The draft goes once the Go is taken; a refusal stays on its card, and the column is as it was.
  async function goDraft(o: Open, d: Desk, store: Drafts, x: DraftRecord, by: string, at: string): Promise<FlowAnswer> {
    const keep = async (code: string, why: string): Promise<FlowNo> => {
      await store.put({ ...x, words: line(`Not started: ${why}`, 'Not started', 400) }).catch(() => false)
      deps.changed(d.project)
      return no(code, why)
    }
    const g = draftGo(x)
    if ('refused' in g) return g.refused.code === 'not-ready' ? no('not-ready', g.refused.words) : keep(g.refused.code, g.refused.words)
    const c = o.ledger.column(g.go.column)
    if (c === null) return keep('no-column', `column ${numberOf(g.go.column)} is no longer in this Workshop: close this draft`)
    const settings = await settingsOf({ ...g.go.settings })
    if (settings === undefined) return keep('bad-arguments', 'the draft has no models')
    if ('ok' in settings) return keep(settings.code, settings.words)
    // Tab 1.5.180: the owner's own note on the draft goes with its Go, for this run only (draftCmd takes only his clicks).
    const a = await goOne(o, d, c, { max: settings.max_rounds, goal: settings.goal ?? null }, by, at, undefined, settings, g.go.note !== undefined && by === 'owner' ? { text: g.go.note, at } : undefined)
    if (!a.ok) return keep(a.code, a.words)
    await store.drop(x.draft)
    deps.changed(d.project)
    return { ...a, draft: x.draft, column: c.column }
  }
  // Confirm (the owner's click, or the lift of Hold all for a draft he confirmed under it): column.add once, or the reason
  // nothing was added, kept on the draft's card. The draft stays until its column is added, or he closes it.
  async function confirmDraft(o: Open, d: Desk, store: Drafts, x: DraftRecord, by: string, at: string): Promise<FlowAnswer> {
    const keep = async (code: string, why: string): Promise<FlowNo> => {
      await store.put(draftRefusedWords(x, why)).catch(() => false)
      deps.changed(d.project)
      return no(code, why)
    }
    const need = draftMissing(x)
    if (need.length) return no('not-ready', `Not added: pick ${need.join(', ')} first`)
    const forms = readBlockForms(d.dir)
    const b = draftBlock(forms, x)
    if ('why' in b) return keep('bad-arguments', b.why)
    // The same block twice stays refused (the owner's default, 25 Nov 2026), naming the column it has.
    const twin = Object.values(o.ledger.columns(d.project)).find((c) => sameBlock(forms, c.block, b.block))
    if (twin) return keep('duplicate', `${b.block} already has column ${numberOf(twin.column)}${twin.block !== b.block ? ` (under its other id ${twin.block})` : ''}: work on it there. Nothing was added; this draft stays open to change or close`)
    const settings = await settingsOf({ model: x.model, ...(x.reviewer_model !== null ? { reviewer_model: x.reviewer_model } : {}), effort: x.effort, max_rounds: x.max_rounds, goal: x.goal })
    if (settings === undefined) return keep('bad-arguments', 'the draft has no models')
    if ('ok' in settings) return keep(settings.code, settings.words)
    // A chosen model that no helper type runs is said plainly; nothing is added on another model (no silent swap).
    const none = await noSeatWorker(d, settings, 'press Confirm again')
    if (none !== null) return keep(none.code, none.words)
    const hold = o.gate.known() === null || o.gate.read().hold.on
    const r = draftConfirm(x, { by, at, hold, block: b.block })
    if ('refused' in r) return keep(r.refused.code, r.refused.words)
    if ('waiting' in r) {
      await store.put(r.waiting)
      deps.changed(d.project)
      return { ok: true, waiting: true, draft: x.draft, words: r.waiting.words }
    }
    const a = await addColumn(o, d, r.add.block, x.confirmed?.by ?? by, r.add.settings)
    if (!a.ok) return keep(a.code, a.words)
    if (a.already === true) return keep('duplicate', `${String(a.words)}: work on it there. Nothing was added; this draft stays open to change or close`)
    await store.drop(x.draft)
    deps.changed(d.project)
    return { ok: true, draft: x.draft, column: a.column, block: r.add.block, words: a.words }
  }
  // Every confirmed draft of a project gets its column once Hold all is off.
  async function flushDrafts(o: Open, project: string): Promise<void> {
    const d = await deskOf(o, project)
    if ('ok' in d) return
    await draftSerial(project, async () => {
      const store = await draftsOf(project)
      for (const x of store.list()) {
        if (x.confirmed === null) continue
        if (o.gate.known() === null || o.gate.read().hold.on) return
        await confirmDraft(o, d, store, x, x.confirmed.by, iso())
      }
    })
  }

  // ---- cmd ----
  // `settings` (tab 1.5.138): the column's own model, effort and rounds. A column set up with them waits, stopped by
  // Evani.App, for the owner's own Go (or Go all, or the orchestrator's Go on his own words): it starts nothing itself.
  // One column made at a time on this PC (28 Nov 2026, the eighth safety review's R1): the "is this item worked on
  // elsewhere?" look and the save of the new column are one step, so two projects adding the same item in the same moment
  // end with one column, and the other gets the plain "elsewhere" answer. Only the look and the save are in line; a new
  // column's own settings are posted after it.
  let adding: Promise<unknown> = Promise.resolve()
  type NewColumn = { made: { column: ColumnRecord; log: { words: string } } }
  function addInLine<T>(fn: () => Promise<T>): Promise<T> {
    const run = adding.then(fn, fn)
    adding = run.catch(() => undefined)
    return run
  }
  async function addColumn(o: Open, d: Desk, block0: string, by: string, settings?: ColumnSettings): Promise<FlowAnswer> {
    const made = await addInLine(() => saveColumn(o, d, block0, by, settings))
    if (!('made' in made) || typeof made.made !== 'object' || made.made === null) return made as FlowAnswer
    const r = (made as NewColumn).made
    if (settings !== undefined) {
      const why = `Set up to run on ${settingsModelWords(settings)} at ${settings.effort}, ${settings.max_rounds} round${settings.max_rounds === 1 ? '' : 's'} a Go: it starts on the owner’s own Go (or Go all)`
      const p = await d.runner.post(r.column.column, { type: 'stop.on', by: 'machine', why }, { who: 'machine' })
      if (!p.ok) return no('ledger', p.words)
    } else if (by === 'sync') {
      // Tab 1.5.190: a column Evani.App adds by itself for a scene's part (sync.ts needColumn) gets the owner's default for
      // new columns, so it never waits on "Pick…". It starts nothing. (A column an agent or a tree run adds with no models
      // runs as before, on the project's helpers or the tree's; a blank one never started is filled when the desk opens
      // and by Go all.)
      await applyDefault(o, d, r.column.column).catch(() => false)
    }
    deps.changed(d.project)
    return { ok: true, already: false, column: r.column.column, words: r.log.words }
  }
  // ---- The default for new columns (tab 1.5.190; columnDefault.ts) ----
  // The owner's kept choice (or Fable 5.2 for both seats at High), as a column's settings, checked as any pick of his is:
  // a trusted Claude model only (settingsOf) that a helper type of this project runs at that effort (noSeatWorker). When
  // it can't run here, why, and no column is filled with it.
  const defaultFile = (): string => columnDefaultFileOf(deps.dir)
  async function columnDefaultNow(d: Desk): Promise<{ settings: ColumnSettings; saved: boolean } | { why: string; saved: boolean; model: string }> {
    const kept = readColumnDefault(defaultFile())
    const c = kept ?? BUILT_IN_DEFAULT
    const s = await settingsOf({ model: c.model, reviewer_model: c.reviewer_model, effort: c.effort, max_rounds: 1 })
    if (s === undefined || 'ok' in s) return { why: s === undefined ? 'it names no model' : s.words, saved: kept !== null, model: c.model }
    const none = await noSeatWorker(d, s, 'pick the models on the column')
    if (none !== null) return { why: none.words, saved: kept !== null, model: c.model }
    return { settings: s, saved: kept !== null }
  }
  // One column with no models of its own and never run gets the default (the machine's settings.set by "default", which
  // the state machine refuses for any column that has its own). Returns whether it was filled.
  async function applyDefault(o: Open, d: Desk, column: string, now0?: Awaited<ReturnType<typeof columnDefaultNow>>): Promise<boolean> {
    const c = o.ledger.column(column)
    if (c === null || !wantsDefault(c) || d.runner.running(column)) return false
    const def = now0 ?? (await columnDefaultNow(d))
    if (!('settings' in def)) return false
    const p = await d.runner.post(column, { type: 'settings.set', by: 'default', settings: def.settings }, { who: 'machine' })
    return p.ok && p.ignored === null
  }
  // Every column of the project the default may fill, filled; how many.
  async function fillDefaults(o: Open, d: Desk): Promise<number> {
    const blank = Object.values(o.ledger.columns(d.project)).filter((c) => wantsDefault(c))
    if (blank.length === 0) return 0
    const def = await columnDefaultNow(d)
    if (!('settings' in def)) return 0
    let n = 0
    for (const c of blank) if (await applyDefault(o, d, c.column, def)) n++
    if (n > 0) deps.changed(d.project)
    return n
  }
  // ---- reference.renew: the owner's Make new reference (tab 1.5.211; renewReference.ts says why and what it keeps) ----
  // Only his own click in the visible tab, after two questions, each answered by a fresh click of his; only for a column of
  // this Workshop whose OWN lock is marked "Needs new reference"; never while it is at work or under Hold all. No agent,
  // the orchestrator (with or without his words), a send, a tree run or the automatic flow can ask, answer or start it.
  const RENEW_NOT_OWNER = 'Make new reference is the owner’s own click in the visible Evani.commons tab: no agent, the orchestrator, a send or the automatic flow can make one, even with his words. Nothing was changed'
  function renewBusy(o: Open, c: ColumnRecord, d: Desk): string | null {
    const no = numberOf(c.column)
    if (o.gate.known() === null) return 'Hold all can’t be read for sure (the log is damaged), so nothing new is made now'
    if (o.gate.read().hold.on) return 'Hold all is on, and nothing new is made while it is: lift it, then press Make new reference'
    if (SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working') || d.runner.running(c.column)) return `Column ${no} is at work: stop it first (or let its run end), then press Make new reference`
    if (c.run !== null && c.stop === null && c.blocked === null && (WORK_STEPS as readonly string[]).includes(c.step)) return `Column ${no} is in the middle of a run: stop it first (or let its run end), then press Make new reference`
    // Every other column of the same block here works from the same lock (the safety review's N1).
    for (const x of Object.values(o.ledger.columns(d.project))) {
      if (x.column === c.column || x.block !== c.block) continue
      const busy = SEAT_ROLES.some((role) => x.seats[role].state === 'starting' || x.seats[role].state === 'working') || d.runner.running(x.column) || (x.run !== null && x.stop === null && x.blocked === null && (WORK_STEPS as readonly string[]).includes(x.step))
      if (busy) return `Column ${numberOf(x.column)} works on the same block and is at work: stop it first (or let its run end), then press Make new reference`
    }
    return null
  }
  // The column's mark now, as the Workshop shows it (an own lock made from its style's earlier picture), or null.
  function renewMarkOf(o: Open, d: Desk, c: ColumnRecord): RenewView | null {
    const checks = checksOf(typeof o.ledger.checkProofs === 'function' ? [...o.ledger.checkProofs(), ...o.ledger.tail(1000)] : o.ledger.tail(1000))
    const previews = openStylePreviews({ ledgerDir: deps.dir, projectRoot: d.dir, roots: deps.styleRoots?.() ?? [], now })
    try {
      return previews.renew({ block: c.block, checked: checks.get(c.column)?.reference ?? null, website: o.ledger.blocks()[c.block]?.live?.reference_sha256 ?? null, home: d.dir, own_renew: true })
    } finally {
      previews.flush()
    }
  }
  function renewDoneView(c: ColumnRecord, words: string): RenewView | null {
    const s = styleOfBlockKey(c.block)
    return s === null ? null : { style: s.id, style_name: s.name, where: 'own', made_from: '', preview_now: '', words }
  }
  async function renewCmd(o: Open, d: Desk, raw: Record<string, unknown>, by: string, at: string): Promise<FlowAnswer> {
    // Nothing but the column and, on the second and third click, the answer to the question asked: no words, no quote.
    const bad = onlyKeys(raw, ['type', 'column', 'confirm'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of reference.renew (column, and confirm: the answer Evani.App gave to the last click)`)
    if (by !== 'owner') return no('not-the-owner', RENEW_NOT_OWNER)
    const column = raw.column
    if (typeof column !== 'string' || !COLUMN_ID_RE.test(column)) return no('bad-arguments', 'reference.renew names its column by id ("<project>:<number>")')
    if (projectOf(column) !== d.project) return no('no-column', `Column ${numberOf(column)} is in ${nameOf(projectOf(column))}’s Workshop, not this project’s. Nothing was changed`)
    if (raw.confirm !== undefined && (typeof raw.confirm !== 'string' || !/^[0-9a-f]{32}$/.test(raw.confirm))) return no('bad-arguments', 'confirm is the answer Evani.App gave to the last click, as it was given')
    const c = o.ledger.column(column)
    if (c === null) return no('no-column', `There is no column ${numberOf(column)} in this project`)
    const mark = renewMarkOf(o, d, c)
    if (mark === null) return no('not-needed', `Column ${numberOf(column)}’s locked reference was not made from an earlier style picture, so it needs no new one. Nothing was changed`)
    if (mark.where !== 'own') return no('website-lock', `Column ${numberOf(column)}’s locked reference is on Evani.app: only your reference replacement there renews it. Nothing was changed here`)
    const lock = ownLockNow(d.dir, c.block)
    if (lock === null) return no('not-needed', `Column ${numberOf(column)} has no own locked reference here. Nothing was changed`)
    if (lock.prompt === '') return no('no-prompt', `Column ${numberOf(column)}’s own lock has no prompt, so no picture can be made for it. Nothing was changed`)
    const job = renewals.view(d.project, c.block)
    if (job?.state === 'making') return no('making', `${job.words}. Nothing more was started`)
    const busy = renewBusy(o, c, d)
    if (busy !== null) return no('busy', `${busy}. Nothing was changed`)
    if (!deps.renewPicture) return no('not-available', 'Make new reference isn’t available in this Evani.App. Nothing was changed')
    const a = renewals.ask({ project: d.project, column, block: c.block, lock: lock.sha256, ...(raw.confirm !== undefined ? { confirm: raw.confirm } : {}) })
    if ('refused' in a) return no('ask-expired', a.refused)
    if ('soon' in a) return { ...no('ask-too-soon', a.soon), ready_in: a.ready_in } as FlowAnswer
    const name = `column ${numberOf(column)} (${c.block})`
    if ('asked' in a) {
      const words =
        a.asked === 1
          ? `Make a new reference for ${name}? ChatGPT makes it from its own prompt with the ${mark.style_name} style picture now; the reference it has now is kept beside it and never deleted. Click again to go on`
          : `Last check: from then on ${name} is scored against the new reference, and a round scored against the old one is reviewed again before anything is sent. Click once more to make it`
      return { ok: true, asked: a.asked, confirm: a.confirm, ready_in: a.ready_in, words } as FlowAnswer
    }
    renewals.start({
      project: d.project,
      column,
      block: c.block,
      home: d.dir,
      lock: lock.sha256,
      prompt: lock.prompt,
      // Checked again just before the new picture takes the old one's place, minutes later (the safety review's N1).
      ready: () => {
        const now2 = o.ledger.column(column)
        return now2 === null ? `column ${numberOf(column)} is gone` : renewBusy(o, now2, d)
      },
      done: async (r) => {
        if (r.ok) {
          // One history line on every column of the block in this project: his action, what replaced what, where the old one is.
          const cols = Object.values(o.ledger.columns(d.project)).filter((x) => x.block === c.block)
          for (const x of cols)
            await o.ledger
              .append({
                at: iso(),
                who: 'owner',
                type: 'lock.renewed',
                column: x.column,
                words: line(`The owner’s Make new reference: the locked reference is now ${r.to.slice(0, 12)}… (made from the ${mark.style_name} style picture now); the one before (${r.from.slice(0, 12)}…) is kept in ${r.backup}. Rounds scored against it are reviewed again before anything is sent.`, 'The owner made a new reference', 400),
                data: { block: c.block, from: r.from, to: r.to, backup: r.backup, asked_on: column, ...(r.note ? { check: line(r.note, '', 200) } : {}), ...(r.check ? { palette_check: r.check } : {}) }
              })
              .catch((error) => console.warn(`[commons] the new reference of ${c.block} could not be written in column ${x.column}’s history: ${line((error as Error)?.message, 'no reason')}`))
        }
        deps.changed(d.project)
      }
    })
    void track(renewals.settled())
    deps.changed(d.project)
    return { ok: true, making: true, words: `Making ${name}’s new reference with ChatGPT; the old one stays the lock until the new one is saved, and is then kept beside it` } as FlowAnswer
  }

  // ---- block.needed (tab 1.5.208; asked.ts) ----
  // The round's own Designer, from its build step: a block or texture the item needs that it has no block for. Never a
  // stand-in: the block becomes its own item (its own column, rounds and reviews), and the item waits for its finished
  // version. Only the helper in the column's Designer seat, only on the round it is building, at most ASKED_PER_ROUND a round.
  const askedStores = new Map<string, AskedStore>()
  function askedOf(project: string): AskedStore {
    let s = askedStores.get(project)
    if (s === undefined) askedStores.set(project, (s = openAsked(deps.dir, project)))
    return s
  }
  const BLOCK_NEEDED_ARGS = 'block.needed takes step_id (your build step’s id), block (its id in the catalogue, “<asset>” or “<asset>@<style>”, when it has one) or name (what it is, when the catalogue has none), kind (object, material or texture) and why (what the reference shows)'
  async function blockNeededCmd(o: Open, d: Desk, raw: Record<string, unknown>, by: string, at: string): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'step_id', 'block', 'name', 'kind', 'why'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of block.needed. ${BLOCK_NEEDED_ARGS}`)
    if (!by.startsWith('helper:')) return no('not-the-designer', 'block.needed is the round’s own Designer’s call, from its build step: nothing was added (the owner adds a column with Add column)')
    const id = readStepId(raw.step_id)
    if (id === null || id.step !== 'build' || !id.round) return no('ignored', 'block.needed names the build step it is asked from (the step id your brief gives, exactly as written): nothing was added')
    if (projectOf(id.column) !== d.project) return no('ignored', 'That step id is for a column of another project: nothing was added')
    const c = o.ledger.column(id.column)
    if (c === null) return no('ignored', 'That step id is for a column that is no longer there: nothing was added')
    if (c.seats.author.agent !== by.slice('helper:'.length)) return no(HANDIN_NOT_EXPECTED, HANDIN_NOT_EXPECTED_WORDS)
    if (c.step !== 'build' || c.round !== id.round) return no('not-this-step', `Column ${numberOf(c.column)} is not building that round: nothing was added`)
    if (isCodeBlock(c.block)) return no('bad-arguments', 'A mechanic’s round asks for no blocks: nothing was added')
    const kind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : ''
    if (!(ASKED_KINDS as readonly string[]).includes(kind)) return no('bad-arguments', BLOCK_NEEDED_ARGS)
    const why = line(raw.why, '', 300)
    if (why.length < 10) return no('bad-arguments', 'why says in a plain line what the reference shows that no block covers (10 characters or more)')
    const style = c.block.slice(c.block.lastIndexOf('@') + 1)
    const cat = readCatalogue(d.dir)
    // The block named: in the catalogue (an asset, or a material by its key), in the item's own style.
    let child: string | null = null
    let name = line(raw.name, '', 120)
    if (raw.block !== undefined) {
      const b0 = typeof raw.block === 'string' ? raw.block.trim() : ''
      const asked = b0.includes('@') ? b0 : `${b0}@${style}`
      if (!BLOCK_RE.test(asked)) return no('bad-arguments', BLOCK_NEEDED_ARGS)
      if (asked.slice(asked.lastIndexOf('@') + 1) !== style) return no('other-style', `${c.block} is ${style}: the block it needs is asked for in that style (${asked.slice(0, asked.lastIndexOf('@'))}@${style}). Nothing was added`)
      const canon = canonicalOf(cat, asked)
      const asset = canon.slice(0, canon.lastIndexOf('@'))
      const known = cat !== null && (cat.assets.has(asset) || [...cat.materials.values()].includes(asset))
      if (known) child = canon
      else if (name === '') name = asset
    }
    if (child === null && name.length < 3) return no('bad-arguments', `The catalogue has no block ${typeof raw.block === 'string' ? `“${line(raw.block, '', 80)}”` : 'named'}: say what it is in name. ${BLOCK_NEEDED_ARGS}`)
    if (child !== null && name === '') name = child.slice(0, child.lastIndexOf('@'))
    if (child === c.block) return no('bad-arguments', 'That is this item’s own block: nothing was added')
    const store = askedOf(d.project)
    const was = store.find(c.block, child ?? name)
    if (was !== null) return { ok: true, already: true, child: was.child, column: was.child_column ?? null, words: `Already asked for: ${was.child_column ? `column ${numberOf(was.child_column)} builds it` : 'the orchestrator was told; it gets its own column once the engine’s catalogue has it'}. Don’t fake it: build the rest of this round and name it as missing in your steps` }
    const round = id.round
    if (store.roundCount(round) >= ASKED_PER_ROUND) return no('too-many', `This round has asked for ${ASKED_PER_ROUND} blocks already, the most one round may: build the rest of the round, name the others as missing in your steps, and the owner can plan the item as a tree. Nothing was added`)
    const agent = by.slice('helper:'.length)
    store.put({ parent: c.block, column: c.column, round, child, name, kind: kind as AskedKind, why, at, by: agent })
    const missingLine = `Don’t fake it or stand anything in for it: build the rest of this round and name ${name} as missing in your steps.`
    if (child === null) {
      // Nothing can build it before the engine has its catalogue row or library entry: the orchestrator is told once.
      void deps.tell(d.project, { column: c.column, block: c.block, code: 'block-needed', words: line(`Column ${numberOf(c.column)} (${c.block}) needs a ${kind} the catalogue has no block for: “${name}” (${why}). Add it as a new block linked under ${c.block} in ${style} (Evani.Dev: docs/ASSET_STUDIO_GUIDE.md “Missing blocks (voxel too)”); the Workshop then adds its own column, and the item waits for its finished version. Nothing was started`, 'A round needs a block the catalogue has not got', 600) }).catch(() => false)
      deps.changed(d.project)
      return { ok: true, already: false, child: null, column: null, words: `The catalogue has no block for “${name}”, so nothing can build it yet: the orchestrator was told, to add it as a new block under ${c.block}. Once it is there it gets its own column, and the item’s next run waits for its finished version. ${missingLine}` }
    }
    // In the catalogue: its own column (the same add as a scene's missing part: the owner's default models for new columns).
    const added = await addColumn(o, d, child, 'sync')
    if (!added.ok) {
      deps.changed(d.project)
      return { ok: true, already: false, child, column: null, words: `${child} is asked for as a part of this item, but its column could not be added now (${line(added.words, 'no reason was given', 200)}): this item’s next check tries again and waits for it. ${missingLine}` }
    }
    const childColumn = String(added.column)
    store.set(c.block, child, { child_column: childColumn })
    // Started at once only as part of the owner's own run of the item, on models that run here, never one only he picks
    // (a ChatGPT account or a model provider), and only a column that never ran. Hold all and the computer queue hold it
    // as they hold any Go.
    let how = 'set up: it starts on the owner’s Go (or Go all)'
    const cc = o.ledger.column(childColumn)
    const parentRun = c.run
    if (cc !== null && parentRun && d.ownerRun?.(c.column) === true && cc.run === null && cc.n === 0) {
      const cs = cc.settings
      const theirs = cs !== undefined ? ownersOnlyModel(cs) : null
      if (cs === undefined) how = 'set up, with no models yet (the default for new columns can’t run here): it starts on the owner’s Go once its models are picked'
      else if (theirs !== null) how = `set up on ${seatModelName(theirs)}, which only the owner starts: it starts on his Go`
      else {
        const go = await goOne(o, d, cc, { max: cs.max_rounds, goal: parentRun.goal }, 'machine', at)
        const r = o.ledger.column(childColumn)?.run
        if (go.ok && r) {
          store.set(c.block, child, { started: { column: childColumn, run: r.id } })
          how = 'started, as part of the owner’s run of this item'
        } else how = `set up, not started (${line(go.ok ? '' : go.words, 'no reason was given', 160)}): it starts on the owner’s Go`
      }
    }
    deps.changed(d.project)
    return { ok: true, already: added.already === true, child, column: childColumn, words: `${child} is built as its own item in column ${numberOf(childColumn)} (${how}). This run goes on with the blocks its check found; the item’s next run waits for its finished version and is built from exactly that one. ${missingLine}` }
  }
  // column.defaults {model, reviewer_model, effort} (tab 1.5.190): the owner's answer to the tab's "Give them" question when
  // Work on this adds an item with several blocks below it. It is kept as the default for new columns from then on (the
  // columns that already have models keep them), and fills the columns here that still have none. Only his own click.
  async function columnDefaultsCmd(o: Open, d: Desk, raw: Record<string, unknown>, by: string, at: string): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'model', 'reviewer_model', 'effort'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of column.defaults (model, reviewer_model, effort)`)
    if (by !== 'owner') return no('not-the-owner', 'The default for new columns is the owner’s own pick in the visible tab: nothing was changed')
    if (typeof raw.model !== 'string' || typeof raw.effort !== 'string') return no('bad-arguments', 'column.defaults names the Designer’s model and the effort')
    const s = await settingsOf({ model: raw.model, reviewer_model: raw.reviewer_model ?? raw.model, effort: raw.effort, max_rounds: 1 })
    if (s === undefined) return no('bad-arguments', 'column.defaults names the Designer’s model and the effort')
    if ('ok' in s) return s
    const none = await noSeatWorker(d, s, 'pick another model')
    if (none !== null) return none
    try {
      await writeColumnDefault(defaultFile(), { model: s.model, reviewer_model: s.reviewer_model ?? s.model, effort: s.effort }, at)
    } catch (error) {
      return no('ledger', line((error as Error)?.message, 'The default could not be kept'))
    }
    const filled = await fillDefaults(o, d)
    deps.changed(d.project)
    const words = `New columns get ${settingsModelWords(s)} at ${s.effort} from now on${filled ? `; ${filled} column${filled === 1 ? '' : 's'} with no models yet ${filled === 1 ? 'has' : 'have'} it now` : ''}. Columns you set yourself keep theirs`
    return { ok: true, default: { model: s.model, reviewer_model: s.reviewer_model ?? s.model, effort: s.effort }, filled, words }
  }
  async function saveColumn(o: Open, d: Desk, block0: string, by: string, settings?: ColumnSettings): Promise<FlowAnswer | NewColumn> {
    const at = iso()
    // One block, one id (blockId.ts; 25 Nov 2026, columns 76 and 112): a column is added under the block's canonical id,
    // and a block that has a column under another of its ids already has its column (no second one is made).
    const forms = readBlockForms(d.dir)
    const block = typeof block0 === 'string' ? canonicalBlock(forms, block0) : block0
    const twin = typeof block === 'string' ? Object.values(o.ledger.columns(d.project)).find((c) => c.block !== block && sameBlock(forms, c.block, block)) : undefined
    if (twin && !Object.values(o.ledger.columns(d.project)).some((c) => c.block === block)) return { ok: true, already: true, column: twin.column, words: `${block} already has column ${numberOf(twin.column)} (under its other id ${twin.block}); column.rekey {column: "${twin.column}"} moves it to ${block}` }
    // One project works on a block at a time (Bible REPO-43, the owner's words of 14 Nov 2026): a block in another
    // project's Workshop that can work on it (its folder holds the blocks' code) gets no column here. A column of a
    // project that cannot work on it holds nothing.
    const mine = Object.values(o.ledger.columns(d.project)).some((c) => c.block === block)
    const held = mine ? undefined : Object.values(o.ledger.columns()).find((c) => sameBlock(forms, c.block, block) && projectOf(c.column) !== d.project && holdsBlock(o, c))
    if (held) return elsewhereNo(o, held, block)
    const r = columnAdd(d.project, block, o.ledger.columns(d.project), o.ledger.columnsEver(d.project), by, at, settings)
    if ('refused' in r) return no(r.refused.code, r.refused.words)
    if ('already' in r) return { ok: true, already: true, column: r.already.column, words: `${block} already has column ${numberOf(r.already.column)}` }
    try {
      await o.ledger.append({ at, who: by, type: r.log.type, words: r.log.words, data: r.log.data, column: r.column.column }, { column: r.column })
    } catch (error) {
      return no('ledger', line((error as Error)?.message, 'The column could not be written'))
    }
    return { made: r }
  }
  // A column's own settings from a call (model, effort, max_rounds, goal), or why not. None of them: undefined.
  async function settingsOf(raw: Record<string, unknown>): Promise<ColumnSettings | undefined | FlowNo> {
    if (raw.model === undefined && raw.reviewer_model === undefined && raw.effort === undefined && raw.max_rounds === undefined && raw.goal === undefined) return undefined
    const list = await deps.trusted()
    // A model named as a Claude model ("opus", "opus@5.5", "Claude Opus 5.5"), a ChatGPT account's ("openai:<id>") or a model
    // provider's ("provider:<model>") (2 Dec 2026, workshopModels.ts). The Designer may be any of them; the Reviewer only one
    // on the trusted list that Evani.App attests (trustedSeat: never loosened here, REPO-09), at its version or newer.
    const anthropic = list.models.filter((x) => x.provider === 'anthropic')
    const trustedWords = `${anthropic.map((x) => `${x.family}${x.min ? ` ${x.min} or newer` : ''}`).join(', ')}${list.models.some((x) => x.provider === 'openai') ? `, or a ChatGPT account’s ${list.models.filter((x) => x.provider === 'openai').map((x) => `${x.family}${x.min ? ` ${x.min} or newer` : ''}`).join(', ')}` : ''}`
    const modelOf = (v: unknown, fallback: string, role: 'Designer' | 'Reviewer'): string | FlowNo => {
      const raw = v === undefined ? fallback : String(v).trim()
      let named: string
      if (raw.startsWith(OPENAI_PREFIX) || raw.startsWith(PROVIDER_PREFIX)) {
        if (seatKindOf(raw) === null) return no('bad-arguments', `“${raw.slice(0, 80)}” is not a model Evani.App can start`)
        named = raw
      } else {
        const m = /^(?:claude[\s-]+)?([a-z]{2,20})(?:[\s@-]?(\d{1,3})(?:\.(\d{1,3}))?)?$/i.exec(raw)
        const family = m ? m[1].toLowerCase() : ''
        if (!m || !(CLAUDE_FAMILIES as readonly string[]).includes(family)) return no('bad-arguments', `model is a Claude model (${CLAUDE_FAMILIES.join(', ')}), “openai:<model>” or “provider:<model>”; a Reviewer is a trusted one: ${trustedWords}`)
        named = m[2] !== undefined ? `${family}@${Number(m[2])}.${Number(m[3] ?? 0)}` : family
      }
      if (role === 'Reviewer' && !trustedSeat(named, list)) return no('bad-arguments', `${seatModelName(named)} can’t be the Reviewer: a Reviewer must be on the trusted list (${trustedWords}), so its score can let a round go to Evani.app. Pick a trusted Reviewer; any capable model can still be the Designer`)
      return named
    }
    const model = modelOf(raw.model, 'opus', 'Designer')
    if (typeof model !== 'string') return model
    // Left out, the Reviewer runs on the Designer's model: so that model must be a trusted one then.
    const reviewer = raw.reviewer_model === undefined ? (trustedSeat(model, list) ? undefined : modelOf(model, model, 'Reviewer')) : modelOf(raw.reviewer_model, model, 'Reviewer')
    if (reviewer !== undefined && typeof reviewer !== 'string') return reviewer
    const effort = raw.effort === undefined ? 'high' : String(raw.effort).trim().toLowerCase().replace(/^(?:x|extra)[\s-]high$/, 'xhigh')
    if (!(EFFORTS as readonly string[]).includes(effort)) return no('bad-arguments', `effort is one of ${EFFORTS.join(', ')}`)
    const max = raw.max_rounds === undefined ? 1 : raw.max_rounds
    if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > 100) return no('bad-arguments', 'max_rounds is a whole number from 1 to 100 (the rounds each Go runs)')
    if (raw.goal !== undefined && raw.goal !== null && !(typeof raw.goal === 'number' && raw.goal >= 10 && raw.goal <= 100)) return no('bad-arguments', 'goal is a total from 10 to 100, or null for none')
    return { model, ...(reviewer !== undefined ? { reviewer_model: reviewer } : {}), effort: effort as ColumnSettings['effort'], max_rounds: max as number, ...(raw.goal !== undefined ? { goal: raw.goal as number | null } : {}) }
  }
  // The orchestrator's Go of a mechanic column on the owner's own words (tab 1.5.138; the owner, 2026-11-24, in Evani.App's
  // chat: "please make sure they run", "You could just start it again"). They count only as Evani.App finds them in his
  // own messages (ORCH-36): in the calling project's chat or the blocks' home's, asking to start or run, naming the
  // mechanics, with nothing of his since that holds. A reply's quoted part is not his; an agent's words never count.
  async function goWords(o: Open, d: Desk, c: ColumnRecord, project: string, said: unknown): Promise<OwnerWords | FlowNo> {
    if (!isCodeBlock(c.block)) return no('not-the-owner', 'The orchestrator’s Go on the owner’s own words is for a mechanic column only: nothing was started')
    if (!deps.ownerAsked) return no('not-the-owner', 'Evani.App cannot check the owner’s words here, so they do not count: nothing was started')
    const ck = await ownerWordsIn(project, d, said, 'go', 'nothing was started')
    if (!ck.ok) return no('not-the-owner', ck.why)
    const mine = ownPartOf(ck.said.text).toLowerCase()
    const name = (mechanicOf(d, c.block)?.m.name ?? '').toLowerCase().split(' (')[0]
    if (!/\bmechanics?\b/.test(mine) && !(name.length >= 4 && mine.includes(name))) return no('not-the-owner', `The owner’s words (“${line(ck.quote, '', 80)}”) do not name the mechanics, so they do not start this column: nothing was started`)
    const hold = o.gate.read().hold
    if (hold.on && hold.by === 'owner' && Date.parse(hold.at) > ck.said.at) return no('not-the-owner', `Hold all was set by the owner himself (${hold.at}) after those words, so they do not start anything: nothing was started`)
    return { quote: ck.quote, at: new Date(ck.said.at).toISOString() }
  }
  // The owner's own words for the orchestrator's Go, Submit or tree (ORCH-36), looked for in his own messages in the
  // calling project's chat and in the blocks' home's (2026-11-24: he talks to Evani.App's orchestrator while the blocks
  // run in Evani.Dev; his "Ok make all blocks you need to to get the system working" was in Evani.App's chat). One check
  // over both: only his real messages, never a quoted part, and a newer message of his in either saying to hold wins.
  async function ownerWordsIn(caller: string, d: Desk, said: unknown, intent: OwnerIntent, none: string): Promise<OwnerWordsCheck> {
    if (!deps.ownerAsked) return { ok: false, why: `Evani.App cannot check the owner’s words here, so they do not count: ${none}` }
    try {
      return await deps.ownerAsked(whereSaid(caller, d.project), said, intent)
    } catch {
      return { ok: false, why: `The owner’s messages could not be read, so his words cannot be checked: ${none}` }
    }
  }
  const gateAnswer = (a: Awaited<ReturnType<Gate['hold']>>): FlowAnswer => (a.ok ? { ok: true, already: a.already, words: a.words } : no(a.code, a.words))

  // The owner's Submit (tab 1.5.131): one click finishes the column's round (or makes one) and sends it by itself when
  // it passes the rules. Only the owner's own click in the visible tab is `owner` (commonsFlow.ts: a real click, never
  // an agent's action), and only it lets the block go on under Hold all; the orchestrator's Submit waits under the
  // hold like everything else, and a helper's is refused. One Submit at a time per project.
  // Tab 1.5.132: the orchestrator's Submit with `why`, the owner's own words, counts as his go for that one block when
  // Evani.App finds those words in his own messages in this project and they ask for submitting (deps.ownerAsked,
  // ORCH-36); words he did not write, words that ask for something else, a newer message of his to hold, or his own Hold
  // all set since, are refused. It lifts that column's stop and passes it under Hold all, as his click does, and nothing
  // else: Hold all stays on, and no other column starts.
  const submitting = new Map<string, Promise<FlowAnswer>>()
  // ---- The owner's re-base (his card answer, 29 Nov 2026; see REPO-09; platform/protocol/commonsRebase.ts) ----
  // The live version's package as Evani.App downloaded it from Evani.app (sync.ts download()), or null when it is not here.
  function livePackageDir(block: string, version: string): string | null {
    if (!BLOCK_RE.test(block) || !/^[0-9a-f]{12}$/.test(version)) return null
    const dir = path.join(deps.dir, 'packages', `${block}-${version}`)
    return fs.existsSync(path.join(dir, 'commons.json')) ? dir : null
  }
  // The block's live version on Evani.app, the round of this PC's that was handed in as it (its receipt), and its package.
  // `full`: the package is read and held to its content hash and to its own record of each file (packageCode), as the
  // engine's `commons verify` holds it; else only its folder is looked for (the card's line).
  type LiveRebase = { round: RoundRecord; version: string; content_hash: string; dir: string; code: PackageCode | null }
  function liveRebaseOf(o: Open, c: ColumnRecord, full: boolean): LiveRebase | { why: string } {
    if (isCodeBlock(c.block)) return { why: 'A code item is never re-packed: it stays in this project' }
    const live = o.ledger.block(c.block)?.live ?? null
    if (live === null) return { why: 'Evani.app has no live version of this block, so there is nothing to re-pack' }
    const round = Object.values(o.ledger.rounds(c.block)).find((r) => r.legacy === undefined && r.pack !== null && r.pack.version === live.version && r.send !== null && r.send.state === 'live') ?? null
    if (round === null || round.pack === null) return { why: `The live version ${live.version} was not handed in from this PC, so its round’s receipt is not here to re-pack it with` }
    if (roundProblem(round) !== null) return { why: 'The live version’s round record can’t be read, so it is not re-packed' }
    // A turned-down round is never re-packed: nor one that carries one.
    for (let r: RoundRecord | undefined = round, n = 0; r !== undefined && n < 8; r = r.rebase?.live.receipt, n++) {
      if (ownerRejection(r.send) !== null) return { why: `Round ${r.n} was turned down by the owner on Evani.app: a turned-down round is never re-packed` }
    }
    const dir = livePackageDir(c.block, live.version)
    if (dir === null) return { why: `The live version ${live.version}’s package is not on this PC yet (Evani.App downloads it when it folds it in), so it can’t be re-packed from it` }
    if (!full) return { round, version: live.version, content_hash: round.pack.content_hash, dir, code: null }
    let files
    try {
      files = packageFiles(dir)
    } catch (error) {
      return { why: `The live version’s package can’t be read: ${line((error as Error)?.message, 'no reason was given')}` }
    }
    if (contentHashOf(files) !== round.pack.content_hash) return { why: `The live version’s package on this PC is not the one Evani.app holds as live (${live.version}), so it is not re-packed from it` }
    // Held to Evani.commons's code checks as they are now before any of its files is written into a worktree and built
    // (docs/evani-commons.md 2.5): a version approved under older checks is not re-packed past the new ones.
    const unchecked = packageCodeProblems(files)
    if (unchecked.length) return { why: `The live version’s code doesn’t pass Evani.commons’s checks, so it is not re-packed: ${line(unchecked[0], 'no reason was given')}` }
    const code = packageCode(files)
    if (typeof code === 'string') return { why: `The live version’s package can’t be checked: ${code}` }
    return { round, version: live.version, content_hash: round.pack.content_hash, dir, code }
  }
  // Was a re-base of this live version sent already (Evani.app takes one per block and live version)?
  const rebaseSentOf = (o: Open, block: string, version: string): RoundRecord | null => Object.values(o.ledger.rounds(block)).find((r) => r.kind === 'rebase' && r.rebase?.live.version === version && r.send !== null) ?? null
  // ---- A live scene's fly-around page (fly.page, flyPage.ts; tab 1.5.210) ----
  // A version the owner's own Evani.App made, on this PC or his other (flyPage.ts madeHereRoundOf): only such a version's package is built here (building runs its code
  // change on this PC); another maker's is its own Evani.App's to send (the security review of 2026-12-09, B1).
  const madeHereRound = (o: Open, block: string, version: string, contentHash: string | null): RoundRecord | null => madeHereRoundOf(o.ledger.rounds(block), version, contentHash)
  // The live package's manifest as last read (by its folder and the file's time), so drawing the board doesn't read it each time.
  const liveManifests = new Map<string, { stamp: string; manifest: unknown }>()
  function liveManifestOf(dir: string): unknown {
    const file = path.join(dir, 'commons.json')
    try {
      const s = fs.statSync(file)
      const stamp = `${s.size}:${s.mtimeMs}`
      const was = liveManifests.get(dir)
      if (was && was.stamp === stamp) return was.manifest
      const manifest: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (liveManifests.size > 500) liveManifests.clear()
      liveManifests.set(dir, { stamp, manifest })
      return manifest
    } catch {
      return null
    }
  }
  // The column's "Send its fly-around page" button, as the tab shows it: only for a scene whose live version the owner's own Evani.App made and
  // whose package is here. `projectDir`: the desk's checkout (which items are scenes), null when it has none.
  function flyPageViewOf(o: Open, c: ColumnRecord, projectDir: string | null): FlyPageView | null {
    const live = o.ledger.block(c.block)?.live ?? null
    if (live === null || !flyPageOffered(o, c.block, live.version, projectDir)) return null
    return { can: true, words: line(`Builds the live version ${live.version}’s fly-around page from its own round on this PC, checks it starts at its render picture’s camera, has a trusted reviewer compare the two, and sends it to Evani.app. It waits there for your Approve beside its render picture; nothing is public before`, '', 300) }
  }
  // The one rule for offering a block's fly-around page (the column's button and Send all alike): a scene whose live version
  // the owner's own Evani.App made, its package here.
  function flyPageOffered(o: Open, block: string, version: string, projectDir: string | null): boolean {
    if (!deps.fly || projectDir === null || isCodeBlock(block)) return false
    if (madeHereRound(o, block, version, null) === null) return false
    const dir = livePackageDir(block, version)
    return dir !== null && isScenePackage(projectDir, liveManifestOf(dir))
  }
  // One block's fly-around page, the column's button's own send (fly.page) and each of Send all's: built and checked as in a
  // trusted round (flyPage.ts sendFlyPage, unchanged), then kept in the book of pages sent (flyAll.ts) when Evani.app kept it.
  // Callers have checked it is the owner's own click.
  async function flyPageOne(o: Open, d: Desk, block: string, fly: NonNullable<FlowDeps['fly']>): Promise<FlyPageAnswer> {
    const a = await sendFlyPage({ site: deps.site, fly: fly(d.dir), madeHere: (b, version, contentHash) => madeHereRound(o, b, version, contentHash) !== null, packagesDir: path.join(deps.dir, 'packages'), projectDir: d.dir, now }, block)
    if (a.ok) await recordFlySent(flySentFileOf(deps.dir), block, { version: a.version, site12: a.site12, at: iso() }).catch((error) => console.warn(`[commons] fly.page ${block}: the book of pages sent could not be written (${(error as Error)?.message ?? error})`))
    return a
  }
  // ---- Send all fly-around pages (fly.page.all, flyAll.ts; tab 1.5.215) ----
  // One run on this PC at a time (each page builds an engine here), kept after it ends so its summary stays on the board.
  let flyAll: { project: string; run: FlyAllRun } | null = null
  // Which blocks Send all would send now, and those it would skip (their page was sent already): every block with a live
  // version whose column would offer its own button.
  function flyAllChoice(o: Open, projectDir: string | null): ReturnType<typeof flyAllPick> {
    const lives = Object.entries(o.ledger.blocks()).flatMap(([block, b]) => (b?.live ? [{ block, version: b.live.version }] : []))
    return flyAllPick({ lives, offered: (block, version) => flyPageOffered(o, block, version, projectDir), sent: readFlySent(flySentFileOf(deps.dir)) })
  }
  function flyAllStateOf(o: Open, projectDir: string | null): FlyAllState | null {
    if (!deps.fly || projectDir === null) return null
    const pick = flyAllChoice(o, projectDir)
    const run = flyAll !== null ? { ...flyAll.run.view(), project: flyAll.project } : null
    if (pick.send.length === 0 && pick.skipped.length === 0 && run === null) return null
    const n = pick.send.length
    const words =
      n === 0
        ? 'Every scene whose live version your own Evani.App made has had its fly-around page sent already: nothing more to send'
        : `Builds and sends the fly-around page of ${n === 1 ? 'the 1 scene' : `all ${n} scenes`} whose live version your own Evani.App made and that has none yet, one after the other, with exactly the checks of each scene’s own “Send its fly-around page”. Each waits for your Approve ${FLY_ALL_WAITING}; nothing is public before`
    return { offer: { count: n, skipped: pick.skipped.length, words: line(words, '', 400), blocks: pick.send.map((x) => x.block) }, run }
  }
  async function flyAllCmd(o: Open, d: Desk, raw: Record<string, unknown>, by: string, type: 'fly.page.all' | 'fly.page.all.stop'): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type'])
    if (bad) return no('bad-arguments', `${type} takes nothing but its type`)
    if (by !== 'owner') return no('not-the-owner', type === 'fly.page.all' ? 'Send all fly-around pages is the owner’s own click in the visible tab: nothing was built or sent' : 'Only the owner’s own click stops Send all fly-around pages: nothing was changed')
    if (type === 'fly.page.all.stop') {
      if (flyAll === null || !flyAll.run.cancel()) return no('not-running', 'Send all fly-around pages isn’t running: nothing was changed')
      deps.changed(flyAll.project)
      return { ok: true, words: 'Send all fly-around pages stops after the page being built now: nothing more starts' }
    }
    const fly = deps.fly
    if (!fly) return no('no-free-fly', 'This Evani.App doesn’t build fly-around pages here: nothing was sent')
    if (flyAll !== null && flyAll.run.view().running) return no('already-running', `Send all fly-around pages is already at work (${flyAll.run.view().done} of ${flyAll.run.view().total} done): nothing more was started`)
    const pick = flyAllChoice(o, d.dir)
    if (pick.send.length === 0) return no('nothing-to-send', pick.skipped.length > 0 ? `Every scene whose live version your own Evani.App made has had its fly-around page sent already (${pick.skipped.length}): nothing was built or sent` : 'No scene here has a live version your own Evani.App made with its package on this PC: nothing was built or sent')
    const project = d.project
    const run = startFlyAll({
      id: newRunId(now(), deps.random),
      items: pick.send,
      skipped: pick.skipped,
      send: (block) => flyPageOne(o, d, block, fly),
      publicFly: (block) => hasPublicFly(deps.site, block),
      now,
      changed: () => deps.changed(project),
      log: (l) => console.log(l)
    })
    flyAll = { project, run }
    void track(run.finished)
    deps.changed(project)
    return { ok: true, words: `Send all fly-around pages started: ${pick.send.length === 1 ? '1 page' : `${pick.send.length} pages`}, one after the other${pick.skipped.length ? ` (${pick.skipped.length} skipped: sent already)` : ''}. Each waits for your Approve ${FLY_ALL_WAITING}; nothing is public before` }
  }
  // The column's re-base round that is packed and waits for the owner's Send, or null.
  function rebaseWaiting(o: Open, c: ColumnRecord): RoundRecord | null {
    const r = c.round !== null ? o.ledger.round(c.round) : null
    if (r === null || r.kind !== 'rebase' || r.pack === null || r.send !== null || !rebaseOk(r.verdict)) return null
    if ((WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null) return null
    return r
  }
  function rebaseViewOf(o: Open, c: ColumnRecord): RebaseView | null {
    if (isCodeBlock(c.block) || (o.ledger.block(c.block)?.live ?? null) === null) return null
    const waiting = rebaseWaiting(o, c)
    if (waiting !== null && waiting.rebase !== undefined) {
      const sent = rebaseSentOf(o, c.block, waiting.rebase.live.version)
      const send = sent !== null ? { can: false, words: `A re-pack of the live version ${waiting.rebase.live.version} was sent already (round ${sent.n}): Evani.app takes one` } : { can: true, words: line(`Round ${waiting.n} is the same look as the live version ${waiting.rebase.live.version}, re-packed on the current engine and scored by a trusted reviewer. Send it to Evani.app, where it waits for your approval`, '', 300) }
      return { can: false, words: 'Re-packed: it waits for your Send', send }
    }
    const l = liveRebaseOf(o, c, false)
    if ('why' in l) return { can: false, words: l.why, send: null }
    const sent = rebaseSentOf(o, c.block, l.version)
    if (sent !== null) return { can: false, words: `A re-pack of the live version ${l.version} was sent already (round ${sent.n}): Evani.app takes one for each live version`, send: null }
    const working = SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working')
    if (working || ((WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null)) return { can: false, words: 'The column is at work: a re-pack starts once it is not', send: null }
    return { can: true, words: `Re-pack the live version ${l.version} (round ${l.round.n}) on the current engine: the same look, its own files unchanged, only the shared engine lines made again. A trusted reviewer scores it; it is sent only on your Send, and goes live only on your approval on Evani.app`, send: null }
  }
  async function rebaseCmd(o: Open, d: Desk, c: ColumnRecord, raw: Record<string, unknown>, by: string, at: string): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'column'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of rebase (column)`)
    // Only the owner's own click in the visible tab: never a helper, the orchestrator, a timer or the heartbeat.
    if (by !== 'owner') return no('not-the-owner', 'A re-pack is the owner’s own click in the visible tab: nothing was started')
    const l = liveRebaseOf(o, c, true)
    if ('why' in l) return no('rebase-no-live', `${l.why}. Nothing was started`)
    const sent = rebaseSentOf(o, c.block, l.version)
    if (sent !== null) return no('rebase-sent', `A re-pack of the live version ${l.version} was sent already (round ${sent.n}): Evani.app takes one. Nothing was started`)
    if (rebaseWaiting(o, c) !== null) return no('busy', 'This column’s re-pack is packed and waits for your Send: nothing new was started')
    const working = SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working') || d.runner.running(c.column)
    if (working || ((WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null)) return no('busy', `Column ${numberOf(c.column)} is at work: a re-pack starts once it is not. Nothing was started`)
    // As the owner's Submit does: his click lifts the column's own stop, and under Hold all lets this one block go.
    const gate = o.gate.read()
    if (Object.hasOwn(gate.stops, c.column)) {
      const lifted = await o.gate.unstop(c.column, by, 'The owner’s re-pack', at)
      if (!lifted.ok) return no(lifted.code, lifted.words)
    }
    let gave = false
    if (gate.hold.on && !(gate.passes !== undefined && Object.hasOwn(gate.passes, c.column))) {
      const p = await o.gate.pass(c.column, by, 'The owner’s re-pack', at)
      if (!p.ok) return no(p.code, p.words)
      gave = !p.already
    }
    const run = { id: newRunId(now(), deps.random), round_cap: c.n + 1, started_by: 'owner' as const, goal: null, rebase: { live: l.version, round: l.round.round, at } }
    const p = await d.runner.post(c.column, { type: 'rebase', run }, { who: by })
    if (!p.ok || p.ignored !== null) {
      if (gave) await o.gate.unpass(c.column, 'machine', 'the re-pack did not start', iso())
      return p.ok ? no('refused', p.ignored as string) : no('ledger', p.words)
    }
    deps.changed(d.project)
    return { ok: true, already: false, words: `Re-pack started: the live version ${l.version} is re-packed on the current engine as round ${c.n + 1}, with the same look. A trusted reviewer scores it; it waits for your Send` }
  }
  // The owner's own Send of a packed re-base: the one hand-in, never tried again by itself.
  async function rebaseSendCmd(o: Open, d: Desk, c: ColumnRecord, raw: Record<string, unknown>, by: string): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'column'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of rebase.send (column)`)
    if (by !== 'owner') return no('not-the-owner', 'A re-pack is sent only on the owner’s own click in the visible tab: nothing was sent')
    const r = rebaseWaiting(o, c)
    if (r === null || r.rebase === undefined) return no('not-packed', 'This column has no re-pack that is packed and waits for your Send: nothing was sent')
    const sent = rebaseSentOf(o, c.block, r.rebase.live.version)
    if (sent !== null) return no('rebase-sent', `A re-pack of the live version ${r.rebase.live.version} was sent already (round ${sent.n}): Evani.app takes one. Nothing was sent`)
    const live = o.ledger.block(c.block)?.live ?? null
    if (live === null || live.version !== r.rebase.live.version) return no('rebase-no-live', `Evani.app’s live version is ${live?.version ?? 'none'} now, not ${r.rebase.live.version}, so this re-pack is not sent`)
    const out = await d.handin.send(r.round, { owner: true })
    if ('records' in out && out.records) {
      const done = 'done' in out ? out.done : 'already' in out ? out.already : {}
      try {
        await o.ledger.append({ at: iso(), who: by, type: 'sent', words: `Round ${r.n} of ${r.block}: the re-pack is sent to Evani.app, waiting for the owner’s approval`, data: { ...(isObj(done) ? done : {}), rebase: true }, column: c.column, round: r.round }, out.records)
      } catch (error) {
        return no('ledger', line((error as Error)?.message, 'The send could not be recorded'))
      }
    }
    deps.changed(d.project)
    if ('refused' in out) return no(out.refused.code, out.refused.words)
    if ('wait' in out) return no('busy', `${line(out.words, 'Evani.app is not ready')}: press Send again later`)
    return { ok: true, already: 'already' in out, words: 'Sent: the re-pack waits on Evani.app for your approval (“Same look, re-packed on the current engine”)' }
  }

  function submitCmd(o: Open, d: Desk, c0: ColumnRecord, raw: Record<string, unknown>, by: string, at: string, caller: string = d.project): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'column', 'why'])
    if (bad) return Promise.resolve(no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of submit (column, why)`))
    if (by !== 'owner' && by !== 'orchestrator') return Promise.resolve(no('not-the-owner', 'Only the owner’s own click (or the orchestrator) submits a round: a helper’s call changes nothing'))
    if (raw.why !== undefined && (typeof raw.why !== 'string' || raw.why.length > 2000)) return Promise.resolve(no('bad-arguments', 'why is the owner’s own words, quoted exactly from his message'))
    const said = by === 'orchestrator' && typeof raw.why === 'string' ? raw.why : undefined
    const column = c0.column
    const before = submitting.get(d.project) ?? Promise.resolve(null as unknown as FlowAnswer)
    const run = before.catch(() => null).then(() => submitNow(o, d, column, by, at, said, caller))
    submitting.set(d.project, run)
    void run.finally(() => {
      if (submitting.get(d.project) === run) submitting.delete(d.project)
    })
    return track(run)
  }
  async function submitNow(o: Open, d: Desk, column: string, by: string, at: string, said?: string, caller: string = d.project): Promise<FlowAnswer> {
    const c = o.ledger.column(column)
    if (c === null) return no('no-column', `There is no column ${numberOf(column)} in this project`)
    const n = Math.max(c.n, 1)
    const round = c.round !== null ? o.ledger.round(c.round) : null
    if (round !== null && c.progress !== null && c.progress.sent && round.send !== null && round.send.state !== 'refused') {
      return no('already-sent', round.send.state === 'live' ? `Round ${round.n} is live on Evani.app already: there is nothing more to send` : `Round ${round.n} is on Evani.app already, waiting for Evani.app approval: there is nothing more to send`)
    }
    // A round the owner turned down is never sent again (Evani.app keeps one hand-in per round): nothing is started for it.
    const rejectedWhy = round !== null ? ownerRejection(round.send) : null
    if (round !== null && rejectedWhy !== null) return no('turned-down', `${rejectedWords({ round: round.n, why: rejectedWhy })}. It is never sent again: press Run again for a new round, and his reason goes into its brief. Nothing was started`)
    // At work on it already: nothing new is started (no second run, no second helper).
    const working = SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working') || d.runner.running(column)
    const gate = o.gate.read()
    const passed = gate.passes !== undefined && Object.hasOwn(gate.passes, column)
    const heldNow = gate.hold.on && !passed
    const active = (WORK_STEPS as readonly string[]).includes(c.step) && c.stop === null && c.blocked === null && !Object.hasOwn(gate.stops, column)
    if (active && (working || !(heldNow && c.wait !== null && c.wait.reason === 'held'))) return { ok: true, already: true, words: `Column ${numberOf(column)} is already at work on round ${n}: it is sent by itself when it passes the rules` }
    // The orchestrator's Submit with the owner's own words: they count only as Evani.App finds them in his messages.
    let words: OwnerWords | undefined
    if (said !== undefined) {
      if (!deps.ownerAsked) return no('not-the-owner', 'Evani.App cannot check the owner’s words here, so they do not count: nothing was changed')
      const ck = await ownerWordsIn(caller, d, said, 'submit', 'nothing was changed')
      if (!ck.ok) return no('not-the-owner', ck.why)
      // His own Hold all set after those words is his newer word.
      if (gate.hold.on && gate.hold.by === 'owner' && Date.parse(gate.hold.at) > ck.said.at) return no('not-the-owner', `Hold all was set by the owner himself (${gate.hold.at}) after the words given (“${line(ck.quote, '', 80)}”), so they do not let this block go on: nothing was changed`)
      words = { quote: ck.quote, at: new Date(ck.said.at).toISOString() }
    }
    const asOwner = by === 'owner' || words !== undefined
    // A trusted re-score needs a helper type on a trusted model.
    const list = await deps.trusted()
    // A round whose picture is gone (tab 1.5.132) is re-shot, then scored again: or, when it cannot be re-shot, the
    // one reason, and nothing starts.
    const gone = round !== null && round.build !== null && goneOf(o, round).length > 0
    const needsScore = gone || round === null || round.build === null || c.progress === null || !scoreTrusted(round, o.ledger.block(c.block), list)
    // A column with its own settings re-scores on its own model and effort (tab 1.5.138).
    if (needsScore && c.settings) {
      const none = await noSeatWorker(d, c.settings, 'press Submit again')
      if (none !== null) return none
    }
    if (needsScore && !c.settings && deps.reviewerWorker && (await deps.reviewerWorker(d.project)) === null) return no('no-trusted-reviewer', NO_TRUSTED_WORDS)
    if (gone && round !== null && round.build !== null) {
      const there = await d.repo.commit(round.build.commit).catch(() => false)
      const key = `${d.project}:${round.build.commit}`
      if (there) commitsGone.delete(key)
      else commitsGone.add(key)
      const bar = reshootBar(round, there)
      if (bar !== null) {
        deps.changed(d.project)
        return no('cannot-reshoot', `Round ${round.n}’s picture is gone and it can’t be re-shot: ${bar}. Nothing was started`)
      }
    }
    // The owner's own Submit lifts the column's stop, as his Go does (and the orchestrator's on his own words).
    if (asOwner && Object.hasOwn(gate.stops, column)) {
      const lifted = await o.gate.unstop(column, by, by === 'owner' ? 'The owner’s Submit' : 'The orchestrator’s Submit, on the owner’s own words', at, words)
      if (!lifted.ok) return no(lifted.code, lifted.words)
    }
    // Under Hold all the owner's click is the go for this one block only: Hold all stays on.
    let gave = false
    if (asOwner && gate.hold.on && !passed) {
      const p = await o.gate.pass(column, by, by === 'owner' ? 'The owner’s Submit' : 'The orchestrator’s Submit, on the owner’s own words', at, words)
      if (!p.ok) return no(p.code, p.words)
      gave = !p.already
    }
    const runId = newRunId(now(), deps.random)
    const p = await d.runner.post(column, { type: 'submit', run: { id: runId, round_cap: Math.max(c.n, 1), started_by: by === 'owner' ? 'owner' : 'agent', goal: null, submit: true }, ...(words ? { owner_words: words } : {}) }, { who: by })
    if (!p.ok || p.ignored !== null) {
      if (gave) await o.gate.unpass(column, 'machine', 'the Submit did not start', iso())
      if (!p.ok) return no('ledger', p.words)
      const now1 = o.ledger.column(column)
      if (now1 !== null && (WORK_STEPS as readonly string[]).includes(now1.step) && now1.stop === null && now1.blocked === null) return { ok: true, already: true, words: line(p.ignored, 'Already at work') }
      return no('refused', p.ignored as string)
    }
    deps.changed(d.project)
    const after = o.ledger.column(column)
    const held = after?.wait?.reason === 'held'
    return { ok: true, run: runId, words: held ? `Column ${numberOf(column)}’s Submit is recorded: it waits for Hold all, like every other block (only the owner’s own click, or his own words, lets one block go on)` : `${words ? `On the owner’s own words (“${line(words.quote, '', 80)}”): ` : ''}Column ${numberOf(column)}: round ${after?.round ? Math.max(after.n, 1) : n + (c.round === null ? 1 : 0)} is checked, scored by a trusted reviewer if it needs it, and sent if it passes the rules${gate.hold.on ? '. Only this block moves: Hold all stays on' : ''}` }
  }

  // ---- Sent by itself: a finished column's trusted, better round (3 Dec 2026, Evani.Dev columns 174, 177, 180) ----
  // The owner's rule (see REPO-09, his cards of 2026-11-07 and 2026-11-21): a round that passes is sent with no click. Columns 174, 177 and 180 finished with their rounds'
  // makers unread; the desk's re-check (reattestAfterOpen) found them trusted and better, and the machine's onAttested then
  // sent nothing, rightly, as it judged on the run's start's numbers. So they waited as "Ready to submit". Now the very run
  // the owner's Submit starts is started for them by Evani.App: it checks Evani.app again first, judges the round against
  // what is live then, runs every trust and Share check (the hand-in's own), and folds, packs and sends it only if it still
  // passes; Evani.app then holds it for the owner's approval as always. Never a second time for a round, whatever that run
  // found (autoSubmit.ts writes its record to disk before the run starts), a pause per asset and style, an hourly cap.
  // Only what the card calls "Ready to submit" (submitOf's last line): a finished run, not stopped, blocked or under Hold all,
  // its round built and never folded, packed or sent (a round folded and never sent is the heartbeat's missed hand-in), not a
  // re-base (only the owner's Send hands one in), not a mechanic, its picture there, scored by a trusted reviewer under the
  // lock this PC last saw, and better than its base. A Submit that finds the lock changed since asks its re-score as the
  // owner's would.
  let autoStore: AutoSubmits | null = null
  const autoSubmits = (): AutoSubmits => (autoStore ??= deps.autoSubmits ?? openAutoSubmits({ file: path.join(deps.dir, 'sync', 'auto-submit.json'), now }))
  // ---- The rounds the old category veto held, checked once more (the owner, 2026-12-07, Evani.Dev, his confirmed brief
  // "Fix beats-live comparison in hand-in gate" and his answer to it: see REPO-09) ----
  // Until then a round lower in any one category than Evani.app's version was held whatever its total (the 9 Nov 2026 rule,
  // its words "not better: lower in …"). Such a round (trusted, held as `lost-to-live` with a higher total than the live one
  // it was judged against) is due for the automatic Submit once more: that Submit checks Evani.app again, judges it against
  // what is live then by the one bar as it is now, and sends it only if it wins there; Evani.app then holds it for the
  // owner's approval. It goes through autoSubmits like any other round: taken once per round, with the pause per asset
  // and style and the hourly cap; a round live or waiting on Evani.app, or folded, packed or sent, never comes here
  // (autoSubmitDue). A round held for a lower or equal total, or for any other reason, stays held.
  const OLD_VETO_RE = /^not better: lower in /
  function heldByOldVeto(c: ColumnRecord, round: RoundRecord): boolean {
    const out = c.outcome
    if (out === undefined || out.round !== c.round || round.round !== c.round || out.state !== 'withheld' || out.code !== 'lost-to-live' || out.scores === undefined) return false
    const mine = out.scores.round
    const live = out.scores.live
    if (typeof mine !== 'number' || typeof live !== 'number' || !Number.isFinite(mine) || !Number.isFinite(live) || Math.round(mine * 10) <= Math.round(live * 10)) return false
    const v = round.verdict
    return v !== null && v.trusted === true && v.beats_base === false && v.not_lower === undefined && typeof v.why === 'string' && OLD_VETO_RE.test(v.why)
  }
  function autoSubmitDue(o: Open, c: ColumnRecord, list: TrustedList): RoundRecord | null {
    if (c.step !== 'done' || c.run === null || c.stop !== null || c.blocked !== null || c.round === null || c.progress === null || c.progress.sent) return null
    if (isCodeBlock(c.block) || o.gate.closed(c.column) !== null) return null
    // Waiting on anything (its research, internet search, credit, the owner's Go under Hold all): not now.
    if (c.wait !== null) return null
    // Decided already as not to be sent (4 Dec 2026, 5.65): it lost to Evani.app's version, or it stays here (a re-pack, a
    // mechanic). Only a new round, or the owner's own Submit, changes that. The one exception: heldByOldVeto, below.
    const round = o.ledger.round(c.round)
    const recheck = round !== null && heldByOldVeto(c, round)
    if (!recheck && c.outcome !== undefined && c.outcome.round === c.round && (c.outcome.state === 'withheld' || c.outcome.state === 'kept')) return null
    if (round === null || round.column !== c.column || round.build === null || round.kind === 'rebase') return null
    if (round.fold !== null || round.pack !== null || round.send !== null) return null
    // Live or waiting for approval on Evani.app already, whatever its own record says (3 Dec 2026, column 172): never again.
    if (onSiteAlready(o.ledger, round) !== null) return null
    // A round held by the old veto carries the old rule's verdict (trusted, beats_base false): its Submit judges it again
    // against what is live then, by the one bar as it is now, and sends it only if it wins there.
    if (!(recheck ? round.verdict?.trusted === true : handInOk(round.verdict)) || !scoreTrusted(round, o.ledger.block(c.block), list)) return null
    if (goneOf(o, round).length > 0) return null
    return round
  }
  // ---- The reconcile pass (4 Dec 2026; see REPO-45; docs/evani-commons.md 5.68) ----
  // When a desk opens, after every library sync (the heartbeat's `beaten`) and on every tab start (its first read of the
  // board; reads come at most once a RECONCILE_READ_GAP_MS apart): each finished column's reviews recorded while their
  // makers could not be read are read again (reattestAfterOpen), then autoSubmitSweep (autoSubmitDue says which rounds;
  // autoSubmit.ts keeps it to once per round). One pass per project at a time.
  // A round folded here and never sent is the heartbeat's missed hand-in, sent by the beat itself.
  // A round's makers are read again at most once a RECONCILE_READ_GAP_MS (a column whose record never shows up is not
  // asked about on every heartbeat).
  const reconcileRuns = new Map<string, Promise<void>>()
  const rereadAt = new Map<string, number>()
  function reconcile(o: Open, d: Desk, _why: 'open' | 'sync' | 'tab'): Promise<void> {
    const was = reconcileRuns.get(d.project)
    if (was) return was
    const run = (async () => {
      if (closed || deps.flow() !== 'new') return
      const t = now()
      const due = Object.values(o.ledger.columns(d.project)).filter((c) => {
        const key = `${c.column}@${c.round ?? ''}`
        if (t - (rereadAt.get(key) ?? -Infinity) < RECONCILE_READ_GAP_MS) return false
        rereadAt.set(key, t)
        return true
      })
      const reads = due.map((c) => reattestAfterOpen(o, d, c).catch(() => undefined))
      await Promise.all(reads)
      if (!closed) await autoSubmitSweep(o, d)
    })().finally(() => {
      if (reconcileRuns.get(d.project) === run) reconcileRuns.delete(d.project)
    })
    reconcileRuns.set(d.project, run)
    return track(run)
  }
  // A tab start reads the board: the pass then, at most once a minute a project (every read after a change is a read too).
  const reconciledRead = new Map<string, number>()
  function reconcileOnRead(o: Open, d: Desk): void {
    const t = now()
    if (t - (reconciledRead.get(d.project) ?? -Infinity) < RECONCILE_READ_GAP_MS) return
    reconciledRead.set(d.project, t)
    void track(reconcile(o, d, 'tab').catch(() => undefined))
  }

  // One sweep of a project's columns at a time; one asked for meanwhile runs once more after it.
  const sweeps = new Map<string, { running: Promise<void>; again: boolean }>()
  const autoTimers = new Map<string, unknown>()
  function autoSubmitSweep(o: Open, d: Desk): Promise<void> {
    const s = sweeps.get(d.project)
    if (s) {
      s.again = true
      return s.running
    }
    const st = { running: Promise.resolve(), again: false }
    st.running = (async () => {
      do {
        st.again = false
        await autoSubmitOnce(o, d)
      } while (st.again && !closed)
    })()
      .catch(() => undefined)
      .finally(() => {
        if (sweeps.get(d.project) === st) sweeps.delete(d.project)
      })
    sweeps.set(d.project, st)
    return track(st.running)
  }
  async function autoSubmitOnce(o: Open, d: Desk): Promise<void> {
    if (closed || deps.flow() !== 'new') return
    if (!Object.values(o.ledger.columns(d.project)).some((c) => c.step === 'done' && c.round !== null && c.progress !== null && !c.progress.sent)) return
    const list = await deps.trusted()
    let soonest: number | null = null
    for (const c0 of Object.values(o.ledger.columns(d.project))) {
      if (closed) return
      // An own item's column (5.77) is never handed in, automatically or otherwise: its rounds stay on this PC.
      if (isOwnBlock(c0.block) || autoSubmitDue(o, c0, list) === null) continue
      const wait = await submitLane(d, () => autoSubmitNow(o, d, c0.column, list))
      if (wait !== null) soonest = soonest === null ? wait : Math.min(soonest, wait)
    }
    // Held back by the pause or the hourly cap: looked at again once that is over.
    if (soonest !== null && !closed && !autoTimers.has(d.project)) {
      autoTimers.set(
        d.project,
        clock.set(() => {
          autoTimers.delete(d.project)
          if (!closed) void autoSubmitSweep(o, d)
        }, soonest + 1000)
      )
    }
  }
  // In the same lane as the owner's Submit (submitCmd): never two Submits of a project racing for one column.
  function submitLane<T>(d: Desk, work: () => Promise<T>): Promise<T> {
    const before = submitting.get(d.project) ?? Promise.resolve(null as unknown as FlowAnswer)
    const run = before.catch(() => null).then(work)
    const mark = run.then(
      () => ({ ok: true }) as FlowAnswer,
      () => ({ ok: true }) as FlowAnswer
    )
    submitting.set(d.project, mark)
    void mark.finally(() => {
      if (submitting.get(d.project) === mark) submitting.delete(d.project)
    })
    return run
  }
  // The automatic Submit of one column, or how long until it may be tried (the pause, the hourly cap); null: nothing to do.
  async function autoSubmitNow(o: Open, d: Desk, column: string, list: TrustedList): Promise<number | null> {
    const c = o.ledger.column(column)
    if (c === null || closed) return null
    const round = autoSubmitDue(o, c, list)
    if (round === null) return null
    if (SEAT_ROLES.some((role) => c.seats[role].state === 'starting' || c.seats[role].state === 'working') || d.runner.running(column)) return null
    const took = autoSubmits().take(round.round, c.block, column)
    if ('done' in took) return null
    if ('wait' in took) return took.wait
    const runId = newRunId(now(), deps.random)
    const p = await d.runner.post(column, { type: 'submit', run: { id: runId, round_cap: Math.max(c.n, 1), started_by: 'agent', goal: null, submit: true } }, { who: 'sync' })
    // Nothing was written: it may be taken again. A Submit the machine ignored was written (its line), and counts as the
    // round's one try: taking it again would only write that line again and again.
    if (!p.ok) autoSubmits().release(round.round)
    deps.changed(d.project)
    return null
  }

  // A Build tree run (tab 1.5.133; treeRun.ts says how it runs), asked from any project and run on the tree's desk `d`
  // (treeDeskOf). The owner's own click starts it; the orchestrator only with the owner's own words in `why`, which
  // Evani.App finds in his messages in the calling project or the home; a helper never.
  const TREE_KEYS = ['type', 'block', 'style', 'model', 'effort', 'max_rounds', 'why']
  const TREE_ARGS = 'tree takes block ("<asset>" with style, or "<asset>@<style>"), and model (a trusted Claude model, e.g. "opus" or "opus@5.5"), effort (low, medium, high, xhigh, max), max_rounds (1 to 100) and why (the owner’s own words)'
  async function treeCmd(o: Open, d: Desk, raw: Record<string, unknown>, by: string, caller: string = d.project): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, TREE_KEYS)
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of tree. ${TREE_ARGS}`)
    if (by !== 'owner' && by !== 'orchestrator') return no('not-the-owner', 'Only the owner’s own click, or the orchestrator with his own words, starts a tree: a helper’s call changes nothing')
    // The block: "<asset>@<style>", or the asset and its style.
    const named = typeof raw.block === 'string' ? raw.block.trim() : ''
    const style = raw.style === undefined ? null : typeof raw.style === 'string' ? raw.style.trim().toLowerCase() : ''
    const root = named.includes('@') ? named : style ? `${named}@${style}` : ''
    if (!BLOCK_RE.test(root) || (named.includes('@') && style !== null && root.slice(root.lastIndexOf('@') + 1) !== style)) return no('bad-arguments', TREE_ARGS)
    // The model: a trusted Claude model of the list (never another provider), at least its trusted version.
    const list = await deps.trusted()
    const m = /^(?:claude[\s-]+)?([a-z]{2,20})(?:[\s@-]?(\d{1,3}(?:\.\d{1,3})?))?$/i.exec(raw.model === undefined ? 'opus' : String(raw.model).trim())
    const family = m ? m[1].toLowerCase() : ''
    const trusted = list.models.find((x) => x.provider === 'anthropic' && x.family === family)
    if (!m || !trusted) return no('bad-arguments', `model is a trusted Claude model: ${list.models.filter((x) => x.provider === 'anthropic').map((x) => `${x.family}${x.min ? ` ${x.min} or newer` : ''}`).join(', ')}`)
    const vers = (s: string): number[] => s.split('.').map(Number)
    const asked = m[2] ?? ''
    if (asked && trusted.min) {
      const [a, b] = [vers(asked), vers(trusted.min)]
      if (a[0] < b[0] || (a[0] === b[0] && (a[1] ?? 0) < (b[1] ?? 0))) return no('bad-arguments', `${trusted.name} ${asked} is not on the trusted list (${trusted.min} or newer)`)
    }
    const effort = raw.effort === undefined ? 'high' : String(raw.effort).trim().toLowerCase().replace(/^x[\s-]high$/, 'xhigh').replace(/^extra[\s-]high$/, 'xhigh')
    if (!(EFFORT_ORDER as readonly string[]).includes(effort)) return no('bad-arguments', `effort is one of ${EFFORT_ORDER.join(', ')}`)
    const max = raw.max_rounds === undefined ? 1 : raw.max_rounds
    if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > 100) return no('bad-arguments', 'max_rounds is a whole number from 1 to 100 (the rounds each block runs, added to the rounds it has finished)')
    // The owner's own words: found in his own messages in this project, asking for a tree, and not taken back since.
    let words: { given: string; quote: string; at: string; from?: string } | null = null
    if (by === 'orchestrator') {
      if (!deps.ownerAsked) return no('not-the-owner', 'The orchestrator starts a tree only with the owner’s own words, and Evani.App cannot check them here: nothing was started')
      const said = await ownerWordsIn(caller, d, raw.why, 'tree', 'nothing was started')
      if (!said.ok) return no('not-the-owner', said.why)
      // `from`: the calling project, whose chat (with the home's) his words are checked in again before each block.
      words = { given: String(raw.why), quote: said.quote, at: new Date(said.said.at).toISOString(), ...(caller !== d.project ? { from: caller } : {}) }
      const hold = o.gate.read().hold
      if (hold.on && hold.by === 'owner' && hold.at > words.at) return no('not-the-owner', `The owner set Hold all after those words (${hold.at}), so they no longer start anything: nothing was started`)
    }
    // The helper type its authors and reviewers run on.
    let worker: string | null = null
    if (deps.treeWorker) {
      worker = await deps.treeWorker(d.project, { family, min: asked || trusted.min, effort })
      const where = caller === d.project ? 'this project' : `${nameOf(d.project)} (where the tree runs)`
      if (worker === null) return no('no-trusted-worker', `No helper type of ${where} runs ${trusted.name}${asked ? ` ${asked}` : ''} at ${effort}: switch one on for ${where} in Settings, then ask again`)
    }
    const t = treeOf(readCatalogue(d.dir), root)
    if (!t.ok) return no(t.code, t.words)
    const a = await track(d.tree.begin({ root, plan: t.plan, model: asked ? `${family}@${asked}` : family, effort, worker, max_rounds: max as number, by, words }))
    if (!a.ok) return no(a.code, a.words)
    deps.changed(d.project)
    return { ok: true, already: a.already, tree: a.tree.id, order: a.tree.order, missing: a.tree.missing, blocked: a.tree.blocked, words: a.words }
  }

  // A Go's run settings: max_rounds (1 to 100, 1 when left out) and goal (10 to 100, or none); null when unreadable.
  function runSettings(raw: Record<string, unknown>): { max: number; goal: number | null } | null {
    const max = raw.max_rounds === undefined ? 1 : raw.max_rounds
    const goal = raw.goal === undefined ? null : raw.goal
    if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > 100 || !(goal === null || (typeof goal === 'number' && goal >= 10 && goal <= 100))) return null
    return { max: max as number, goal: goal as number | null }
  }
  // One column's Go.
  // `words`: the owner's own words the orchestrator's Go was checked on (goWords): his Go for this one column, which also
  // lets it go on under Hold all for its run (Hold all stays on for every other column).
  // `settings` (tab 1.5.159): a Run again draft's picks. The Go carries them, the column keeps them from this run on, and
  // a seat whose model or effort they change gets a fresh helper on the new one (its idle helper is never woken for it).
  // `note` (tab 1.5.180): the owner's own note on his Run again draft, for this run (the machine's go `owner_note`).
  async function goOne(o: Open, d: Desk, c: ColumnRecord, s0: { max: number; goal: number | null }, by: string, at: string, words?: OwnerWords, settings?: ColumnSettings, note?: { text: string; at: string }): Promise<FlowAnswer> {
    const column = c.column
    // A column with its own settings (tab 1.5.138) runs its own rounds and goal, whatever the Go's header says.
    const cs = settings ?? c.settings
    const s = cs ? { max: cs.max_rounds, goal: cs.goal !== undefined ? cs.goal : s0.goal } : s0
    if (cs) {
      const none = await noSeatWorker(d, cs, 'press Go again')
      if (none !== null) return none
    }
    const asOwner = by === 'owner' || words !== undefined
    // A Go is not a Submit: under Hold all it never rides on a pass the owner's Submit gave this column.
    if (o.gate.passed(column) && words === undefined) await o.gate.unpass(column, 'machine', 'a Go is not a Submit', at)
    // The owner's own Go lifts the column's stop first; nobody else's does (but the orchestrator's on his own words).
    if (asOwner && Object.hasOwn(o.gate.read().stops, column)) {
      const lifted = await o.gate.unstop(column, by, words ? 'The orchestrator’s Go, on the owner’s own words' : 'The owner’s Go', at, words)
      if (!lifted.ok) return no(lifted.code, lifted.words)
    }
    let gave = false
    if (words !== undefined && o.gate.read().hold.on && !o.gate.passed(column)) {
      const pass = await o.gate.pass(column, by, 'The orchestrator’s Go, on the owner’s own words', at, words)
      if (!pass.ok) return no(pass.code, pass.words)
      gave = !pass.already
    }
    const unfinished = (WORK_STEPS as readonly string[]).includes(c.step) && c.round !== null && c.progress !== null
    const run = { id: newRunId(now(), deps.random), round_cap: (unfinished ? c.n - 1 : c.n) + s.max, started_by: by === 'owner' ? ('owner' as const) : ('agent' as const), goal: s.goal }
    // Marked before the Go is posted (its first helper start may follow at once), and taken back if it is not taken.
    const marked = settings !== undefined ? markFreshSeats(column, c.settings, settings) : []
    const p = await d.runner.post(column, { type: 'go', run, ...(words ? { owner_words: words } : {}), ...(settings !== undefined ? { settings } : {}), ...(note !== undefined && by === 'owner' ? { owner_note: note } : {}) }, { who: by })
    if (!p.ok || p.ignored !== null) {
      for (const k of marked) freshSeats.delete(k)
      if (gave) await o.gate.unpass(column, 'machine', 'the Go did not start', iso())
      return p.ok ? no('refused', p.ignored as string) : no('ledger', p.words)
    }
    return { ok: true, run: run.id, round_cap: run.round_cap, words: `${words ? `On the owner’s own words (“${line(words.quote, '', 80)}”): ` : ''}Column ${numberOf(column)} runs up to round ${run.round_cap}${cs ? ` on ${settingsModelWords(cs)} at ${cs.effort}` : ''}${gave ? '. Only this column moves: Hold all stays on' : ''}` }
  }
  // The seats ("<column>#<role>") whose model or effort a Run again draft's Go changed: their next helper is a fresh one
  // on the new helper type (starter.ts `fresh`), never the idle helper of the old one woken. Kept while Evani.App runs.
  const freshSeats = new Set<string>()
  function markFreshSeats(column: string, was: ColumnSettings | undefined, now1: ColumnSettings): string[] {
    const of = (s: ColumnSettings, role: SeatRole): string => `${role === 'reviewer' && s.reviewer_model !== undefined ? s.reviewer_model : s.model}|${s.effort}`
    const added: string[] = []
    for (const role of SEAT_ROLES) {
      const k = `${column}#${role}`
      if (was !== undefined && of(was, role) === of(now1, role)) continue
      if (!freshSeats.has(k)) added.push(k)
      freshSeats.add(k)
    }
    return added
  }
  // Go all: the owner's one click is his own Go on every stopped column of this project (the migration stopped them
  // all, "it starts again on the owner’s own Go"). Only his click: an agent's go.all starts nothing. A blocked column
  // keeps its Retry, and a running, finished or never-started one is left as it is, so nothing starts that his Go on
  // that card would not have started. Under Hold all each Go lifts the column's stop and its run waits for the lift.
  // Tab 1.5.190 (the owner, 1 Dec 2026: "I also then went to click Go All, thinking that that would queue them up, I don't
  // think it worked"): Go all also starts every column that was never started (a scene's parts came in that way, never
  // stopped, so Go all passed them by and said so only in a line the tab then cleared). Still never a running, finished
  // or blocked one. A never-started column with no models of its own gets the default for new columns first; one that
  // still has none (the default can't run here) is skipped, and the answer names it and why. Every answer says how many
  // went and which were skipped (`skipped`, with each one's reason).
  // The first of a column's models that runs on a ChatGPT account or a model provider (not Claude), or null.
  const ownersOnlyModel = (cs: ColumnSettings): string | null => [cs.model, cs.reviewer_model].find((m): m is string => m !== undefined && seatKindOf(m) !== 'anthropic') ?? null
  // Whether the owner picked the column's models himself: his own pick, or his kept default for new columns.
  const ownerPicked = (c: ColumnRecord): boolean => c.settings_by === 'owner' || c.settings_by === 'default'
  async function goAll(o: Open, d: Desk, s: { max: number; goal: number | null }, by: string, at: string): Promise<FlowAnswer> {
    if (by !== 'owner') return no('not-the-owner', 'Go all is the owner’s own click in the visible tab: nothing was started')
    const stops = o.gate.read().stops
    const fresh = (c: ColumnRecord): boolean => c.stop === null && !Object.hasOwn(stops, c.column) && c.n === 0 && c.round === null && c.run === null && c.step === 'idle' && !d.runner.running(c.column)
    const list = Object.values(o.ledger.columns(d.project))
      .filter((c) => c.blocked === null && (c.stop !== null || Object.hasOwn(stops, c.column) || fresh(c)))
      .sort((a, b) => numberOf(a.column) - numberOf(b.column))
    if (list.length === 0) return { ok: true, started: [], refused: [], skipped: [], words: 'Go all: no column is waiting to start (running, finished and blocked columns are left as they are), so nothing was started' }
    const started: string[] = []
    const refused: { column: string; words: string }[] = []
    let def: Awaited<ReturnType<typeof columnDefaultNow>> | null = null
    for (const c0 of list) {
      let c = c0
      if (fresh(c) && c.settings === undefined) {
        def ??= await columnDefaultNow(d)
        if ('settings' in def) await applyDefault(o, d, c.column, def)
        c = o.ledger.column(c.column) ?? c
        if (c.settings === undefined) {
          refused.push({ column: c.column, words: `no Designer or Reviewer model is picked${'why' in def ? `, and the default for new columns can’t run here (${line(def.why, '', 160)})` : ''}: pick them on its row, then press Go` })
          continue
        }
      }
      // A column on a ChatGPT account's or a model provider's model goes only when the owner picked that model himself
      // (3 Dec 2026): Go all never starts one an agent set up.
      const others = c.settings !== undefined ? ownersOnlyModel(c.settings) : null
      if (others !== null && !ownerPicked(c)) {
        refused.push({ column: c.column, words: `it runs on ${seatModelName(others)}, which you didn’t pick yourself: pick its models on its row, then press Go` })
        continue
      }
      const a = await goOne(o, d, c, s, by, at)
      if (a.ok) started.push(c.column)
      else refused.push({ column: c.column, words: a.words })
    }
    deps.changed(d.project)
    const n = (x: string[]): string => x.map((c) => numberOf(c)).join(', ')
    const held = o.gate.read().hold.on ? ': Hold all is on, so they start once it is lifted' : ''
    const skippedWords = refused.length ? `. Skipped ${refused.map((r) => `column ${numberOf(r.column)} (${line(r.words, 'it was refused', 200)})`).join('; ')}` : ''
    const words = started.length
      ? `Go all: ${started.length} column${started.length === 1 ? '' : 's'} queued (${n(started)})${held}${skippedWords}`
      : `Go all started nothing${skippedWords}`
    const skipped = refused.map((r) => ({ column: r.column, words: r.words }))
    if (started.length) return { ok: true, started, refused, skipped, words: line(words, 'Go all', 1200) }
    // Nothing went: a refusal, with every skipped column and its reason (not cut to one line's length).
    const none: FlowNo & { started: string[]; refused: typeof refused; skipped: typeof skipped } = { ok: false, code: 'refused', words: line(words, 'Go all started nothing', 1200), started, refused, skipped }
    return none
  }

  // A closed column's seats (25 Nov 2026, Evani.Dev column 96: "still at work" long after its helper was closed): a column
  // that is stopped, held or blocked starts nothing, so a seat the record still has at work is checked against the host.
  // A helper whose turn is over, or that is closed, archived, stopped or gone, lets its seat go (its line in the log only:
  // the column's step and tries are not touched); a helper at work, or one the host cannot speak for, is left alone, so
  // stopping a column never kicks a live helper: its seat frees itself when its turn ends. Returns the column as it is now.
  async function settleSeats(o: Open, d: Desk, c: ColumnRecord, anyColumn = false): Promise<ColumnRecord> {
    const closedNow = o.gate.closed(c.column) !== null || c.stop !== null || c.blocked !== null
    if (!closedNow && !anyColumn) return c
    let any = false
    for (const role of SEAT_ROLES) {
      const seat = c.seats[role]
      if (seat.agent === '' || (seat.state !== 'starting' && seat.state !== 'working')) continue
      let got: Awaited<ReturnType<Starter['reconcile']>> = null
      try {
        got = await d.starter.reconcile({ column: c.column, role })
      } catch {
        got = null
      }
      if (got !== null && (await d.runner.seatSettled(c.column, role, got.agent, got.to))) any = true
    }
    if (!any) return c
    deps.changed(d.project)
    return o.ledger.column(c.column) ?? c
  }

  // column.rekey (25 Nov 2026, Evani.Dev columns 96, 102 and 108): a column kept under another id of its block (the
  // engine's short material key, blockId.ts) moves to the block's canonical id. Every round it made stays under the old id
  // and is never sent (handin.ts alias-id); from now on its block, online check, prompt (<canonical id>/prompt),
  // reference, briefs, reviews, packs and sends are the canonical id's. It starts and wakes nothing and spends nothing,
  // so it needs no owner's words; the owner's Go or Submit makes its next round. The owner or the orchestrator.
  async function rekeyColumn(o: Open, d: Desk, c: ColumnRecord, raw: Record<string, unknown>, by: string, at: string): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'column'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of column.rekey (column)`)
    if (by !== 'owner' && by !== 'orchestrator') return no('not-the-owner', 'Only the owner or the orchestrator can move a column to its block’s canonical id')
    const n = numberOf(c.column)
    c = await settleSeats(o, d, c)
    const to = canonicalBlock(readBlockForms(d.dir), c.block)
    if (to === c.block) return no('already-canonical', `Column ${n} is under its block’s canonical id (${c.block}) already: nothing was moved`)
    const twin = Object.values(o.ledger.columns(d.project)).find((x) => x.column !== c.column && x.block === to)
    if (twin) return no('refused', `Column ${numberOf(twin.column)} already works on ${to}: a block has one column, so column ${n} stays under ${c.block}. Nothing was moved`)
    const r = columnRekey(c, to, o.gate.known(), { by, running: d.runner.running(c.column), at })
    if ('refused' in r) return no(r.refused.code, r.refused.words)
    try {
      await o.ledger.append({ at, who: by, type: r.log.type, words: r.log.words, data: r.log.data, column: c.column }, { column: r.column })
    } catch (error) {
      return no('ledger', line((error as Error)?.message, 'The column could not be moved'))
    }
    // The old id's claim on Evani.app is let go of; the canonical id is claimed at the column's next online check.
    void track(d.sync.release(c.block).catch(() => false))
    deps.changed(d.project)
    return { ok: true, column: c.column, from: c.block, to, words: r.log.words }
  }

  // ---- Start again and Put back (startAgain.ts; 10 Dec 2026) ----
  // The block's own files are in the blocks' home (else this desk's folder). Only the owner's own click in the tab, which
  // asks him twice; the owner's order of 10 Dec 2026 runs by itself (startAgainOrders).
  const startAgainDeps = (o: Open, d: Desk): StartAgainDeps => {
    const h = homeOf()
    const home = (h !== null ? deps.projectDir(h) : null) ?? d.dir
    return { ledger: o.ledger, home, refs: deps.refStore ?? null, log: (l) => console.log(l), look: { pidStarted: realPidStarted } }
  }
  // A Start again or Put back left half-done (the app closed mid-run) is finished or undone when the desk opens.
  async function startAgainRecover(o: Open, d: Desk): Promise<void> {
    try {
      const r = await recoverStartAgain(startAgainDeps(o, d))
      if (!r.ok) console.warn(`[commons] ${r.words}`)
      else if (r.words !== null) deps.changed(d.project)
    } catch (error) {
      console.warn(`[commons] Start again’s recovery: ${line((error as Error)?.message, 'it failed')}`)
    }
  }
  async function startAgainCmd(o: Open, d: Desk, raw: Record<string, unknown>, by: string, at: string, type: 'block.retire' | 'block.restore'): Promise<FlowAnswer> {
    const bad = onlyKeys(raw, ['type', 'block', 'why'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of ${type} (block, why)`)
    if (by !== 'owner') return no('not-the-owner', type === 'block.retire' ? 'Only the owner’s own click starts an item again: nothing was retired' : 'Only the owner’s own click puts an item back: nothing was put back')
    if (typeof raw.block !== 'string' || !BLOCK_RE.test(raw.block)) return no('bad-arguments', `${type} names its block (“<asset>@<style>”)`)
    const why = line(raw.why, type === 'block.retire' ? 'The owner’s Start again in the Evani.commons tab' : 'The owner’s Put back in the Evani.commons tab', 400)
    const a = type === 'block.retire' ? await startAgain(startAgainDeps(o, d), { block: raw.block, at, who: 'owner', why }) : await putBack(startAgainDeps(o, d), { block: raw.block, at, who: 'owner', why })
    if (!a.ok) return no(a.code, a.words)
    deps.changed(d.project)
    return { ok: true, words: a.words }
  }
  // The owner's orders (START_AGAIN_ORDERS), in the blocks' home only: each block once ever; one with a column waits.
  async function startAgainOrders(o: Open, d: Desk): Promise<void> {
    const h = homeOf()
    if (h === null || d.project !== h) return
    try {
      const runs = await runStartAgainOrders(startAgainDeps(o, d), iso())
      for (const r of runs) console.log(`[commons] Start again ${r.block}: ${r.done ?? r.refused ?? r.waiting ?? ''}`)
      if (runs.some((r) => r.done !== undefined)) deps.changed(d.project)
    } catch (error) {
      console.warn(`[commons] Start again orders: ${line((error as Error)?.message, 'they failed')}`)
    }
  }

  // ---- One press, one action (tab 1.5.200, presses.ts) ----
  // The owner's buttons go through cmd(): a press that arrives again (ten fast clicks, a tab reloaded mid-action) joins the
  // first while it is on its way, or is answered from it on the state it left. Every check of the command runs as before.
  const presses = openPresses(pressesFileOf(deps.dir), { now })
  // A press's target as it stands: what a repeat is compared with (its column and the gate's word on it, its draft, its
  // block's columns, Hold all, or this project's columns for Go all).
  async function pressState(o: Open, t: PressTarget): Promise<string> {
    const g = o.gate.read()
    const parts: unknown[] = [t.type]
    if (t.column !== undefined) parts.push(o.ledger.column(t.column), g.stops[t.column] ?? null, g.passes?.[t.column] ?? null)
    if (t.type.startsWith('draft.')) {
      const ds = await draftsOf(t.project).catch(() => null)
      parts.push(ds === null ? null : t.draft !== undefined ? ds.get(t.draft) : ds.list().filter((x) => (t.column === undefined || x.column === t.column) && (t.block === undefined || `${x.asset}@${x.style}` === t.block)).map((x) => x.draft))
    }
    if (t.block !== undefined) parts.push(Object.values(o.ledger.columns(t.project)).filter((c) => c.block === t.block).map((c) => c.column))
    if (t.type === 'hold' || t.type === 'lift') parts.push(g.hold)
    if (t.type === 'go.all') parts.push(Object.values(o.ledger.columns(t.project)).map((c) => [c.column, c.step, c.run?.id ?? null, c.blocked !== null]), g.stops, g.hold.on)
    return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  }
  async function cmd(project: string, raw: unknown, by: string): Promise<FlowAnswer> {
    const p = deps.flow() === 'new' ? pressOf(project, raw, by) : null
    if (p === null) return cmdOnce(project, raw, by)
    let o: Open
    try {
      o = await open()
    } catch (error) {
      return ledgerNo(error)
    }
    return presses.press(p, () => pressState(o, p.target), () => cmdOnce(project, raw, by))
  }

  async function cmdOnce(project: string, raw: unknown, by: string): Promise<FlowAnswer> {
    if (deps.flow() !== 'new') return no('flow-off', 'The new Evani.commons flow is not switched on: nothing was changed')
    if (!isObj(raw) || typeof raw.type !== 'string' || !(FLOW_COMMANDS as readonly string[]).includes(raw.type)) return no('bad-arguments', `A command names its type: ${FLOW_COMMANDS.join(', ')}`)
    if (typeof by !== 'string' || !(by === 'owner' || by === 'orchestrator' || /^helper:[A-Za-z0-9._:-]{1,100}$/.test(by))) return no('bad-arguments', 'Evani.App could not tell who is asking')
    const type = raw.type as FlowCommand
    let o: Open
    try {
      o = await open()
    } catch (error) {
      return ledgerNo(error)
    }
    const at = iso()
    const why = line(raw.why, '', 200)
    // Hold all is for every project of this PC: it needs no engine checkout.
    if (type === 'hold' || type === 'lift') {
      const bad = onlyKeys(raw, ['type', 'why'])
      if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of ${type} (why)`)
      const a = await o.gate.hold(type === 'hold', by, why, at)
      if (a.ok && type === 'lift') for (const d of o.desks.values()) d?.repair.wake()
      // Hold all is only a pause (the owner, 26 Nov 2026: "hold all is pause as soon as it is released normal process
      // resumes"): what the heartbeat kept back under it (missed hand-ins, live versions to fold in, the one-time
      // re-check, receipts) carries on now, not at the next 30-minute beat; then each tree run looks again. The sends go
      // through the same hand-in as always: once per round, within Evani.app's limits.
      if (a.ok && !a.already && type === 'lift') {
        for (const d of o.desks.values()) {
          if (!d) continue
          void track(d.sync.heartbeat().then(() => d.tree.step()).catch(() => undefined).then(() => autoSubmitSweep(o, d)).then(() => deps.changed(d.project)))
        }
      }
      // Drafts the owner confirmed under Hold all get their column now (tab 1.5.153): column.add, once each.
      if (a.ok && type === 'lift') for (const p of new Set([project, ...o.desks.keys()])) void track(flushDrafts(o, p).catch(() => undefined))
      for (const p of o.desks.keys()) deps.changed(p)
      deps.changed(project)
      return gateAnswer(a)
    }
    // The Tree is the same from every project: a tree run asked from any project runs on the tree's desk (Bible REPO-43).
    if (type === 'tree') {
      const td = await treeDeskOf(o, project)
      return 'ok' in td ? td : treeCmd(o, td, raw, by, project)
    }
    // The Workshop is this project's own: every other command acts on its own columns only. A project with none (its
    // folder does not hold the blocks' code) has one route into the home's: the orchestrator's Submit or Go with the
    // owner's own words (ownerRouteOf).
    // The orchestrator's Submit or Go naming a column of the blocks' home, from a project without the code, on the owner's
    // own words (ownerRouteOf) goes there, whether or not this project works in Evani.App's own copy.
    const home0 = homeOf()
    const ownDir = deps.projectDir(project)
    const checkout = ownDir !== null && fs.existsSync(path.join(ownDir, 'catalog', 'procedural'))
    const toHome = !checkout && home0 !== null && home0 !== project && (type === 'submit' || type === 'go') && typeof raw.column === 'string' && COLUMN_ID_RE.test(raw.column) && projectOf(raw.column) === home0
    // Adding (a draft or a column, the owner's or the orchestrator's) fetches Evani.App's own copy of the blocks' code when
    // this project's folder doesn't hold it (the owner, 28 Nov 2026; REPO-43).
    const adds = ((type === 'draft.add' && raw.column === undefined) || type === 'column.add') && (by === 'owner' || by === 'orchestrator')
    const own = toHome ? no('not-an-engine-checkout', 'This project’s Workshop does not hold that column') : await deskOf(o, project, adds)
    // A draft column is this project's own Workshop's (tab 1.5.153): a project with no columns of its own has no drafts.
    if ((DRAFT_COMMANDS as readonly string[]).includes(type)) {
      if ('ok' in own) return own.code === 'not-an-engine-checkout' && !deps.managed ? no('not-an-engine-checkout', 'This project’s Workshop has no columns (its folder doesn’t hold the Evani.commons blocks’ code), so it has no draft columns either. Nothing was added') : own
      const d0 = own
      return draftSerial(project, () => draftCmd(o, d0, raw, by, at))
    }
    let d: Desk
    if (!('ok' in own)) d = own
    else if (own.code !== 'not-an-engine-checkout') return own
    else if (deps.managed && !toHome) return own
    else {
      const via = await ownerRouteOf(o, project, type, raw, by)
      if ('ok' in via) return via
      d = via
    }
    // A desk in Evani.App's own copy whose engine is older than the tab's commands (the engine's public home lags Evani.Dev
    // until Evani.Dev publishes it): a run there would stop at its first engine command, so nothing starts. One plain line
    // says why and what fixes it, and the copy is fetched again soon (a newer engine is taken in by itself). REPO-43.
    if (d.managed && deps.managed && (type === 'go' || type === 'go.all' || type === 'retry' || type === 'submit' || type === 'rebase')) {
      const old = deps.managed.engineProblem()
      if (old !== null) {
        const m = deps.managed
        void track(m.refresh(() => copyIdle(o), { minAgeMs: 0 }).then(() => (m.engineProblem() === null ? deps.changed(project) : undefined), () => undefined))
        return no('engine-too-old', old)
      }
    }
    // A live version's fly-around page (docs/commons-fly-from-round.md "Every page with a fly around"; the owner, 2026-12-09:
    // "Every page with a fly around"): built and checked as in a trusted round (flyPage.ts), sent from this PC's account to wait
    // for his Approve on his approval page. Only the owner's own click in the visible tab (as a re-pack's): never a helper, the
    // orchestrator, a timer or the heartbeat, because it builds a package's code on this PC; and only for a version his own Evani.App made
    // (the security review of 2026-12-09, B1).
    if (type === 'fly.page') {
      const bad = onlyKeys(raw, ['type', 'block'])
      if (bad || typeof raw.block !== 'string') return no('bad-arguments', 'fly.page names its block (“<asset>@<style>”) and nothing else')
      if (by !== 'owner') return no('not-the-owner', 'A live version’s fly-around page is sent only on the owner’s own click in the visible tab: nothing was built or sent')
      if (!deps.fly) return no('no-free-fly', 'This Evani.App doesn’t build fly-around pages here: nothing was sent')
      const a = await flyPageOne(o, d, raw.block, deps.fly)
      deps.changed(project)
      return a.ok ? { ok: true, words: a.words } : no(a.code, a.wait ? `${a.words} (it can be tried again after ${a.wait})` : a.words)
    }
    // Send all fly-around pages (tab 1.5.215): the same owner-only click, then fly.page's own send for each item in turn.
    if (type === 'fly.page.all' || type === 'fly.page.all.stop') return flyAllCmd(o, d, raw, by, type)
    if (type === 'go.all') {
      const bad = onlyKeys(raw, ['type', 'max_rounds', 'goal'])
      const s = runSettings(raw)
      if (bad || s === null) return no('bad-arguments', 'go.all takes max_rounds (1 to 100) and goal (a total from 10 to 100, or none)')
      return goAll(o, d, s, by, at)
    }
    if (type === 'column.defaults') return columnDefaultsCmd(o, d, raw, by, at)
    if (type === 'block.needed') return blockNeededCmd(o, d, raw, by, at)
    if (type === 'reference.renew') return renewCmd(o, d, raw, by, at)
    if (type === 'block.retire' || type === 'block.restore') return startAgainCmd(o, d, raw, by, at, type)
    if (type === 'column.add') {
      const bad = onlyKeys(raw, ['type', 'block', 'model', 'reviewer_model', 'effort', 'max_rounds', 'goal'])
      if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of column.add (block, model, reviewer_model, effort, max_rounds, goal)`)
      const malformed = blockIdProblem(raw.block, readBlockForms(d.dir))
      if (malformed !== null || typeof raw.block !== 'string') return no('bad-arguments', malformed ?? 'column.add names its block')
      if (isCodeBlock(raw.block) && mechanicOf(d, raw.block) === null) return no('no-mechanic', `${raw.block} is not a mechanic of the engine checkout’s catalogue (catalog/mechanics/mechanics.json): a mechanic’s block is “mechanic-<id>@code”`)
      const settings = await settingsOf(raw)
      if (settings !== undefined && 'ok' in settings) return settings
      // A ChatGPT account's or a model provider's model is the owner's own pick in the tab (3 Dec 2026, the review of the
      // every-capable-model change): an agent's column.add naming one would let his Go all start it with no card of his.
      const others = settings !== undefined && by !== 'owner' ? ownersOnlyModel(settings) : null
      if (others !== null) return no('not-the-owner', `${seatModelName(others)} runs on a ChatGPT account or a model provider: only the owner picks it, on the column’s row in the visible tab. Nothing was added; add the column with a Claude model, or leave the models out`)
      return addColumn(o, d, raw.block, by, settings)
    }
    const column = raw.column
    if (typeof column !== 'string' || !COLUMN_ID_RE.test(column)) return no('bad-arguments', `${type} names its column by id ("<project>:<number>")`)
    // Another project's column is that project's Workshop's: it is worked on there, never from here.
    if (projectOf(column) !== d.project) return no('no-column', `Column ${numberOf(column)} is in ${nameOf(projectOf(column))}’s Workshop, not this project’s: it is worked on there. Nothing was changed`)
    const c = o.ledger.column(column)
    if (c === null) return no('no-column', `There is no column ${numberOf(column)} in this project`)
    if (type === 'column.remove') {
      const bad = onlyKeys(raw, ['type', 'column'])
      if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of column.remove`)
      // A column a tree run still counts on stays (24 Nov 2026, Evani.Dev column 97: pine needles' column was removed while
      // the Mountain ranges tree waited on it; sync added the block again as column 108 and the run pointed at a column that
      // was gone). It can be removed once its block has finished its rounds, or the tree run is over.
      for (const td of o.desks.values()) {
        const held = td?.tree.holds(column) ?? null
        if (held !== null) return no('tree-column', `Column ${numberOf(column)} is ${held.block}’s column in the tree run of ${held.root}, which still counts on it: removing it would lose the tree’s place (the block would come back under a new number). Retry or Stop it instead; it can be removed once the block has finished its rounds or the tree run is over. Nothing was removed`)
      }
      const r = columnRemove(await settleSeats(o, d, c), o.gate.known(), { by, running: d.runner.running(column) })
      if ('refused' in r) return no(r.refused.code, r.refused.words)
      try {
        await o.ledger.append({ at, who: by, type: r.log.type, words: r.log.words, data: r.log.data, column })
      } catch (error) {
        return no('ledger', line((error as Error)?.message, 'The column could not be removed'))
      }
      void track(d.sync.release(c.block).catch(() => false))
      // A block of a Start again order waited for this column to go (startAgain.ts).
      void track(startAgainOrders(o, d).catch(() => undefined))
      deps.changed(project)
      return { ok: true, words: r.log.words }
    }
    if (type === 'column.rekey') return rekeyColumn(o, d, c, raw, by, at)
    if (type === 'rejection.dismiss') return dismissCmd(o, c, raw, by, at, project)
    if (type === 'column.settings') return columnSettingsCmd(o, d, c, raw, by, project)
    if (type === 'go') {
      const bad = onlyKeys(raw, ['type', 'column', 'max_rounds', 'goal', 'why'])
      const s = runSettings(raw)
      if (bad || s === null) return no('bad-arguments', 'go takes max_rounds (1 to 100) and goal (a total from 10 to 100, or none); the orchestrator’s Go of a mechanic column, why (the owner’s own words)')
      if (raw.why === undefined) return goOne(o, d, c, s, by, at)
      if (by !== 'orchestrator') return no('not-the-owner', 'why on a Go is the orchestrator’s, with the owner’s own words: nothing was started')
      if (typeof raw.why !== 'string' || raw.why.length > 2000) return no('bad-arguments', 'why is the owner’s own words, quoted exactly from his message')
      const words = await goWords(o, d, c, project, raw.why)
      if ('ok' in words) return words
      return goOne(o, d, c, s, by, at, words)
    }
    // An own item's column (My items' Create draft, 5.77) is never handed in: own items stay on this computer (see REPO-22).
    if (type === 'submit' && isOwnBlock(c.block)) return no('own-item', 'This is one of your own items: its rounds stay on this computer and are never sent. Nothing was sent')
    if (type === 'submit') return submitCmd(o, d, c, raw, by, at, project)
    if (type === 'rebase') return rebaseCmd(o, d, c, raw, by, at)
    if (type === 'rebase.send') return rebaseSendCmd(o, d, c, raw, by)
    if (type === 'stop') {
      const bad = onlyKeys(raw, ['type', 'column', 'why'])
      if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of stop (column, why)`)
      const a = await o.gate.stop(column, by, why, at)
      if (!a.ok) return no(a.code, a.words)
      const p = await d.runner.post(column, { type: 'stop.on', by, why }, { who: by })
      if (!p.ok) return no('ledger', p.words)
      // A helper that is already gone frees its seat now; one at work is left alone until its turn ends.
      await settleSeats(o, d, p.column)
      deps.changed(project)
      return { ok: true, already: a.already, words: a.words }
    }
    // retry: the owner's (or the orchestrator's, who got the one notice) word that a blocked or waiting step is tried now.
    const bad = onlyKeys(raw, ['type', 'column'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of retry`)
    if (by !== 'owner' && by !== 'orchestrator') return no('not-the-owner', 'Only the owner or the orchestrator can ask for a retry')
    const p = await d.runner.post(column, { type: 'retry', by: 'owner' }, { who: by })
    if (!p.ok) return no('ledger', p.words)
    if (p.ignored !== null) return no('refused', p.ignored)
    for (const [k, v] of [...refusedSeen]) if (v.column === column) refusedSeen.delete(k)
    return { ok: true, words: `Column ${numberOf(column)} is tried again` }
  }

  // ---- The helpers' two proofs ----
  // What every proof needs first: the flow, the desk, the step id's column, and that the caller holds its seat.
  async function proofStart(project: string, caller: FlowCaller, step_id: unknown, step: 'build' | 'review', role: SeatRole): Promise<FlowNo | { o: Open; d: Desk; c: ColumnRecord; id: NonNullable<ReturnType<typeof readStepId>> }> {
    if (deps.flow() !== 'new') return no('flow-off', 'The new Evani.commons flow is not switched on: nothing was recorded')
    const id = readStepId(step_id)
    // The fault F-05: a result that does not say which step it is for is nobody's result.
    if (id === null) return no('ignored', 'A result with no step id is ignored: hand it in with the step id your brief gives, exactly as written')
    if (id.step !== step) return no('ignored', `That step id is not a ${step} step’s: nothing was recorded`)
    let o: Open
    try {
      o = await open()
    } catch (error) {
      return ledgerNo(error)
    }
    if (projectOf(id.column) !== project) return no('ignored', 'That step id is for a column of another project: nothing was recorded')
    const d = await deskOf(o, project)
    if ('ok' in d) return d
    const c = o.ledger.column(id.column)
    if (c === null) return no('ignored', 'That step id is for a column that is no longer there: nothing was recorded')
    // (a) of the hand-in binding: the caller is the helper the seat names. The answer tells it nothing more.
    if (caller === null || typeof caller.agent !== 'string' || caller.agent === '' || c.seats[role].agent !== caller.agent) {
      await audit(o, c.column, caller, step, 'the caller is not the helper the seat names')
      return no(HANDIN_NOT_EXPECTED, HANDIN_NOT_EXPECTED_WORDS)
    }
    return { o, d, c, id }
  }
  // ---- The hand-in binding, as the bridge meets it (commonsMachine.ts handInProblem: the one rule; the machine decides it
  // again, finally, as it records the hand-in) ----
  // `asked`: the seat's open ask when the call reached Evani.App (inTime), fixed then: a hand-in made under one ask is never
  // taken under a later one. A hand-in with none, or whose ask is no longer the seat's open one, is refused here before any
  // of its checks run (nothing is kept, packed or read for it), with the one plain line and a line in the log.
  async function bound(s: { o: Open; c: ColumnRecord }, caller: FlowCaller, step_id: string, asked: string | null, kind: 'build' | 'review'): Promise<FlowNo | null> {
    const c = s.o.ledger.column(s.c.column) ?? s.c
    const why = asked === null ? 'no open ask of the seat was found when its call came in' : handInProblem(c, step_id, { agent: caller?.agent ?? '', ask: asked })
    if (why === null) return null
    await audit(s.o, c.column, caller, kind, why)
    return no(HANDIN_NOT_EXPECTED, HANDIN_NOT_EXPECTED_WORDS)
  }
  // The log's line for a hand-in refused by the binding: who, which kind, why (never the step id it claimed in the line's
  // own step field, which the tries are counted from). The same refusal again within ten minutes writes no second line.
  const audited = new Map<string, number>()
  async function audit(o: Open, column: string, caller: FlowCaller, kind: string, why: string): Promise<void> {
    const agent = caller !== null && typeof caller?.agent === 'string' && caller.agent !== '' ? caller.agent.replace(/[^A-Za-z0-9._:@-]/g, '_').slice(0, 100) : ''
    const key = `${column}#${agent}#${kind}#${why}`
    const t = now()
    if ((audited.get(key) ?? -Infinity) > t - 600_000) return
    audited.set(key, t)
    if (audited.size > 500) for (const k of [...audited.keys()].slice(0, 250)) audited.delete(k)
    const words = line(`A helper’s ${kind === 'build' ? 'build' : 'review'} hand-in was not taken: Evani.App had not asked it for that step now${agent ? ` (${agent})` : ''}`, 'A hand-in was not taken', 380)
    await o.ledger.append({ at: iso(), who: agent ? `helper:${agent}` : 'machine', type: 'result.ignored', column, words, data: { event: kind === 'build' ? 'step.proof' : 'review.recorded', refused: 'hand-in', why } }).catch(() => undefined)
  }
  // Who handed it in, as Evani.App's own record of the caller's session reads it; and whether a review handed in with no
  // model may be read again later (the 27 Nov 2026 safety review, F1): only when just its session's file could not be found
  // or read. A refusal for its provider, its start or its models stands for good.
  const whoSeen = async (project: string, caller: FlowCaller): Promise<{ who: WhoRecord; recheck: boolean }> => {
    let seen: Awaited<ReturnType<FlowDeps['attest']>>
    try {
      seen = await deps.attest(project, caller.who)
    } catch {
      seen = { why: 'the helper’s session could not be read' }
    }
    // A model Evani.App could not read itself is never written down as one.
    if ('model' in seen && /^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/.test(seen.model)) return { who: { seat: caller.agent as string, model: seen.model, provider: seen.provider, attested: true }, recheck: false }
    return { who: { seat: caller.agent as string, model: '', provider: '', attested: false }, recheck: 'why' in seen && seen.retry === true }
  }
  const whoOf = async (project: string, caller: FlowCaller): Promise<WhoRecord> => (await whoSeen(project, caller)).who
  // The author of a build: its hand-in session, as any helper's; when that does not settle it, Evani.App's own records of
  // the author seat's carry-on line (deps.builtBy), so a build carried on across a hand-over keeps its model.
  const authorWho = async (project: string, caller: FlowCaller): Promise<WhoRecord> => {
    const w = await whoOf(project, caller)
    if (w.attested || deps.builtBy === undefined || typeof caller?.agent !== 'string' || caller.agent === '') return w
    const seen = await deps.builtBy(project, caller.agent, { ...(typeof caller.who === 'string' && caller.who !== '' ? { who: caller.who } : {}), before: now() }).catch(() => ({ why: 'it could not be read' }))
    return 'model' in seen && WHO_MODEL_RE.test(seen.model) && typeof seen.provider === 'string' && seen.provider !== '' ? { seat: caller.agent, model: seen.model, provider: seen.provider, attested: true } : w
  }
  // One at a time per project, but never behind one that does not end (SERIAL_WAIT_MS).
  const serial = <T>(d: Desk, work: () => Promise<T>): Promise<T> => {
    const before = d.serial
    const turn = new Promise<void>((resolve) => {
      const waitMs = deps.serialWaitMs ?? SERIAL_WAIT_MS
      const h = clock.set(resolve, waitMs)
      void before.then(() => {
        clock.clear(h)
        resolve()
      })
    })
    const run = turn.then(work)
    d.serial = run.catch(() => {})
    return track(run)
  }
  async function readFile(file: string, max: number): Promise<Buffer | null> {
    try {
      const st = await fs.promises.stat(file)
      return st.isFile() && st.size > 0 && st.size <= max ? await fs.promises.readFile(file) : null
    } catch {
      return null
    }
  }

  // The round's close-up evidence (TOOL-45): the file round_built names (inside the round's work folder) or, with none
  // named, the default closeup.json there, else the engine's own round<N>-closeup.json (Evani.Dev tools/studio/
  // closeup-crops.mjs writes that name; 4 Dec 2026: the tab's schema refused the field until 1.5.196, so authors handed in
  // without it). Read with every crop beside it and each crop's bytes held to the hash the file gives. null: none is
  // there; `why`: what the author puts right. The file's format is the engine's (src/shared/commonsCloseup.ts).
  async function closeupOf(projectDir: string, folder: string, work: string, named: string | undefined, want: { picture_sha256: string; reference_sha256: string }, n: number | null = null): Promise<{ kept: CloseupKept; json: Buffer; files: Buffer[]; path: string } | { why: string } | null> {
    let file = path.join(folder, CLOSEUP_FILE)
    if (named !== undefined) {
      file = path.resolve(projectDir, named.trim())
      const rel = path.relative(folder, file)
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || !/\.json$/i.test(file)) return { why: `closeup names a file outside the round’s work folder (${work}): leave the evidence there, as a .json file` }
    }
    let json = await readFile(file, CLOSEUP_MAX_BYTES)
    if (json === null && named === undefined && n !== null) {
      const engine = path.join(folder, closeupEngineFile(n))
      json = await readFile(engine, CLOSEUP_MAX_BYTES)
      if (json !== null) file = engine
    }
    if (json === null) return named === undefined ? null : { why: `${named.trim()} is not there, is empty or is over ${CLOSEUP_MAX_BYTES / 1024} KB` }
    const r = readCloseup(json.toString('utf8').replace(/^\uFEFF/, ''), want)
    if (!r.ok) return { why: r.why }
    const files: Buffer[] = []
    const seen = new Set<string>()
    for (const [k, x] of r.closeup.crops.entries()) {
      const bytes = await readFile(path.join(path.dirname(file), x.file), MAX_PICTURE)
      if (bytes === null) return { why: `crop ${k + 1}’s file ${x.file} is not beside the evidence file` }
      if (!PNG_SIGNATURE.equals(bytes.subarray(0, 8))) return { why: `crop ${k + 1}’s file ${x.file} is not a PNG` }
      const h = sha256Of(bytes)
      if (h !== x.sha256) return { why: `crop ${k + 1}’s file ${x.file} is not the one the evidence names (its SHA-256 is ${h.slice(0, 12)}…): write the evidence again from the crops as they are` }
      if (seen.has(h)) return { why: `crop ${k + 1} is the same picture as another crop: each crop shows its own region` }
      seen.add(h)
      files.push(bytes)
    }
    return { kept: closeupKept(r.closeup, sha256Of(json)), json, files, path: file }
  }
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  // The plain line a round briefed under the rule hears when its close-up evidence is missing or does not hold up.
  // `n`: the round's number, for the engine's own file name (round<N>-closeup.json), which is taken too.
  const closeupRefusedWords = (work: string, why: string | null, n: number): string =>
    why === null
      ? `No close-up evidence: this round was briefed under the close-up rule (TOOL-45). Compare 3 to 5 close-up crops of your picture with the locked reference until they match (or say what still differs), leave ${CLOSEUP_FILE} or ${closeupEngineFile(n)} in ${work} with each crop’s PNG, and name it in "closeup". Nothing was recorded`
      : `The close-up evidence (TOOL-45) does not hold up: ${line(why, 'it could not be read', 200)}. Put it right in ${work}/${CLOSEUP_FILE}, then call again. Nothing was recorded`

  // The author's references.json in the round's work folder (TOOL-41): its list, none when the file is not there, or why it
  // can't be taken. Never required: a round briefed before the file existed hands in without it.
  async function referencesIn(folder: string): Promise<{ list: Reference[] | null } | { why: string }> {
    const bytes = await readFile(path.join(folder, WORK_FILES.references), MAX_REFERENCES_BYTES * 4)
    if (bytes === null) return { list: null }
    const r = readReferences(bytes.toString('utf8'))
    return r.ok ? { list: r.list } : { why: `${r.why}; then call again` }
  }
  async function builtNow(project: string, caller: FlowCaller, a: { step_id: string; commit: string; picture_sha256: string; stats: Record<string, unknown>; closeup?: string }, s: Exclude<Awaited<ReturnType<typeof proofStart>>, FlowNo>, asked: string | null): Promise<FlowAnswer> {
    const { o, d, id } = s
    const c = o.ledger.column(id.column) as ColumnRecord
    const kept = id.round ? o.ledger.round(id.round) : null
    if (kept !== null && kept.build !== null && kept.build.commit === a.commit && kept.build.picture_sha256 === a.picture_sha256) return { ok: true, already: true, words: `Round ${kept.n}’s build is already recorded: there is nothing more to hand in` }
    const nb = await bound(s, caller, a.step_id, asked, 'build')
    if (nb !== null) return nb
    if (c.step !== 'build' || c.round === null || c.round !== id.round || c.progress === null || c.progress.built) return no('not-this-step', `Column ${numberOf(c.column)} is not waiting for that round’s build: nothing was recorded`)
    const check = await checkOf(o, c)
    if (check === null) return no('no-check', 'The run’s online check cannot be found in the log: nothing was recorded')
    const { base } = baseOf(o, c, check)
    // A round that keeps a round of the old flow (tab 1.5.135): its commit is the old record's, built on an older base.
    const adopt = adoptOf(check, c)
    // 0. The author's references.json first (2 Dec 2026, Evani.Dev columns 152, 154, 162): it is one small file, so a list
    //    that can't be taken is said in the author's own answer, before the slow checks (git, the dry-run pack) can push
    //    the answer past "recorded" and turn it into a block of the column.
    const refs = adopt !== null ? { list: null } : await referencesIn(path.join(d.dir, ...workFolderOf(c.round).split('/')))
    if ('why' in refs) return no('bad-references', refs.why)
    // 1. The commit: in the repository, built on the round's base, and a change.
    let from = base.commit
    // A missed hand-in (2026-11-24, column 77): the old round's work is in the main branch already (the old flow folded
    // it), so it is kept as it stands there, with no fold: its files are what it brought in from where it left the main
    // branch. The owner's rule: "if there's nothing online and it has something in its own library, then that means
    // that that's not been submitted before when it should have been".
    let inMain: string | null = null
    if (adopt !== null) {
      if (a.commit !== adopt.commit) return no('bad-commit', `The old round’s commit is ${adopt.commit}: keep exactly that one, never another (${a.commit.slice(0, 12)} is not it)`)
      if (!(await d.repo.commit(a.commit))) return no('bad-commit', `The old round’s commit ${a.commit.slice(0, 12)} is not in the project’s repository: hand in failed with that reason`)
      if (d.repo.joinedFrom && (await d.repo.ancestor(a.commit, base.commit))) {
        const joined = await d.repo.joinedFrom(a.commit).catch(() => null)
        if (joined === null || !COMMIT_RE.test(joined)) return no('not-on-base', `The old round’s commit ${a.commit.slice(0, 12)} is in the main branch already, and where its work joined it cannot be found: hand in failed with that reason`)
        from = joined
        inMain = joined
      } else if (!(await d.repo.ancestor(base.commit, a.commit))) {
        const mb = d.repo.mergeBase ? await d.repo.mergeBase(base.commit, a.commit).catch(() => null) : null
        if (mb === null || !COMMIT_RE.test(mb)) return no('not-on-base', `The old round’s commit ${a.commit.slice(0, 12)} shares no history with the round’s base ${base.commit.slice(0, 12)} that the repository can name: hand in failed with that reason`)
        from = mb
      }
    } else {
      if (!(await d.repo.commit(a.commit))) return no('bad-commit', `The commit ${a.commit.slice(0, 12)} is not in the project’s repository: commit your work on your branch first, then call again`)
      if (!(await d.repo.ancestor(base.commit, a.commit))) return no('not-on-base', `The commit ${a.commit.slice(0, 12)} is not built on the round’s base ${base.commit.slice(0, 12)}: rebase your branch onto it, then call again`)
    }
    const files = await d.repo.files(from, a.commit)
    if (files === null) return no('error', 'The commit’s files could not be read from the repository: call again')
    if (Object.keys(files).length === 0) return no('no-change', adopt !== null ? 'The old round’s commit changes no file since the base it was built on: there is nothing to keep' : 'The commit changes no file since the round’s base: there is nothing to hand in')
    // A block is its maker's own work (TOOL-41): no third-party licence or notice file, nothing marked as downloaded.
    const notOwn = thirdPartyFileProblem(Object.keys(files))
    if (notOwn !== null) return no('not-own-work', notOwn)
    // A re-base round (the owner's re-pack, 29 Nov 2026; Bible REPO-09): each of the block's own files at the commit is byte
    // for byte the live version's, as Evani.App reads it from the live package it holds from Evani.app (never on the
    // helper's or the engine record's word). The round carries the live round's receipt.
    let rebase: RoundRecord['rebase'] | null = null
    const rbRun = c.run?.rebase
    if (rbRun !== undefined) {
      const l = liveRebaseOf(o, c, true)
      if ('why' in l) return no('rebase-no-live', `${l.why}: nothing was recorded`)
      if (l.version !== rbRun.live || l.round.round !== rbRun.round || l.code === null) return no('rebase-no-live', 'Evani.app’s live version is not the one this re-pack was started for: nothing was recorded')
      if (!d.repo.blob) return no('rebase-own-files', 'Evani.App cannot read the commit’s files here, so the block’s own files can’t be checked: nothing was recorded')
      for (const p of l.code.paths) {
        if (!isOwnPath(p)) continue
        const want = l.code.after.get(p) ?? null
        const have = await d.repo.blob(a.commit, p).catch(() => undefined)
        if (have === undefined) return no('error', 'The commit’s files could not be read from the repository: call again')
        if (have !== (want === null ? null : gitBlobId(want))) return no('rebase-own-files', `The block’s own file ${p} at your commit is not byte for byte the live version’s: copy it again from the file your brief names, commit, then call again`)
      }
      rebase = { live: { version: l.version, content_hash: l.content_hash, receipt: structuredClone(l.round) }, by: 'owner', at: rbRun.at }
    }
    // 2. The files in the round's work folder: the picture, its other views and the stats, each hashed here. An old
    //    round kept as it is has its own picture from the store (never the work folder's copy); one re-shot, its shot
    //    record at the tier asked.
    const work = workFolderOf(c.round)
    const folder = path.join(d.dir, ...work.split('/'))
    let picture: Buffer | null
    let shot: { bytes: Buffer; entry: Record<string, unknown> } | null = null
    if (adopt !== null && adopt.path === 'rescore') {
      if (a.picture_sha256 !== adopt.picture) return no('picture-hash-mismatch', `The old round’s own picture is ${String(adopt.picture).slice(0, 12)}…: hand in that one, never another`)
      picture = keptOnDisk(o, adopt.picture) ? await o.artefacts.get(adopt.picture).catch(() => null) : null
      if (picture === null) return no('file-missing', 'The old round’s picture is no longer in Evani.App’s store: hand in failed with that reason, and a new Submit re-shoots it')
    } else {
      picture = await readFile(path.join(folder, WORK_FILES.picture), MAX_PICTURE)
      if (picture === null) return no('file-missing', `${work}/${WORK_FILES.picture} is not there (in the project’s main folder): put the round’s picture there, then call again`)
      if (sha256Of(picture) !== a.picture_sha256) return no('picture-hash-mismatch', `${WORK_FILES.picture} in the round’s work folder is not the picture the call names (its SHA-256 is ${sha256Of(picture).slice(0, 12)}…): hand in the hash of that very file`)
      if (adopt !== null) {
        const sh = await shotOf(folder, work, budgetOf(c.block, await factsOf(d, c.block)).tier)
        if ('ok' in sh) return sh
        shot = sh
      }
    }
    const views: Buffer[] = []
    for (let n = 1; n <= MAX_VIEWS && !(adopt !== null && adopt.path === 'rescore'); n++) {
      const v = await readFile(path.join(folder, WORK_FILES.view(n)), MAX_PICTURE)
      if (v === null) break
      views.push(v)
    }
    // Research is a must in a column's first round (TOOL-41, 2026-11-28); an old round kept as it is was built before it.
    const noResearch = adopt !== null ? null : await researchRefusal(o, project, caller, c, refs.list)
    if (noResearch !== null) return researchRefused(project, d, caller, asked, a.step_id, c, noResearch)
    const statsBytes = await readFile(path.join(folder, WORK_FILES.stats), MAX_STATS)
    if (statsBytes === null) return no('file-missing', `${workFolderOf(c.round)}/${WORK_FILES.stats} is not there: write the engine’s stats file there, then call again`)
    let stats: unknown
    try {
      stats = JSON.parse(statsBytes.toString('utf8'))
    } catch {
      stats = null
    }
    if (!isObj(stats) || canon(stats) !== canon(a.stats)) return no('stats-mismatch', `The call’s stats are not the contents of ${WORK_FILES.stats} in the round’s work folder: hand in that file’s contents, unchanged`)
    const triangles = stats.triangles
    const tier = stats.tier
    // 0 is a true count when the graphics card draws the block: a grass module (AssetInfo::gpu) has no CPU mesh, and the engine's
    // stats then name the module in `hosts`. Only a missing, null or non-numeric count is refused, and a 0 with no hosts named.
    const hosts = Array.isArray(stats.hosts) ? (stats.hosts as unknown[]) : []
    const drawnOnCard = hosts.length > 0 && hosts.every((h) => typeof h === 'string' && h.trim() !== '')
    if (typeof triangles !== 'number' || !Number.isInteger(triangles) || triangles < 0 || (triangles === 0 && !drawnOnCard) || typeof tier !== 'string' || !(TIERS as readonly string[]).includes(tier)) return no('stats-mismatch', 'The stats file names no triangle count and tier (the engine’s `commons stats` writes both; 0 triangles counts only for a block a graphics-card module draws, which the stats name under hosts)')
    // Optional, never required: what draws a block with no CPU mesh, and the triangles it draws there (these never count against the native budget).
    const drawnBy = stats.drawn_by
    const drawnTris = stats.drawn_triangles
    if ((drawnBy !== undefined && (typeof drawnBy !== 'string' || !drawnBy.trim() || drawnBy.length > 60)) || (drawnTris !== undefined && (typeof drawnTris !== 'number' || !Number.isInteger(drawnTris) || drawnTris < 0))) return no('stats-mismatch', 'The stats file’s drawn_by must be a short name and drawn_triangles a whole number, 0 or more')
    // A composite: built from exactly the blocks the online check found, with none left out.
    const leftOut = Array.isArray(stats.left_out) ? (stats.left_out as unknown[]).filter(isObj) : []
    if (leftOut.length) return no('blocks-left-out', `The build leaves out ${leftOut.map((b) => `${line(b.block, 'a block', 60)} (${line(b.why, 'no reason', 80)})`).join(', ')}: a missing block is never faked or skipped`)
    const linked: BlockVersionRef[] = []
    for (const l of Array.isArray(stats.linked) ? (stats.linked as unknown[]) : []) {
      if (!isObj(l) || typeof l.key !== 'string' || !BLOCK_RE.test(l.key) || typeof l.version !== 'string' || !HASH12_RE.test(l.version)) return no('blocks-mismatch', 'The stats file names a block it is built from without its version')
      linked.push({ block: l.key, version: l.version })
    }
    // Compared by the blocks' canonical ids: the engine names a material by its short key (commons_stats.rs block_key),
    // the online check by the canonical one (blockId.ts).
    const forms = readBlockForms(d.dir)
    const ids = (x: BlockVersionRef[]): BlockVersionRef[] => x.map((b) => ({ block: canonicalBlock(forms, b.block), version: b.version })).sort((p, q) => p.block.localeCompare(q.block))
    const same = (x: BlockVersionRef[], y: BlockVersionRef[]): boolean => canon(ids(x)) === canon(ids(y))
    // The blocks as they are now (blocksNow): a block that moved on to a version live on Evani.app and folded into the main
    // copy is held to that version. An old round kept as it is, or a re-pack of the live version, keeps the check's list:
    // neither is built again.
    const nowFrom = adopt === null && rbRun === undefined ? blocksNow(o, check.blocks, (b) => canonicalBlock(forms, b)) : { blocks: check.blocks, moved: [] }
    const now = { blocks: ids(nowFrom.blocks), moved: nowFrom.moved.map((m) => ({ ...m, block: canonicalBlock(forms, m.block) })) }
    if (!same(linked, now.blocks)) {
      const moved = await partsMoved(o, d, c, check, ids(linked), ids(check.blocks), (b) => canonicalBlock(forms, b), now)
      if (!moved.stays) return { ok: false, code: moved.code, words: moved.words }
      // The part stays a turned-down round here: the column waits with the one line (blocked, as a late refusal of it is),
      // and the author is not briefed again on the same base.
      const why = moved.words.replace(/. Nothing was recorded$/, '')
      const p = await d.runner.post(c.column, { type: 'step.failed', step_id: a.step_id, hand_in: { agent: caller.agent as string, ask: asked as string }, code: 'blocks-mismatch', words: line(why, 'The build is made from other blocks than this run’s check found', 380), final: true }, { who: `helper:${caller.agent}` })
      if (!p.ok) return no('ledger', p.words)
      if (p.ignored !== null) return ignoredNo(p.ignored)
      return { ok: true, already: false, words: `Recorded: this round can’t be built yet, and the column waits, saying why: ${line(why, 'a block it is built from is not ready', 600)}. Remove your worktree and end your turn` }
    }
    // A block taken at its newer version: the build is made on the main copy that holds it (its fold's commit), never on a
    // copy of the block from anywhere else.
    for (const m of now.moved) {
      if (await d.repo.ancestor(m.commit, a.commit).catch(() => false)) continue
      return no('blocks-moved', `${plainBlock(m.block)}: this build links ${m.to}, which is live on Evani.app and in the main copy since commit ${m.commit.slice(0, 12)}, but your commit ${a.commit.slice(0, 12)} is not built on that commit: merge the main branch into yours, build again from it and call again. Nothing was recorded`)
    }
    // What this round is built from, as the round's record names it (the reviewer's brief and the trust record read it):
    // the check's list, with each block that moved on at its version now.
    const builtFrom = nowFrom.blocks
    // The close-up crops (TOOL-45, 3 Dec 2026): a build whose brief stated the rule (its ask says so) hands them in, or is
    // sent back with what to put right. A round briefed before the rule, a kept old round and a re-pack are never refused for
    // it (evidence they hand in is still kept when it holds up).
    const ask = openAskOf(c, caller?.agent, a.step_id)
    const mustCloseup = typeof ask !== 'string' && ask.closeup === 1 && adopt === null && rbRun === undefined
    const closeup = adopt !== null || rbRun !== undefined ? null : await closeupOf(d.dir, folder, work, a.closeup, { picture_sha256: a.picture_sha256, reference_sha256: check.reference_sha256 }, c.n)
    if (mustCloseup && (closeup === null || 'why' in closeup)) return no('no-closeup', closeupRefusedWords(work, closeup === null ? null : closeup.why, c.n))
    const crops = closeup !== null && !('why' in closeup) ? closeup : null
    // The engine's own check of the same file, where the project has it: its problems send the build back too, and a
    // project that has it marks the bundle closeup_required, so its pack checks the evidence again.
    let closeupRequired = false
    if (crops !== null && deps.closeupCheck) {
      const ck = await deps.closeupCheck(d.dir, crops.path, path.join(folder, WORK_FILES.picture)).catch((error) => ({ failed: line((error as Error)?.message, 'it did not run') }))
      if (ck !== null && 'ok' in ck && !ck.ok && mustCloseup) return no('no-closeup', closeupRefusedWords(work, `the engine’s check found ${ck.problems.slice(0, 6).map((x) => line(x, '', 200)).filter(Boolean).join('; ') || 'a problem it did not name'}`, c.n))
      closeupRequired = ck !== null && mustCloseup && 'ok' in ck && ck.ok
    }
    // 3. Keep them, write the round's bundle and ask the engine for its dry-run pack.
    const facts = await factsOf(d, c.block)
    const budget = budgetOf(c.block, facts)
    let bundle: string
    const round: RoundRecord = {
      v: 1,
      round: c.round,
      block: c.block,
      n: c.n,
      column: c.column,
      install: deps.install,
      base,
      built_from: builtFrom,
      build: {
        commit: a.commit,
        merge_base: from,
        files,
        picture_sha256: a.picture_sha256,
        views_sha256: views.map((v) => sha256Of(v)),
        stats: { triangles: triangles as number, tier: tier as Tier, ...(linked.length ? { linked } : {}) },
        preflight: { ok: false, code_sha256: null },
        // An old round's maker is the old record's (adopt.ts authorOf: its model as the old tab read it, "" when it
        // can't be read), never attested: Evani.App did not see that helper's session. Its trust record says so.
        author: adopt !== null ? { seat: adopt.author.thread, model: adopt.author.model, provider: adopt.author.provider, attested: false } : await authorWho(project, caller)
      },
      review: null,
      verdict: null,
      fold: null,
      pack: null,
      send: null,
      ...(rebase !== null ? { kind: 'rebase' as const, rebase } : {})
    }
    // The marker of a round that keeps one of the old flow: which, how, its commit and maker, and who measured (and shot)
    // it now. It is on the proof's line, never on the record the website reads.
    const measured = adopt !== null ? await whoOf(project, caller) : null
    const adopted =
      adopt !== null
        ? { from: adopt.from, n: adopt.n, path: adopt.path, commit: adopt.commit, author: adopt.author.model || 'unknown', ...(shot !== null ? { tier: shot.entry.tier, tier_asked: shot.entry.tier_asked, shot_sha256: sha256Of(shot.bytes) } : {}), ...(inMain !== null ? { in_main: true, joined_from: inMain } : {}), by: measured?.model || caller.agent }
        : null
    const data = { commit: a.commit, picture_sha256: a.picture_sha256, stats_sha256: sha256Of(statsBytes), reference_sha256: check.reference_sha256, prompt_sha256: check.prompt_sha256, budget: { triangles: budget.triangles, kind: budget.kind }, triangles, tier, ...(triangles === 0 ? { hosts } : {}), ...(drawnBy !== undefined ? { drawn_by: drawnBy } : {}), ...(drawnTris !== undefined ? { drawn_triangles: drawnTris } : {}), ...(adopted !== null ? { adopted } : {}), ...researchOf(refs.list), ...(crops !== null ? { closeup: crops.kept, ...(closeupRequired ? { closeup_required: true } : {}) } : {}), ...(nowFrom.moved.length ? { blocks_moved: nowFrom.moved.map((m) => ({ block: m.block, from: m.from, to: m.to, commit: m.commit })) } : {}) }
    try {
      if (!(adopt !== null && adopt.path === 'rescore')) await o.artefacts.put(picture, 'png', { expect: a.picture_sha256 })
      if (shot !== null) await o.artefacts.put(shot.bytes, 'json')
      for (const v of views) await o.artefacts.put(v, 'png')
      await o.artefacts.put(statsBytes, 'json')
      // The close-up evidence and its crops, kept by their own hashes for the reviewer and the log (never in the package).
      if (crops !== null) {
        await o.artefacts.put(crops.json, 'json', { expect: crops.kept.sha256 })
        for (const [k, x] of crops.files.entries()) await o.artefacts.put(x, 'png', { expect: crops.kept.crops[k].sha256 })
      }
      const plan: BundlePlan = { files: { stats: data.stats_sha256, reference: check.reference_sha256, prompt: check.prompt_sha256 }, extra: { prompt_sha256: check.prompt_sha256, budget: data.budget, ...(closeupRequired ? { closeup_required: true } : {}) }, ...(crops !== null ? { closeup: { sha256: crops.kept.sha256, crops: crops.kept.crops.map((x) => ({ file: x.file, sha256: x.sha256 })) } } : {}) }
      bundle = (await o.artefacts.materialise(round, d.dir, plan)).bundle
    } catch (error) {
      return no(error instanceof ArtefactRefusal ? error.code : 'error', line((error as Error)?.message, 'The round’s files could not be kept'))
    }
    const dry = await d.engine.commons(['pack', '--round', bundle, '--dry-run'])
    if (!dry.ok) {
      if ('wait' in dry) return no('busy', `${line(dry.wait.words, 'The engine is busy')}: call again in a moment`)
      return no('preflight', `The dry-run pack refused the build (${line(dry.refused.code, 'refused', 40)}): ${line(dry.refused.words, 'no reason was given')}`)
    }
    const code = dry.proof.code_sha256
    if (dry.proof.preflight !== true || typeof code !== 'string' || !SHA_RE.test(code)) return no('preflight', 'The dry-run pack answered without the hash of the round’s code: call again')
    if (dry.proof.triangles !== triangles) return no('stats-mismatch', `The dry-run pack counted ${String(dry.proof.triangles)} triangles and the stats file says ${String(triangles)}`)
    ;(round.build as NonNullable<RoundRecord['build']>).preflight = { ok: true, code_sha256: code }
    const bad = roundProblem(round)
    if (bad !== null) return no('error', `The round’s record could not be made: ${bad}`)
    // 4. On the record: the proof's line carries the round.
    const p = await d.runner.post(c.column, { type: 'step.proof', step_id: a.step_id, hand_in: { agent: caller.agent as string, ask: asked as string }, data: { ...data, code_sha256: code } }, { who: `helper:${caller.agent}`, records: { round } })
    if (!p.ok) return no('ledger', p.words)
    if (p.ignored !== null) return ignoredNo(p.ignored)
    return { ok: true, already: false, words: adopt !== null ? `Round ${c.n} keeps round ${adopt.n} of the old flow${inMain !== null ? ' as it stands in the main branch (it was never sent; nothing is folded again)' : ''} and is recorded. Remove your worktree and end your turn: a trusted reviewer scores it next` : `Round ${c.n}’s build is recorded. Your turn is done: the reviewer scores it next` }
  }

  // ---- The re-shoot's proof (tab 1.5.132) ----
  // A round whose picture is gone, on its build again: the column's author shot view 0 again from the round's OWN commit
  // and left it, with asset-shoot.mjs's shot record, in the round's work folder. Checked here: the commit is the round's
  // own and still in the repository; the picture hashes to what the call says; the shot record says it was drawn at the
  // tier the brief asked for (`tier` = `tier_asked` = the round's tier; a build that does not say is not taken); the
  // engine's dry run of the round's package passes with the same code hash as before. The round's record then names the
  // NEW picture by its own hash (a new picture of the same commit, never a stand-in for the lost one's hash), keeps the
  // views still in the store, and has no review: the re-score that follows is of the new picture. The proof's line keeps
  // what was lost and what was shot (`reshot`).
  async function reshotNow(project: string, caller: FlowCaller, a: { step_id: string; commit: string; picture_sha256: string }, s: Exclude<Awaited<ReturnType<typeof proofStart>>, FlowNo>, asked: string | null): Promise<FlowAnswer> {
    const { o, d, id } = s
    const c = o.ledger.column(id.column) as ColumnRecord
    const round = id.round ? o.ledger.round(id.round) : null
    const waiting = c.step === 'build' && c.round !== null && c.round === id.round && c.progress !== null && !c.progress.built && round !== null && round.build !== null
    // The very picture the round's record names, from its own commit. "Already recorded" only when the column has moved
    // on from this build: while it still waits on it, the hand-in is checked and recorded below like any re-shoot
    // (2026-11-25, column 90: three byte-identical re-shoots were each told "already recorded", nothing was written, and
    // the column stayed on its build and asked again).
    const same = round !== null && round.build !== null && round.build.commit === a.commit && round.build.picture_sha256 === a.picture_sha256
    if (same && !waiting) return { ok: true, already: true, words: `Round ${round.n}’s re-shot picture is already recorded and column ${numberOf(c.column)} has moved on from its build: there is nothing more to hand in` }
    const nb = await bound(s, caller, a.step_id, asked, 'build')
    if (nb !== null) return nb
    if (!waiting || c.round === null || round === null || round.build === null || c.progress === null) return no('not-this-step', `Column ${numberOf(c.column)} is not waiting for that round’s re-shoot: nothing was recorded`)
    if (round.fold !== null || round.pack !== null) return no('not-this-step', `Round ${round.n} was folded or packed already, so its picture is not shot again: nothing was recorded`)
    const was = round.build
    const work = workFolderOf(c.round)
    // 1. The round's own commit.
    if (a.commit !== was.commit) return no('bad-commit', `Round ${round.n}’s own commit is ${was.commit}: re-shoot that one, never another (${a.commit.slice(0, 12)} is not it)`)
    if (!(await d.repo.commit(a.commit))) return no('bad-commit', `The round’s own commit ${a.commit.slice(0, 12)} is not in the project’s repository: if it is gone, hand in failed with that reason`)
    // 2. The new picture, by its own hash.
    const folder = path.join(d.dir, ...work.split('/'))
    const picture = await readFile(path.join(folder, WORK_FILES.picture), MAX_PICTURE)
    if (picture === null) return no('file-missing', `${work}/${WORK_FILES.picture} is not there (in the project’s main folder): shoot it there, then call again`)
    if (sha256Of(picture) !== a.picture_sha256) return no('picture-hash-mismatch', `${WORK_FILES.picture} in the round’s work folder is not the picture the call names (its SHA-256 is ${sha256Of(picture).slice(0, 12)}…): hand in the hash of that very file`)
    // 3. Its shot record: the tier the engine drew, beside the tier asked, which must be the round's own.
    const sh = await shotOf(folder, work, budgetOf(c.block, await factsOf(d, c.block)).tier)
    if ('ok' in sh) return sh
    const { bytes: shotBytes, entry } = sh
    // 4. Keep it, write the round's bundle with the new picture, and ask the engine for its dry-run pack.
    const check = await checkOf(o, c)
    if (check === null) return no('no-check', 'The run’s online check cannot be found in the log: nothing was recorded')
    const built = await builtLine(o, round.round)
    const statsSha = built !== null && typeof built.data.stats_sha256 === 'string' ? built.data.stats_sha256 : null
    const budget = built !== null && isObj(built.data.budget) ? built.data.budget : null
    const gone = goneOf(o, round)
    // The same picture byte for byte keeps the round's trusted review of it while the column still counts that review
    // (nothing was gone, column 90); otherwise, as before, the re-shot picture is scored again.
    const keepReview = same && c.progress.reviewed && round.review !== null && round.review.against.picture_sha256 === a.picture_sha256
    const next: RoundRecord = { ...structuredClone(round), build: { ...structuredClone(was), picture_sha256: a.picture_sha256, views_sha256: was.views_sha256.filter((v) => !gone.includes(v)), preflight: { ok: false, code_sha256: null } }, ...(keepReview ? {} : { review: null, verdict: null }) }
    let bundle: string
    try {
      await o.artefacts.put(picture, 'png', { expect: a.picture_sha256 })
      await o.artefacts.put(shotBytes, 'json')
      const plan: BundlePlan = { files: { ...(statsSha !== null ? { stats: statsSha } : {}), reference: check.reference_sha256, prompt: check.prompt_sha256 }, extra: { prompt_sha256: check.prompt_sha256, ...(budget !== null ? { budget } : {}) } }
      // The dry run reads the build with no review, as a build is checked before its review (a reviewed round needs a
      // build whose preflight passed, and this one's is only being run now).
      bundle = (await o.artefacts.materialise({ ...next, review: null, verdict: null }, d.dir, plan, { step: handedIn(round) })).bundle
    } catch (error) {
      return no(error instanceof ArtefactRefusal ? error.code : 'error', line((error as Error)?.message, 'The re-shot picture could not be kept'))
    }
    const dry = await d.engine.commons(['pack', '--round', bundle, '--dry-run'])
    if (!dry.ok) {
      if ('wait' in dry) return no('busy', `${line(dry.wait.words, 'The engine is busy')}: call again in a moment`)
      return no('preflight', `The dry-run pack refused the re-shot round (${line(dry.refused.code, 'refused', 40)}): ${line(dry.refused.words, 'no reason was given')}`)
    }
    const code = dry.proof.code_sha256
    if (dry.proof.preflight !== true || typeof code !== 'string' || !SHA_RE.test(code)) return no('preflight', 'The dry-run pack answered without the hash of the round’s code: call again')
    if (was.preflight.ok && code !== was.preflight.code_sha256) return no('preflight', `The dry-run pack hashed other code (${code.slice(0, 12)}…) than the round’s own build (${String(was.preflight.code_sha256).slice(0, 12)}…): the round is re-shot from exactly its own commit`)
    ;(next.build as NonNullable<RoundRecord['build']>).preflight = { ok: true, code_sha256: code }
    const bad = roundProblem(next)
    if (bad !== null) return no('error', `The round’s record could not be made: ${bad}`)
    const shooter = await whoOf(project, caller)
    // The re-score that follows is a new try of the round's review.
    // A try the round never had (triesOf), two at least.
    const reviewAttempt = Math.max(2, (await triesOf(o, c.column, round.round)).review)
    const reshot = { from: was.picture_sha256, picture_sha256: a.picture_sha256, commit: a.commit, tier: entry.tier, tier_asked: entry.tier_asked, shot_sha256: sha256Of(shotBytes), views_dropped: was.views_sha256.length - (next.build as NonNullable<RoundRecord['build']>).views_sha256.length, by: shooter.model || shooter.seat, review_attempt: reviewAttempt, ...(same ? { same_picture: true } : {}), ...(keepReview ? { review_kept: true } : {}) }
    const data = { commit: a.commit, picture_sha256: a.picture_sha256, ...(statsSha !== null ? { stats_sha256: statsSha } : {}), reference_sha256: check.reference_sha256, prompt_sha256: check.prompt_sha256, ...(budget !== null ? { budget } : {}), triangles: was.stats.triangles, tier: was.stats.tier, code_sha256: code, reshot }
    const p = await d.runner.post(c.column, { type: 'step.proof', step_id: a.step_id, hand_in: { agent: caller.agent as string, ask: asked as string }, data }, { who: `helper:${caller.agent}`, records: { round: next } })
    if (!p.ok) return no('ledger', p.words)
    if (p.ignored !== null) return ignoredNo(p.ignored)
    if (keepReview) return { ok: true, already: false, words: `Round ${c.n} is re-shot and recorded: the same picture byte for byte (${a.picture_sha256.slice(0, 12)}…), so its trusted review stands and it goes on. Remove your worktree and end your turn` }
    return { ok: true, already: false, words: `Round ${c.n} is re-shot and recorded (${a.picture_sha256.slice(0, 12)}…, the ${entry.tier} tier). Remove your worktree and end your turn: a trusted reviewer scores the new picture next` }
  }

  // ---- The same round merged with the main branch again (24 Nov 2026, column 90) ----
  // Evani.App's own import moved the main branch under the round, so its fold found a conflict. Its author merged the
  // main branch into the round's branch and shot view 0 again from the merge. Checked here: the merge commit holds the
  // round's own commit and the main branch as it is now; the picture hashes to what the call says; the engine's dry run
  // of the round's package passes with the round's own triangle count. The round's record then names the merge commit
  // (built on the main branch as it is now, with the files it changes from there). The same picture keeps the round's
  // trusted review and verdict, so the fold comes next; a changed one is the round's new picture, drawn at its tier,
  // with no review: a trusted reviewer scores it first.
  async function remergedNow(project: string, caller: FlowCaller, a: { step_id: string; commit: string; picture_sha256: string }, s: Exclude<Awaited<ReturnType<typeof proofStart>>, FlowNo>, asked: string | null): Promise<FlowAnswer> {
    const { o, d, id } = s
    const c = o.ledger.column(id.column) as ColumnRecord
    const round = id.round ? o.ledger.round(id.round) : null
    if (round !== null && round.build !== null && round.build.commit === a.commit && round.build.picture_sha256 === a.picture_sha256 && c.progress?.built === true) return { ok: true, already: true, words: `Round ${round.n}’s merge is already recorded: there is nothing more to hand in` }
    // A packed round's merge is on its proof's line (fold_from), not in its record.
    if (round !== null && round.pack !== null && round.build !== null && round.build.picture_sha256 === a.picture_sha256 && (c.progress?.built === true || round.fold !== null) && (await foldFromOf(o, round.round).catch(() => null))?.commit === a.commit) return { ok: true, already: true, words: `Round ${round.n}’s merge is already recorded: there is nothing more to hand in` }
    const nb = await bound(s, caller, a.step_id, asked, 'build')
    if (nb !== null) return nb
    if (c.step !== 'build' || c.round === null || c.round !== id.round || c.progress === null || c.progress.built || round === null || round.build === null) return no('not-this-step', `Column ${numberOf(c.column)} is not waiting for that round’s merge: nothing was recorded`)
    if (round.fold !== null) return no('not-this-step', `Round ${round.n} was folded already: nothing was recorded`)
    // A round packed (and maybe sent, even live) before it was folded (2 Dec 2026, Evani.Dev columns 172, 176, 184): its fold
    // waited MAX_FOLD_WAITS times, so the pack and the send went first, and the fold that was still owed met a conflict
    // Evani.App's own fold caused. Before, its merge again was refused "folded or packed already" on every try while the
    // column asked for it again, and the round never reached this PC. Now it is taken with the same checks and the same
    // picture byte for byte (the look that was packed and sent; a changed one could never be scored again for it), and the
    // round's record stays as it was packed and sent: only its fold folds the merge commit (`fold_from`, foldFor). The
    // merge commit's own code hash may differ from the pack's (the round's change now read against the newer main branch).
    const packed = round.pack
    const was = round.build
    const work = workFolderOf(c.round)
    const packedChanged = (what: string): FlowNo => no('packed-changed', line(`Round ${round.n} is packed already${round.send !== null ? ' and sent' : ''} (${(packed as NonNullable<RoundRecord['pack']>).version}), so its merge may change nothing of it, and ${what}: if the main branch cannot be merged in without that, hand in failed with that reason`, 'The packed round may not change', 370))
    // 1. The merge commit: the round's own work, with the main branch as it is now merged in.
    if (a.commit === was.commit) return no('bad-commit', `${a.commit.slice(0, 12)} is the round’s own commit, which does not merge: merge the main branch into it, commit the merge, and hand that commit in`)
    if (!(await d.repo.commit(a.commit))) return no('bad-commit', `The commit ${a.commit.slice(0, 12)} is not in the project’s repository: commit the merge on your branch first, then call again`)
    if (!(await d.repo.ancestor(was.commit, a.commit))) return no('not-on-base', `The commit ${a.commit.slice(0, 12)} does not hold the round’s own commit ${was.commit.slice(0, 12)}: merge the main branch into the round’s branch, never build it again`)
    const head = d.repo.head ? await d.repo.head().catch(() => null) : null
    // The main branch may have moved on again since the author merged it in (columns 84 and 96, 25 Nov 2026: it moved
    // several times while their merges waited). The merge then counts on the main branch's commit it took in (the merge
    // base of the main branch and the merge commit), as long as that is newer than the round's own base: the fold merges
    // it into the main branch as it is then, and a new clash from Evani.App's own import comes back as another merge
    // again (MAX_REMERGES). A merge that took in nothing newer than the round's own base is refused as before.
    let onto = head ?? was.merge_base
    if (head !== null && !(await d.repo.ancestor(head, a.commit))) {
      const took = d.repo.mergeBase ? await d.repo.mergeBase(head, a.commit).catch(() => null) : null
      const newer = took !== null && COMMIT_RE.test(took) && took !== was.merge_base && (await d.repo.ancestor(was.merge_base, took)) && !(await d.repo.ancestor(took, was.commit))
      if (!newer) return no('not-on-base', `The commit ${a.commit.slice(0, 12)} does not hold the main branch (${head.slice(0, 12)} now) newer than the round’s own base ${was.merge_base.slice(0, 12)}: merge the main branch in, then call again`)
      onto = took
    }
    const files = await d.repo.files(onto, a.commit)
    if (files === null) return no('error', 'The commit’s files could not be read from the repository: call again')
    if (Object.keys(files).length === 0) {
      // 2026-11-24, column 71: the main branch holds the round's work byte for byte already. When the main branch's
      // version of the block is the one live on Evani.app, that is no failure: the run ends "already live, nothing to send".
      const live = o.ledger.block(c.block)?.live ?? null
      if (live !== null && (await liveInMain(d, c.block, live.version))) {
        const why = `the main branch holds its work byte for byte (the merge ${a.commit.slice(0, 12)} changes no file), and that is the version live on Evani.app (${live.version})`
        const p = await d.runner.post(c.column, { type: 'step.failed', step_id: a.step_id, hand_in: { agent: caller.agent as string, ask: asked as string }, code: ALREADY_LIVE, words: why, final: true }, { who: `helper:${caller.agent}` })
        if (!p.ok) return no('ledger', p.words)
        if (p.ignored !== null) return ignoredNo(p.ignored)
        return { ok: true, already: false, words: `Recorded: round ${c.n} is live on Evani.app already, so there is nothing to fold or send. Remove any extra worktree and end your turn` }
      }
      return no('no-change', 'The merge commit changes no file from the main branch: the round’s own work is missing from it')
    }
    // 2. The picture of the merge commit: the same one keeps the review; a changed one needs its shot record at the tier.
    const folder = path.join(d.dir, ...work.split('/'))
    const picture = await readFile(path.join(folder, WORK_FILES.picture), MAX_PICTURE)
    if (picture === null) return no('file-missing', `${work}/${WORK_FILES.picture} is not there (in the project’s main folder): shoot it there, then call again`)
    if (sha256Of(picture) !== a.picture_sha256) return no('picture-hash-mismatch', `${WORK_FILES.picture} in the round’s work folder is not the picture the call names (its SHA-256 is ${sha256Of(picture).slice(0, 12)}…): hand in the hash of that very file`)
    const changed = a.picture_sha256 !== was.picture_sha256
    if (changed && packed !== null) return packedChanged(`its picture changed (${a.picture_sha256.slice(0, 12)}…, not ${was.picture_sha256.slice(0, 12)}…)`)
    let shot: { bytes: Buffer; entry: Record<string, unknown> } | null = null
    if (changed) {
      const sh = await shotOf(folder, work, budgetOf(c.block, await factsOf(d, c.block)).tier)
      if ('ok' in sh) return sh
      shot = sh
    }
    // 3. Keep it, write the round's bundle and ask the engine for its dry-run pack.
    const check = await checkOf(o, c)
    if (check === null) return no('no-check', 'The run’s online check cannot be found in the log: nothing was recorded')
    const built = await builtLine(o, round.round)
    const statsSha = built !== null && typeof built.data.stats_sha256 === 'string' ? built.data.stats_sha256 : null
    const budget = built !== null && isObj(built.data.budget) ? built.data.budget : null
    const next: RoundRecord = {
      ...structuredClone(round),
      build: { ...structuredClone(was), commit: a.commit, merge_base: onto, files, picture_sha256: a.picture_sha256, views_sha256: changed ? [] : [...was.views_sha256], preflight: { ok: false, code_sha256: null } },
      ...(changed ? { review: null, verdict: null } : {})
    }
    let bundle: string
    try {
      if (changed) {
        await o.artefacts.put(picture, 'png', { expect: a.picture_sha256 })
        if (shot !== null) await o.artefacts.put(shot.bytes, 'json')
      }
      const plan: BundlePlan = { files: { ...(statsSha !== null ? { stats: statsSha } : {}), reference: check.reference_sha256, prompt: check.prompt_sha256 }, extra: { prompt_sha256: check.prompt_sha256, ...(budget !== null ? { budget } : {}) } }
      // The dry run reads the merge commit's build as a build is checked before its review: with no review yet. The
      // record that keeps the round's trusted review (an unchanged picture) is only a valid record once this very dry run
      // has passed (a reviewed round needs a build whose preflight passed), so it is never the one written out for it
      // (column 84, tab 1.5.140: three hand-ins refused "a reviewed round needs a build whose preflight passed"). The
      // fold writes the round's bundle again from its record, review and all. A packed round's dry run reads it as unpacked
      // too: a record with a pack and no review is no valid record.
      // Written as a step's bundle (artefacts.ts, 3 Dec 2026, column 172): the round's bundle.json stays its record, packed
      // and sent as it is, never rewritten as an unsent round.
      bundle = (await o.artefacts.materialise({ ...next, review: null, verdict: null, pack: null, send: null }, d.dir, plan, { step: handedIn(round) })).bundle
    } catch (error) {
      return no(error instanceof ArtefactRefusal ? error.code : 'error', line((error as Error)?.message, 'The merged round could not be kept'))
    }
    // The merge again's own check, ahead of the commands only waiting in the engine's lane (foldFor).
    const dry = await d.engine.commons(['pack', '--round', bundle, '--dry-run'], { first: true })
    if (!dry.ok) {
      if ('wait' in dry) return no('busy', `${line(dry.wait.words, 'The engine is busy')}: call again in a moment`)
      return no('preflight', `The dry-run pack refused the merged round (${line(dry.refused.code, 'refused', 40)}): ${line(dry.refused.words, 'no reason was given')}`)
    }
    const code = dry.proof.code_sha256
    if (dry.proof.preflight !== true || typeof code !== 'string' || !SHA_RE.test(code)) return no('preflight', 'The dry-run pack answered without the hash of the round’s code: call again')
    if (dry.proof.triangles !== was.stats.triangles) return no('stats-mismatch', `The dry-run pack counted ${String(dry.proof.triangles)} triangles and the round counted ${was.stats.triangles}: the merge must not change the block’s own geometry (if it has to, hand in failed with that reason)`)
    ;(next.build as NonNullable<RoundRecord['build']>).preflight = { ok: true, code_sha256: code }
    // A packed round's record is not changed: its merge is checked as the build its fold reads (no package).
    const bad = roundProblem(packed !== null ? { ...next, pack: null, send: null } : next)
    if (bad !== null) return no('error', `The round’s record could not be made: ${bad}`)
    const merger = await whoOf(project, caller)
    // A try the round never had (triesOf), two at least.
    const reviewAttempt = Math.max(2, (await triesOf(o, c.column, round.round)).review)
    const remerged = { from: was.commit, onto, picture_changed: changed, by: merger.model || merger.seat, review_attempt: reviewAttempt, ...(shot !== null ? { tier: shot.entry.tier, tier_asked: shot.entry.tier_asked, shot_sha256: sha256Of(shot.bytes) } : {}), ...(packed !== null ? { packed: packed.version } : {}) }
    const data = { commit: a.commit, picture_sha256: a.picture_sha256, ...(statsSha !== null ? { stats_sha256: statsSha } : {}), reference_sha256: check.reference_sha256, prompt_sha256: check.prompt_sha256, ...(budget !== null ? { budget } : {}), triangles: was.stats.triangles, tier: was.stats.tier, code_sha256: code, remerged, ...(packed !== null ? { fold_from: structuredClone(next.build) } : {}) }
    const p = await d.runner.post(c.column, { type: 'step.proof', step_id: a.step_id, hand_in: { agent: caller.agent as string, ask: asked as string }, data }, { who: `helper:${caller.agent}`, ...(packed !== null ? {} : { records: { round: next } }) })
    if (!p.ok) return no('ledger', p.words)
    if (p.ignored !== null) return ignoredNo(p.ignored)
    return { ok: true, already: false, words: changed ? `Round ${c.n} is merged and recorded; its picture changed, so a trusted reviewer scores it next. Remove any extra worktree and end your turn` : `Round ${c.n} is merged and recorded with the same picture, so its trusted review stands and Evani.App folds it next${packed !== null ? ` (its package ${packed.version} stays as it is)` : ''}. Remove any extra worktree and end your turn` }
  }

  // ---- A code item's two proofs (tab 1.5.138) ----
  // The author's: the commit is in the repository, built on the round's base and a change; run.json in the round's work
  // folder hashes to what the call says, is mech-run.mjs's report of this mechanic, and is held to the catalogue's marks
  // here (a failed run is recorded, and caps the review).
  type ProofStarted = Exclude<Awaited<ReturnType<typeof proofStart>>, FlowNo>
  async function codeBuiltNow(project: string, caller: FlowCaller, a: { step_id: string; commit: string; run_sha256: string }, s: ProofStarted, asked: string | null): Promise<FlowAnswer> {
    const { o, d, id } = s
    const c = o.ledger.column(id.column) as ColumnRecord
    const kept = id.round ? o.ledger.round(id.round) : null
    if (kept !== null && kept.build !== null && kept.build.commit === a.commit && kept.build.picture_sha256 === a.run_sha256) return { ok: true, already: true, words: `Round ${kept.n}’s build is already recorded: there is nothing more to hand in` }
    const nb = await bound(s, caller, a.step_id, asked, 'build')
    if (nb !== null) return nb
    if (c.step !== 'build' || c.round === null || c.round !== id.round || c.progress === null || c.progress.built) return no('not-this-step', `Column ${numberOf(c.column)} is not waiting for that round’s build: nothing was recorded`)
    const check = await checkOf(o, c)
    if (check === null) return no('no-check', 'The run’s check cannot be found in the log: nothing was recorded')
    const k = mechanicOf(d, c.block)
    if (k === null) return no('no-mechanic', `${c.block} is not a mechanic of this checkout’s catalogue: nothing was recorded`)
    const { base } = baseOf(o, c, check)
    if (!(await d.repo.commit(a.commit))) return no('bad-commit', `The commit ${a.commit.slice(0, 12)} is not in the project’s repository: commit your work on your branch first, then call again`)
    if (!(await d.repo.ancestor(base.commit, a.commit))) return no('not-on-base', `The commit ${a.commit.slice(0, 12)} is not built on the round’s base ${base.commit.slice(0, 12)}: rebase your branch onto it, then call again`)
    const files = await d.repo.files(base.commit, a.commit)
    if (files === null) return no('error', 'The commit’s files could not be read from the repository: call again')
    if (Object.keys(files).length === 0) return no('no-change', 'The commit changes no file since the round’s base: there is nothing to hand in')
    const notOwn = thirdPartyFileProblem(Object.keys(files))
    if (notOwn !== null) return no('not-own-work', notOwn)
    const work = workFolderOf(c.round)
    const refs = await referencesIn(path.join(d.dir, ...work.split('/')))
    if ('why' in refs) return no('bad-references', refs.why)
    const noResearch = await researchRefusal(o, project, caller, c, refs.list)
    if (noResearch !== null) return researchRefused(project, s.d, caller, asked, a.step_id, c, noResearch)
    const bytes = await readFile(path.join(d.dir, ...work.split('/'), RUN_FILE), MAX_RUN_BYTES)
    if (bytes === null) return no('file-missing', `${work}/${RUN_FILE} is not there (in the project’s main folder): run node tools/mechanics/mech-run.mjs --mechanic ${k.m.id} --out ${work}, then call again`)
    if (sha256Of(bytes) !== a.run_sha256) return no('run-mismatch', `${RUN_FILE} in the round’s work folder is not the report the call names (its SHA-256 is ${sha256Of(bytes).slice(0, 12)}…): hand in the hash of that very file`)
    let report: unknown
    try {
      report = JSON.parse(bytes.toString('utf8'))
    } catch {
      report = null
    }
    const r = runOf(report, k.m)
    if ('refused' in r) return no('run-mismatch', `${r.refused}: run tools/mechanics/mech-run.mjs --mechanic ${k.m.id} --out ${work} and hand in its own report`)
    const round: RoundRecord = {
      v: 1,
      round: c.round,
      block: c.block,
      n: c.n,
      column: c.column,
      install: deps.install,
      base,
      built_from: [],
      build: {
        commit: a.commit,
        merge_base: base.commit,
        files,
        picture_sha256: a.run_sha256,
        views_sha256: [],
        stats: { triangles: 0, tier: 'low' },
        preflight: { ok: true, code_sha256: sha256Of(Buffer.from(canon(files))) },
        author: await whoOf(project, caller),
        code: { spec_sha256: check.reference_sha256, run: r.run }
      },
      review: null,
      verdict: null,
      fold: null,
      pack: null,
      send: null
    }
    const bad = roundProblem(round)
    if (bad !== null) return no('error', `The round’s record could not be made: ${bad}`)
    try {
      await o.artefacts.put(bytes, 'json', { expect: a.run_sha256 })
    } catch (error) {
      return no(error instanceof ArtefactRefusal ? error.code : 'error', line((error as Error)?.message, 'The run report could not be kept'))
    }
    const data = { commit: a.commit, run_sha256: a.run_sha256, reference_sha256: check.reference_sha256, prompt_sha256: check.prompt_sha256, code_sha256: (round.build as NonNullable<RoundRecord['build']>).preflight.code_sha256, run_pass: r.run.pass, ...researchOf(refs.list) }
    const p = await d.runner.post(c.column, { type: 'step.proof', step_id: a.step_id, hand_in: { agent: caller.agent as string, ask: asked as string }, data }, { who: `helper:${caller.agent}`, records: { round } })
    if (!p.ok) return no('ledger', p.words)
    if (p.ignored !== null) return ignoredNo(p.ignored)
    return { ok: true, already: false, words: `Round ${c.n}’s build is recorded${r.run.pass ? '' : ` (its automatic run did not pass: ${line(r.run.why, '', 200)}; its score is capped)`}. Your turn is done: the reviewer reviews its code next` }
  }
  // The reviewer's: { step_id, score, findings, checks, summary } (mechanics.ts codeReviewOf), scored against the
  // mechanic's spec on the round's run report, judged against the mechanic's best kept round.
  function codeReviewedNow(project: string, caller: FlowCaller, args: Record<string, unknown>, s: ProofStarted, asked: string | null): Promise<FlowAnswer> {
    const bad = onlyKeys(args, ['step_id', 'score', 'findings', 'checks', 'summary'])
    if (bad) return Promise.resolve(no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of a mechanic’s round_reviewed (step_id, score, findings, checks, summary): the model is Evani.App’s to read`))
    return serial(s.d, async (): Promise<FlowAnswer> => {
      const { o, d, id } = s
      const c = o.ledger.column(id.column) as ColumnRecord
      const round = id.round ? o.ledger.round(id.round) : null
      if (round !== null && round.review !== null && round.review.reviewer.seat === caller.agent && round.review.code !== undefined) return { ok: true, already: true, words: `Round ${round.n}’s code review is already recorded: there is nothing more to hand in` }
      const nb = await bound(s, caller, args.step_id as string, asked, 'review')
      if (nb !== null) return nb
      if (c.step !== 'review' || c.round === null || c.round !== id.round || c.progress === null || c.progress.reviewed || round === null || round.build === null) return no('not-this-step', `Column ${numberOf(c.column)} is not waiting for that round’s review: nothing was recorded`)
      if (round.build.author.seat === caller.agent) return no('same-helper', 'A round is never reviewed by the helper that wrote it: nothing was recorded')
      const check = await checkOf(o, c)
      if (check === null) return no('no-check', 'The run’s check cannot be found in the log: nothing was recorded')
      const k = mechanicOf(d, c.block)
      if (k === null) return no('no-mechanic', `${c.block} is not a mechanic of this checkout’s catalogue: nothing was recorded`)
      const run = round.build.code?.run ?? { pass: false, why: 'no automatic run is recorded', moved_m: 0, boxes_knocked: 0, landed_on_box: false, same_every_time: false }
      const rv = codeReviewOf(args, k.checks, run)
      if ('refused' in rv) return no('bad-arguments', rv.refused)
      const reviewed: RoundRecord = {
        ...structuredClone(round),
        review: { stars: rv.stars, wrong: rv.wrong, fixes: rv.fixes, against: { reference_sha256: check.reference_sha256, prompt_id: check.prompt_id, prompt_version: check.prompt_version, picture_sha256: round.build.picture_sha256 }, reviewer: await whoOf(project, caller), at: iso(), code: rv.code }
      }
      const problem = roundProblem(reviewed)
      if (problem !== null) return no('error', `The review’s record could not be made: ${problem}`)
      const base: QualityBase = { score: codeBest(o, c.block, check.reference_sha256), lock: { reference_sha256: check.reference_sha256, prompt_version: check.prompt_version, first: false } }
      const p = await d.runner.post(c.column, { type: 'review.recorded', step_id: args.step_id as string, hand_in: { agent: caller.agent as string, ask: asked as string }, round: reviewed, base, list: await deps.trusted() }, { who: `helper:${caller.agent}` })
      if (!p.ok) return no('ledger', p.words)
      if (p.ignored !== null) return ignoredNo(p.ignored)
      const v = o.ledger.round(reviewed.round)?.verdict
      // Kept: the engine's fold takes catalogue blocks only, so the home's orchestrator is told where the code is, once.
      if (v && handInOk(v)) {
        const where = `${worktreeOf(d, c).branch} at ${round.build.commit.slice(0, 12)}`
        void deps.tell(d.project, { column: c.column, block: c.block, code: 'mechanic-kept', words: line(`${k.m.name}: round ${c.n} passed its trusted code review (${starsText100(rv.stars)}) and is kept on ${where}. It is never sent; the engine’s fold takes catalogue blocks only, so folding it into ${await d.repo.branch()} is this checkout’s own to do`, 'A mechanic round is kept', 380) }).catch(() => false)
      }
      return { ok: true, already: false, stars: rv.stars, words: `Round ${c.n}’s code review is recorded (${rv.stars} of 5, shown as ${starsText100(rv.stars)}${rv.code.capped ? ', capped' : ''}). Your turn is done${v ? `: ${line(v.why, '')}` : ''}` }
    }).catch((error) => no('error', line((error as Error)?.message, 'It did not work')))
  }

  function roundBuilt(project: string, caller: FlowCaller, args: unknown): Promise<FlowAnswer> {
    return inTime('build', project, caller, args, (asked) => roundBuiltNow(project, caller, args, asked))
  }
  // `asked`: the seat's open ask when the call came in (inTime), or null: none, and the hand-in is refused.
  async function roundBuiltNow(project: string, caller: FlowCaller, args: unknown, asked: string | null): Promise<FlowAnswer> {
    if (!isObj(args)) return no('bad-arguments', 'round_built takes { step_id, commit, picture_sha256, stats }')
    const s = await proofStart(project, caller, args.step_id, 'build', 'author')
    if ('ok' in s) return s
    // A code item's build (tab 1.5.138): its commit and its automatic run's report.
    if (isCodeBlock(s.c.block)) {
      const bad = onlyKeys(args, ['step_id', 'commit', 'run_sha256'])
      if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of a mechanic’s round_built (step_id, commit, run_sha256)`)
      if (typeof args.commit !== 'string' || !COMMIT_RE.test(args.commit)) return no('bad-arguments', 'commit is the round’s full commit id (40 hex digits)')
      if (typeof args.run_sha256 !== 'string' || !SHA_RE.test(args.run_sha256)) return no('bad-arguments', `run_sha256 is the SHA-256 of the round’s ${RUN_FILE} (64 hex digits)`)
      const a = { step_id: args.step_id as string, commit: args.commit, run_sha256: args.run_sha256 }
      return serial(s.d, () => codeBuiltNow(project, caller, a, s, asked)).catch((error) => no('error', line((error as Error)?.message, 'It did not work')))
    }
    const bad = onlyKeys(args, ['step_id', 'commit', 'picture_sha256', 'stats', 'closeup', 'failed'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of round_built (step_id, commit, picture_sha256, stats, closeup; or step_id and failed for a re-shoot)`)
    if (args.closeup !== undefined && (typeof args.closeup !== 'string' || args.closeup.trim() === '' || args.closeup.length > 400)) return no('bad-arguments', `closeup is the path of the round’s close-up evidence file in its work folder (${CLOSEUP_FILE})`)
    // A round that has its build already is on its build again only to be re-shot (tab 1.5.132).
    const kept = s.id.round ? s.o.ledger.round(s.id.round) : null
    const reshoot = kept !== null && kept.build !== null
    // Or the same round merging the main branch in again after Evani.App's own import moved it.
    const remerge = reshoot && typeof args.step_id === 'string' && (await remergeOf(s.o, s.c, args.step_id)) !== null
    if (args.failed !== undefined) {
      // Also an answer to a brief that keeps a round of the old flow (tab 1.5.135).
      const adopting = !reshoot && kept === null && adoptOf(await checkOf(s.o, s.c), s.c) !== null
      if (!reshoot && !adopting) return no('bad-arguments', 'failed is only an answer to a re-shoot brief (or one that keeps an old round): a build hands in its commit, picture and stats')
      if (typeof args.failed !== 'string' || args.failed.trim().length < 3) return no('bad-arguments', `failed is one plain line: why the round cannot be ${reshoot ? 're-shot' : 'kept'}`)
      if (onlyKeys(args, ['step_id', 'failed'])) return no('bad-arguments', `A ${reshoot ? 're-shoot' : 'round'} that cannot be made hands in only its step id and why (failed)`)
      const why = line(args.failed, 'no reason was given', 300)
      return serial(s.d, async (): Promise<FlowAnswer> => {
        const nb = await bound(s, caller, args.step_id as string, asked, 'build')
        if (nb !== null) return nb
        const c = s.o.ledger.column(s.id.column) as ColumnRecord
        if (c.step !== 'build' || c.round !== s.id.round || c.progress === null || c.progress.built) return no('not-this-step', `Column ${numberOf(c.column)} is not waiting for that round’s ${reshoot ? 're-shoot' : 'build'}: nothing was recorded`)
        const p = await s.d.runner.post(c.column, { type: 'step.failed', step_id: args.step_id as string, hand_in: { agent: caller.agent as string, ask: asked as string }, code: remerge ? MERGE_CONFLICT : reshoot ? RESHOOT_FAILED : ADOPT_FAILED, words: why, final: true }, { who: `helper:${caller.agent}` })
        if (!p.ok) return no('ledger', p.words)
        if (p.ignored !== null) return ignoredNo(p.ignored)
        return { ok: true, already: false, words: `Recorded: the round is not ${remerge ? 'merged again' : reshoot ? 're-shot' : 'kept'}, and its card says why. Remove your worktree and end your turn` }
      }).catch((error) => no('error', line((error as Error)?.message, 'It did not work')))
    }
    if (typeof args.commit !== 'string' || !COMMIT_RE.test(args.commit)) return no('bad-arguments', 'commit is the round’s full commit id (40 hex digits)')
    if (typeof args.picture_sha256 !== 'string' || !SHA_RE.test(args.picture_sha256)) return no('bad-arguments', 'picture_sha256 is the SHA-256 of the round’s picture file (64 hex digits)')
    if (remerge) {
      const r = { step_id: args.step_id as string, commit: args.commit, picture_sha256: args.picture_sha256 }
      return serial(s.d, () => remergedNow(project, caller, r, s, asked)).catch((error) => no('error', line((error as Error)?.message, 'It did not work')))
    }
    if (reshoot) {
      // A re-shoot hands in no stats: the round's own count stands (stats sent anyway are not read).
      const r = { step_id: args.step_id as string, commit: args.commit, picture_sha256: args.picture_sha256 }
      return serial(s.d, () => reshotNow(project, caller, r, s, asked)).catch((error) => no('error', line((error as Error)?.message, 'It did not work')))
    }
    if (!isObj(args.stats)) return no('bad-arguments', 'stats is the contents of the stats file, unchanged')
    const a = { step_id: args.step_id as string, commit: args.commit, picture_sha256: args.picture_sha256, stats: args.stats, ...(typeof args.closeup === 'string' ? { closeup: args.closeup } : {}) }
    return serial(s.d, () => builtNow(project, caller, a, s, asked)).catch((error) => no('error', line((error as Error)?.message, 'It did not work')))
  }

  function roundReviewed(project: string, caller: FlowCaller, args: unknown): Promise<FlowAnswer> {
    return inTime('review', project, caller, args, (asked) => roundReviewedNow(project, caller, args, asked))
  }
  async function roundReviewedNow(project: string, caller: FlowCaller, args: unknown, asked: string | null): Promise<FlowAnswer> {
    if (!isObj(args)) return no('bad-arguments', 'round_reviewed takes { step_id, cats, wrong, fixes }')
    const s = await proofStart(project, caller, args.step_id, 'review', 'reviewer')
    if ('ok' in s) return s
    if (isCodeBlock(s.c.block)) return codeReviewedNow(project, caller, args, s, asked)
    const bad = onlyKeys(args, ['step_id', 'cats', 'wrong', 'fixes'])
    if (bad) return no('bad-arguments', `“${bad.slice(0, 40)}” is not a field of round_reviewed (step_id, cats, wrong, fixes): the total and the model are Evani.App’s to work out`)
    const cats = args.cats
    if (!isObj(cats) || Object.keys(cats).length !== SCORE_CATS.length || !SCORE_CATS.every((k) => Number.isInteger(cats[k]) && (cats[k] as number) >= 0 && (cats[k] as number) <= 20)) {
      return no('bad-arguments', `cats holds the five scores, each a whole number from 0 to 20: ${SCORE_CATS.join(', ')}`)
    }
    const lines = (v: unknown): string[] | null => (Array.isArray(v) && v.length <= MAX_LINES && v.every((x) => typeof x === 'string' && x.trim() !== '' && x.length <= 300) ? (v as string[]).map((x) => line(x, '')) : null)
    const wrong = lines(args.wrong)
    const fixes = lines(args.fixes)
    if (wrong === null || fixes === null) return no('bad-arguments', `wrong and fixes are lists of up to ${MAX_LINES} plain lines (300 characters each)`)
    const five = Object.fromEntries(SCORE_CATS.map((k) => [k, cats[k] as number])) as Record<ScoreCat, number>
    return serial(s.d, async (): Promise<FlowAnswer> => {
      const { o, d, id } = s
      const c = o.ledger.column(id.column) as ColumnRecord
      const round = id.round ? o.ledger.round(id.round) : null
      // "Already recorded" only once the column has its review of that round: never while it waits for this round's review
      // again (a re-score). 27 Nov 2026, column 143: the owner's Submit asked round 12 to be scored again, the tab handed
      // the step to the same reviewer, which handed in the same scores; "already recorded" gave the step no proof, so it
      // failed and the same helper was woken again (review/2, review/3) until the column was stopped. Now that hand-in is
      // the step's proof, its reviewer read from Evani.App's own record of the session that hands it in.
      const waiting = c.step === 'review' && c.round !== null && c.round === id.round && c.progress !== null && !c.progress.reviewed
      if (!waiting && round !== null && round.review !== null && canon(round.review.cats ?? null) === canon(five) && round.review.reviewer.seat === caller.agent) return { ok: true, already: true, words: `Round ${round.n}’s review is already recorded: there is nothing more to hand in` }
      // The hand-in binding (a) to (c), before anything is read for it: only the ask Evani.App gave this helper, now.
      const nb = await bound(s, caller, args.step_id as string, asked, 'review')
      if (nb !== null) return nb
      if (c.step !== 'review' || c.round === null || c.round !== id.round || c.progress === null || c.progress.reviewed || round === null || round.build === null) return no('not-this-step', `Column ${numberOf(c.column)} is not waiting for that round’s review: nothing was recorded`)
      if (round.build.author.seat === caller.agent) return no('same-helper', 'A round is never reviewed by the helper that built it: nothing was recorded')
      const check = await checkOf(o, c)
      if (check === null) return no('no-check', 'The run’s online check cannot be found in the log: nothing was recorded')
      const by = await whoSeen(project, caller)
      const total = totalOfCats(five)
      const reviewed: RoundRecord = {
        ...structuredClone(round),
        review: {
          total,
          stars: starsOfTotal(total),
          cats: five,
          wrong,
          fixes,
          against: { reference_sha256: check.reference_sha256, prompt_id: check.prompt_id, prompt_version: check.prompt_version, picture_sha256: round.build.picture_sha256 },
          reviewer: by.who,
          at: iso()
        }
      }
      const problem = roundProblem(reviewed)
      if (problem !== null) return no('error', `The review’s record could not be made: ${problem}`)
      const base: QualityBase = { score: baseOf(o, c, check).score, lock: { reference_sha256: check.reference_sha256, prompt_version: check.prompt_version, first: check.first } }
      // The run that handed it in goes on the review's own line (never into the round's receipt, which Evani.app reads): a
      // review with no model is read again only from that run's session, and only when its refusal was its file's (F1).
      // Always written (the second safety review, L2): a caller id that is not a run id is kept as none, and its refusal as
      // final, so such a review is never read again (reattestOf), not by the rule for reviews saved before runs were kept.
      const fits = typeof caller.who === 'string' && HANDIN_RUN_RE.test(caller.who)
      const handIn = { run: fits ? caller.who : '', recheck: fits && by.recheck }
      const p = await d.runner.post(c.column, { type: 'review.recorded', step_id: args.step_id as string, hand_in: { agent: caller.agent as string, ask: asked as string }, round: reviewed, base, list: await deps.trusted() }, { who: `helper:${caller.agent}`, handIn })
      if (!p.ok) return no('ledger', p.words)
      if (p.ignored !== null) return ignoredNo(p.ignored)
      const v = o.ledger.round(reviewed.round)?.verdict
      return { ok: true, already: false, total, words: `Round ${c.n}’s review is recorded (${total} of 100). Your turn is done${v ? `: ${line(v.why, '')}` : ''}` }
    }).catch((error) => no('error', line((error as Error)?.message, 'It did not work')))
  }

  // ---- A hand-in answers in time (25 Nov 2026, columns 90 and 108), and is kept on disk (columns 87, 96, 115, 116) ----
  // round_built and round_reviewed each timed out at the custom tab's 30 seconds while the hand-in waited for the
  // project's earlier hand-ins and its own dry-run pack waited in the engine's queue and the computer queue: the author was
  // told "took longer than 30 seconds", called again, and each call started yet another check behind the first (column
  // 90: five calls, none of which it ever heard the end of; column 108's landed in the background after three).
  // Now a hand-in is answered after at most `within`: its real answer when it is done by then (as before), otherwise
  // "recorded, being checked", and it goes on in the background with every check it had. When it passes, its proof is
  // written and the column moves on (the hand-in itself writes it, as before); a refusal the engine's "busy" or a passing
  // error caused is tried again a little later; any other refusal blocks the column with its one reason. While it runs,
  // the same call again (the same step, the same arguments, from the same helper) is answered "already recorded" and
  // starts nothing; another call for that step is refused "busy", which is no failure of the step. The helper's turn
  // ending meanwhile waits for the hand-in's end before it can count as a turn without a proof, and the column counts as
  // running (no idle resume).
  // On disk (handinStore.ts): Evani.App's restart at 19:11Z dropped three hand-ins it had answered "recorded" (columns 96,
  // 115, 116: nothing reached the ledger). So each hand-in is written down before its checks start: no "recorded" answer is
  // ever given for one that is not on disk, and a write that fails is answered "nothing was recorded". One still being
  // checked when Evani.App closed is checked again when the flow is next made (resumeHandins), its column counting as
  // running meanwhile, so recovery does not ask its helper for the step again; a retry of it answers "already recorded".
  // A hand-in that ended keeps its last answer for a day: a retry that finds the column moved on hears how it ended.
  // And the answer comes in time even when the call reached the flow late (column 87 at 18:33Z: the main process was
  // stalled and the tab's hidden copy slow to start): `caller.since`, when the agent's call began, shortens the wait so
  // the answer is back before the tab's 30 seconds run out.
  interface InFlight {
    column: string
    step: string
    key: string
    caller: string
    who: string
    project: string
    kind: 'build' | 'review'
    late: boolean
    // Handed in before Evani.App last closed, and checked again now (its call was answered then, or never).
    resumed: boolean
    started: boolean
    tries: number
    timer: unknown
    // What waits for its end: a turn end of its column's helper.
    after: (() => Promise<unknown>)[]
    // The seat's open ask when its call came in (the hand-in binding), or null.
    ask: string | null
    // The call's arguments without its step id: the same hand-in on another try of its step has the same `sig`.
    sig: string
    // Its outcome was taken on the column: its proof, or its refusal with the reason. The turn end that waited for it is
    // then never a try without a proof (runner.ts turnEnded `answered`).
    taken: boolean
  }
  // The seat's open ask for this caller and step now, or null (the ledger not open, no column, or no open ask).
  async function askAtReceipt(column: string, agent: string, step: string): Promise<string | null> {
    try {
      const o = await open()
      const c = o.ledger.column(column)
      const a = c === null ? 'no column' : openAskOf(c, agent, step)
      return typeof a === 'string' ? null : a.id
    } catch {
      return null
    }
  }
  const inFlight = new Map<string, InFlight>()
  const sigOf = (args: unknown): string => (isObj(args) ? canon(Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'step_id'))) : '')
  const clock: RepairTimer = deps.timer ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }
  const within = deps.answerWithinMs ?? HANDIN_ANSWER_MS
  const againMs = deps.againMs ?? HANDIN_AGAIN_MS
  let store: HandinStore | null = null
  const handins = (): HandinStore => (store ??= openHandinStore(deps.dir, now))
  function handinBusy(column: string): boolean {
    for (const h of inFlight.values()) if (h.column === column) return true
    return false
  }
  // The work of a hand-in, from its call's own values.
  const workOf = (kind: 'build' | 'review', project: string, caller: FlowCaller, args: unknown, asked: string | null) => (): Promise<FlowAnswer> => (kind === 'build' ? roundBuiltNow(project, caller, args, asked) : roundReviewedNow(project, caller, args, asked))
  const answerOf = (a: FlowAnswer): HandinAnswer => (a.ok ? { ok: true, words: typeof a.words === 'string' ? a.words : 'Recorded' } : { ok: false, code: a.code, words: a.words })
  function inTime(kind: 'build' | 'review', project: string, caller: FlowCaller, args: unknown, work0: (asked: string | null) => Promise<FlowAnswer>): Promise<FlowAnswer> {
    // Not a hand-in this flow fixed an ask for (refused quickly, or answered by the call already under way): no ask.
    const work = (): Promise<FlowAnswer> => work0(null)
    const step = isObj(args) && typeof args.step_id === 'string' ? args.step_id : null
    const id = step === null ? null : readStepId(step)
    const agent = caller !== null && typeof caller?.agent === 'string' ? caller.agent : ''
    // Not a hand-in of this project's step from a named helper: its refusal is quick, and it is answered as before.
    if (step === null || id === null || id.step !== kind || projectOf(id.column) !== project || agent === '' || closed || !isObj(args)) return work()
    const key = canon(args)
    const n = numberOf(id.column)
    const was = inFlight.get(step)
    if (was !== undefined) {
      if (was.caller !== agent) return work()
      if (was.key === key)
        return Promise.resolve({
          ok: true,
          already: true,
          pending: true,
          words:
            kind === 'build'
              ? `Already recorded: column ${n}’s hand-in of this commit is in and its checks (the dry-run pack) are still running. There is nothing more to hand in: end your turn (that is never a failed try). ${HANDIN_RESULT_WORDS}`
              : `Already recorded: column ${n}’s review is in and is still being written down. There is nothing more to hand in: end your turn`
        })
      return Promise.resolve(no('busy', `An earlier ${kind === 'build' ? 'hand-in' : 'review'} of this step is still being checked, so this one was not taken (it is no failure of the step): wait for that one; call again only if it is refused`))
    }
    let store0: HandinStore
    try {
      store0 = handins()
    } catch (error) {
      return Promise.resolve(no('ledger', `The ${kind === 'build' ? 'hand-in' : 'review'} could not be written down (${line((error as Error)?.message, 'no reason was given', 160)}), so nothing was recorded: call again in a moment`))
    }
    // How an earlier hand-in of this very call ended (kept for a day), for a retry that is refused now only because of it.
    const before = store0.get(step)
    const ended = before !== null && before.over !== null && before.caller.agent === agent && before.key === key ? before.over : null
    const h: InFlight = { column: id.column, step, key, caller: agent, who: typeof caller?.who === 'string' ? caller.who : '', project, kind, late: false, resumed: false, started: true, tries: 0, timer: null, after: [], ask: null, sig: sigOf(args), taken: false }
    inFlight.set(step, h)
    const entry: HandinEntry = { v: 1, step, project, kind, caller: { agent, who: h.who }, args: structuredClone(args), key, at: iso(), tries: 0, over: null }
    // The hand-in binding: the ask this call answers is the seat's open ask now, as the call comes in (Evani.App's own record;
    // none: the call is refused by its checks). It is kept with the hand-in on disk, so a hand-in checked again after a
    // restart answers the same ask, and is taken only while that ask is still the seat's open one.
    // Its clock starts now; "recorded" is said only once it is on disk, and its checks start only then.
    const written = askAtReceipt(id.column, agent, step).then((asked) => {
      h.ask = asked
      return store0.put(asked === null ? entry : { ...entry, ask: asked })
    })
    return new Promise<FlowAnswer>((resolve) => {
      let answered = false
      const answer = (a: FlowAnswer): void => {
        if (answered) return
        answered = true
        resolve(a)
      }
      // Answered before the tab's own limit runs out, counted from when the agent's call began (when known).
      const since = typeof caller?.since === 'number' && Number.isFinite(caller.since) ? caller.since : null
      const wait = since === null ? within : Math.max(HANDIN_ANSWER_MIN_MS, Math.min(within, since + HANDIN_ANSWER_BY_MS - Date.now()))
      const recorded: FlowAnswer = {
        ok: true,
        already: false,
        pending: true,
        words:
          kind === 'build'
            ? `Recorded: column ${n}’s hand-in is in, and its checks (the dry-run pack) are running in the background because the computer is busy. End your turn now: ending it while they run is never a failed try. ${HANDIN_RESULT_WORDS}. Calling again with the same step id and commit only answers that it is still running`
            : `Recorded: column ${n}’s review is in and is being written down in the background because the computer is busy. End your turn now: Evani.App moves the column on by itself`
      }
      h.timer = clock.set(() => {
        h.timer = null
        if (inFlight.get(step) !== h) return
        h.late = true
        void written.then(
          () => answer(recorded),
          () => undefined
        )
      }, wait)
      written.then(
        () => void track(handinRun(h, () => work0(h.ask), (a) => answer(endedWords(a, ended, kind)))),
        (error) => {
          if (h.timer !== null) clock.clear(h.timer)
          h.timer = null
          handinOver(h)
          answer(no('ledger', `The ${kind === 'build' ? 'hand-in' : 'review'} could not be written down (${line((error as Error)?.message, 'no reason was given', 160)}), so nothing was recorded: call again in a moment`))
        }
      )
    })
  }
  // A retry refused only because its column moved on, when the same call was checked before and refused: that refusal.
  function endedWords(a: FlowAnswer, ended: HandinEntry['over'], kind: 'build' | 'review'): FlowAnswer {
    // (An earlier refusal by the hand-in binding is said again as it was: its one plain line, nothing more.)
    if (a.ok || (a.code !== 'not-this-step' && a.code !== HANDIN_NOT_EXPECTED) || ended === null || ended.answer.ok || ended.answer.code === HANDIN_NOT_EXPECTED) return a
    return no(ended.answer.code ?? 'refused', `This ${kind === 'build' ? 'hand-in' : 'review'} was checked at ${ended.at.slice(11, 16)}Z, after its call had been answered “recorded”, and it was refused: ${ended.answer.words}`)
  }
  // One try of a check: its answer, or "busy" once it has run HANDIN_CHECK_MS (the try itself goes on, and writes its own
  // proof if it passes; the next try then finds it recorded).
  function tryWithin(h: InFlight, work: () => Promise<FlowAnswer>): Promise<FlowAnswer> {
    const limit = deps.handinCheckMs ?? HANDIN_CHECK_MS
    return new Promise<FlowAnswer>((resolve) => {
      let over = false
      const t = clock.set(() => {
        if (over) return
        over = true
        const mins = Math.max(1, Math.round(limit / 60_000))
        resolve(no('busy', `The check of column ${numberOf(h.column)}’s ${h.kind === 'build' ? 'hand-in' : 'review'} did not end within ${mins} minutes (the engine’s queue was long), so it is tried again by itself`))
      }, limit)
      work()
        .catch((error) => no('error', line((error as Error)?.message, 'It did not work')))
        .then((a) => {
          if (!over) {
            over = true
            clock.clear(t)
            resolve(a)
            return
          }
          // A try past its limit that passed after all wrote its own proof: the hand-in ends with it (its next try, if one
          // is waiting, is not needed; one already running finds the hand-in over and writes nothing).
          if (!a.ok || inFlight.get(h.step) !== h || closed) return
          h.taken = true
          if (h.timer !== null) clock.clear(h.timer)
          h.timer = null
          void track(
            handins()
              .over(h.step, answerOf(a))
              .catch(() => undefined)
              .then(() => handinOver(h))
          )
        })
    })
  }
  async function handinRun(h: InFlight, work: () => Promise<FlowAnswer>, answer: (a: FlowAnswer) => void): Promise<void> {
    try {
      await handinRunNow(h, work, answer)
    } catch (error) {
      // Never left hanging: an unexpected failure ends the hand-in with its reason (kept a day), and its turn's end goes on.
      const a = no('error', line((error as Error)?.message, 'The check failed'))
      answer(a)
      if (closed) return
      await handins().over(h.step, answerOf(a)).catch(() => undefined)
      handinOver(h)
    }
  }
  async function handinRunNow(h: InFlight, work: () => Promise<FlowAnswer>, answer: (a: FlowAnswer) => void): Promise<void> {
    let a = await tryWithin(h, work)
    // Ended meanwhile (an earlier try past its limit passed after all): nothing more is written for it.
    if (inFlight.get(h.step) !== h) return
    if (!h.late && !h.resumed) {
      // Done in time: the caller gets its real answer, exactly as before (kept a day, for a retry).
      if (h.timer !== null) clock.clear(h.timer)
      h.timer = null
      if (!a.ok) a = (await sameRefusedAgain(h, a).catch(() => null)) ?? a
      if (!a.ok) noteRefused(h.step, a)
      await handins().over(h.step, answerOf(a)).catch(() => undefined)
      handinOver(h)
      answer(a)
      return
    }
    if (!a.ok && HANDIN_AGAIN_CODES.has(a.code) && h.tries < HANDIN_TRIES && !closed) {
      h.tries += 1
      const kept = handins().get(h.step)
      if (kept !== null && kept.over === null) await handins().put({ ...kept, tries: h.tries }).catch(() => undefined)
      h.timer = clock.set(() => {
        h.timer = null
        if (inFlight.get(h.step) === h && !closed) void track(handinRun(h, work, answer))
      }, againMs)
      return
    }
    // Closing: left on disk as it is, and checked again when the flow is next made.
    if (closed) return
    // Passed: its proof is on the column (the hand-in's own work wrote it).
    if (a.ok) h.taken = true
    if (!a.ok) {
      const again = await sameRefusedAgain(h, a).catch(() => null)
      if (again !== null) a = again
      else await handinRefused(h, a).catch(() => undefined)
    }
    await handins().over(h.step, answerOf(a)).catch(() => undefined)
    handinOver(h)
  }
  // ---- The same hand-in refused the same way again (2 Dec 2026, Evani.Dev columns 172, 176, 184) ----
  // Each refused merge again ended its author's turn without the proof, so the build was asked for again as a new try, the
  // author did the very same merge again (a full build and shot), and it was refused the very same way: round after round.
  // So a build's hand-in refused by its checks is noted (in memory: the call's arguments' hash and the refusal's code). The same arguments refused with the same code on another try of the same
  // round's build block the column with that one reason: nobody is asked for the identical step again until the owner's
  // Retry or Go. A refusal that may pass by itself later (busy, an error, the ledger), one that is nobody's step, and one
  // the binding gave are never counted.
  // Kept in memory only (a refused hand-in writes nothing to the log): a restart forgets it, at worst one more try.
  // The owner's Retry on the column forgets what was noted of it: a fresh chance (3 Dec 2026, columns 214 to 223).
  const refusedSeen = new Map<string, { step: string; column: string }>()
  // The last refusal by its checks of each step's hand-in (8 Dec 2026, Evani.Dev column 150: round 5's hand-in was refused
  // blocks-mismatch twice, its author's turn then ended, and the step failed as "no-proof", so the repair helper (REPO-47)
  // looked for why the author never called the proof, a cause that did not exist). The turn's end without the proof is
  // then that refusal (runner.ts lastRefusal). In memory only: a restart forgets it, and the turn end is then no-proof as before.
  // A refusal that is nobody's step, or one that passes by itself (busy, an error, the ledger), is never the cause.
  const lastRefused = new Map<string, { code: string; words: string }>()
  function noteRefused(step: string, a: FlowNo): void {
    if (HANDIN_AGAIN_CODES.has(a.code) || HANDIN_NOBODYS.has(a.code) || !/^[a-z][a-z0-9-]{0,39}$/.test(a.code)) return
    lastRefused.delete(step)
    lastRefused.set(step, { code: a.code, words: a.words })
    if (lastRefused.size > 500) for (const k of [...lastRefused.keys()].slice(0, 250)) lastRefused.delete(k)
  }
  const REPEAT_FREE = new Set<string>([...HANDIN_AGAIN_CODES, ...HANDIN_NOBODYS, 'blocks-put-back', 'blocks-moved'].filter((x) => x !== 'not-this-step'))
  async function sameRefusedAgain(h: InFlight, a: FlowNo): Promise<FlowNo | null> {
    if (h.kind !== 'build' || closed || h.ask === null || REPEAT_FREE.has(a.code)) return null
    const id = readStepId(h.step)
    if (id === null || id.round === null) return null
    const o = await open()
    const d = o.desks.get(h.project)
    const c = o.ledger.column(h.column)
    if (!d || c === null || !onItsStep(c, h.step)) return null
    // A research refusal is the same when its reason is, whatever else the hand-in holds: the author's next try commits its
    // references.json (or anything else) and so changes the call's arguments (3 Dec 2026, Evani.Dev columns 214 to 218: a
    // Codex column went round build after build with the very same "no research" line). Every other refusal: the same arguments.
    const basis = a.code === 'no-research' ? `research\0${a.words}` : h.sig
    const sig = crypto.createHash('sha256').update(`${h.column}\0${id.round}\0${basis}\0${a.code}`).digest('hex')
    const before = refusedSeen.get(sig)?.step
    if (before === undefined) {
      refusedSeen.set(sig, { step: h.step, column: h.column })
      if (refusedSeen.size > 500) for (const k of [...refusedSeen.keys()].slice(0, 250)) refusedSeen.delete(k)
      return null
    }
    if (before === h.step) return null
    const words = line(`The same hand-in was refused the same way twice (${a.code}), so it is not asked for again: ${a.words}`, 'The same hand-in was refused twice', 380)
    const p = await d.runner.post(h.column, { type: 'step.failed', step_id: h.step, code: /^[a-z][a-z0-9-]{0,39}$/.test(a.code) ? a.code : 'failed', words, final: true, hand_in: { agent: h.caller, ask: h.ask } }, { who: `helper:${h.caller}` })
    if (!p.ok || p.ignored !== null) return null
    h.taken = true
    deps.changed(h.project)
    return no(a.code, line(`${a.words}. It was refused the same way twice: end your turn, and Evani.App sends you (or a fresh helper) a new brief with this reason to put right, as an automatic fix`, a.words, 380))
  }
  function handinOver(h: InFlight): void {
    if (inFlight.get(h.step) === h) inFlight.delete(h.step)
    const after = h.after.splice(0)
    if (after.length) void track((async () => {
      for (const f of after) await f().catch(() => undefined)
    })())
  }
  // A background hand-in refused: the column's step fails with that one reason (blocked; the engine still busy after all
  // its tries: a failed try, as a turn without a proof would be). Only while the column is still on that very step. A
  // refusal that is no column's business (the caller is not the step's helper, the column moved on) blocks nothing:
  // the orchestrator is told the one reason when the caller is not the column's helper (its call was answered
  // "recorded"), and a column whose step a resumed hand-in held is asked for it again.
  async function handinRefused(h: InFlight, a: FlowNo): Promise<void> {
    if (closed) return
    const o = await open()
    const d = o.desks.get(h.project)
    const c = o.ledger.column(h.column)
    const what = h.kind === 'build' ? 'hand-in' : 'review'
    if (HANDIN_NOBODYS.has(a.code)) {
      // The caller is not the seat's helper (by Evani.App's own record of the seat now; the binding's refusal says only "not
      // expected"): the orchestrator hears of it, as before.
      const notSeat = a.code === 'not-your-step' || (a.code === HANDIN_NOT_EXPECTED && c !== null && c.seats[h.kind === 'build' ? 'author' : 'reviewer'].agent !== h.caller)
      if (notSeat) {
        void deps
          .tell(h.project, { column: h.column, block: c?.block ?? '', code: 'handin-not-taken', words: line(`Column ${numberOf(h.column)}: a ${what} its call was answered “recorded” for was then refused, so nothing of it was recorded: ${a.words}`, `A ${what} was not taken`, 380) })
          .catch(() => false)
      }
      if (h.resumed && d && c !== null && currentStepId(c) === h.step) {
        inFlight.delete(h.step)
        await d.runner.recoverColumn(h.column)
      }
      return
    }
    // The column on that step, or on a later try of it in the same round (4 Dec 2026, Evani.Dev column 157: the author
    // handed in try 1's build while the column was already on try 2; its refusal was dropped here, and the turn end then
    // counted try 2 as a try without a proof). The hand-in binding below still decides whether it is taken.
    if (!d || c === null || !onItsStep(c, h.step)) return
    // A build whose block Evani.App has just put back into the main copy is built again: a failed try, never blocked.
    // A references.json the author can put right is a failed try too: the step is asked of it again, and its next call hears
    // the reason in its own answer (never "can never pass as it is" over one file of its own; columns 152, 154, 162).
    const final = a.code !== 'busy' && a.code !== 'blocks-put-back' && a.code !== 'blocks-moved' && a.code !== 'bad-references'
    // The blocks' own refusals name every block in plain words: no code name on the owner's card for them.
    const code = a.code === 'blocks-mismatch' || a.code === 'blocks-put-back' || a.code === 'blocks-moved' ? '' : ` (${a.code})`
    // The refusal's own words first: the author's next brief and the owner's card keep the start of a long line.
    const words = line(`${a.words} (refused${code} by the background check of the ${what} its call had been answered “recorded” for)`, `The ${what} was refused`, 380)
    // A hand-in like any other: only while the ask its call answered is still the seat's open one (handInProblem).
    const p = h.ask === null ? null : await d.runner.post(h.column, { type: 'step.failed', step_id: h.step, code: /^[a-z][a-z0-9-]{0,39}$/.test(a.code) ? a.code : 'failed', words, final, hand_in: { agent: h.caller, ask: h.ask } }, { who: `helper:${h.caller}` })
    if (p !== null && p.ok && p.ignored === null) {
      h.taken = true
      deps.changed(h.project)
      return
    }
    // Never lost without a word: the refusal could not be put on the column (the binding did not take it, or the log
    // refused the write), so the orchestrator hears its one reason.
    void deps
      .tell(h.project, { column: h.column, block: c.block, code: 'handin-not-taken', words: line(`Column ${numberOf(h.column)}: a ${what} its call was answered “recorded” for was then refused, and the refusal could not be put on the column (${line(p === null ? 'its ask was not known' : p.ok ? p.ignored : p.words, 'no reason was given', 120)}): ${a.words}`, `A ${what} was refused`, 380) })
      .catch(() => false)
  }
  // The column is on this step, or on a later try of the same step of the same round (an earlier try's hand-in checked late).
  function onItsStep(c: ColumnRecord, step: string): boolean {
    const now1 = currentStepId(c)
    if (now1 === step) return true
    const a = readStepId(step)
    const b = now1 === null ? null : readStepId(now1)
    return a !== null && b !== null && a.column === b.column && a.round !== null && a.round === b.round && a.step === b.step && a.attempt < b.attempt
  }
  // Hand-ins Evani.App was still checking when it last closed: under way from the moment the flow is made (the same
  // call again is "already recorded", the column counts as running), checked again once the ledger is open.
  function resumeHandinsFromDisk(): void {
    let kept: HandinEntry[]
    try {
      kept = handins().pending()
    } catch {
      return
    }
    for (const e of kept) {
      const id = readStepId(e.step)
      if (id === null || inFlight.has(e.step)) continue
      // A hand-in written down before this Evani.App started answers the ask kept with it; one from before the binding has
      // none, and is refused (the step is asked again).
      inFlight.set(e.step, { column: id.column, step: e.step, key: e.key, caller: e.caller.agent, who: e.caller.who, project: e.project, kind: e.kind, late: true, resumed: true, started: false, tries: e.tries, timer: null, after: [], ask: typeof e.ask === 'string' ? e.ask : null, sig: sigOf(e.args), taken: false })
    }
    if (inFlight.size > 0 && deps.flow() === 'new') void track(resumeHandins())
  }
  async function resumeHandins(): Promise<void> {
    let o: Open
    try {
      o = await open()
    } catch {
      return
    }
    for (const h of [...inFlight.values()]) {
      if (!h.resumed || h.started || closed) continue
      h.started = true
      const e = handins().get(h.step)
      if (e === null || e.over !== null) {
        handinOver(h)
        continue
      }
      // Its desk (opening it runs recovery, which leaves this column to its hand-in).
      const d = await deskOf(o, h.project)
      if ('ok' in d) {
        await handins().over(h.step, answerOf(d)).catch(() => undefined)
        handinOver(h)
        continue
      }
      void track(handinRun(h, workOf(h.kind, h.project, { agent: h.caller, who: h.who }, e.args, h.ask), () => undefined))
    }
  }
  resumeHandinsFromDisk()

  // ---- The helper host's end-of-turn events ----
  async function hostEvent(project: string, event: unknown): Promise<void> {
    if (deps.flow() !== 'new' || !isObj(event) || event.type !== 'result' || typeof event.agentId !== 'string' || opening === null) return
    let o: Open
    try {
      o = await opening
    } catch {
      return
    }
    const d = o.desks.get(project)
    if (!d) return
    const result = isObj(event.result) ? event.result : {}
    const data = isObj(event.data) ? event.data : {}
    // `output`: the end of the helper's own last words, read by the starter only for a limit or network error that cut the turn.
    const end: TurnEndIn = { how: typeof result.how === 'string' ? result.how : typeof event.state === 'string' ? event.state : 'done', cause: typeof event.cause === 'string' ? event.cause : 'turn', words: line(event.reason, ''), ...(typeof data.retryAfterMs === 'number' ? { retryAfterMs: data.retryAfterMs } : {}), ...(typeof result.text === 'string' ? { output: result.text.slice(-2000) } : {}) }
    // A root-cause repair helper's turn end (7 Dec 2026): its EVANI-REPAIR-RESULT line ends the repair. Fixed: the failed step
    // runs again by itself; otherwise the column needs the owner, with the cause it found and an error report.
    const fixed = d.root.ended(event.agentId, end)
    if (fixed !== null) {
      // No result line: the helper is asked once more for its finding, and its next turn end is read as this one was.
      if (fixed.ask && (await d.root.askAgain(fixed))) return
      const commit = 'commit' in fixed.answer && typeof fixed.answer.commit === 'string' ? { commit: fixed.answer.commit } : {}
      const silent = 'silent' in fixed.answer && fixed.answer.silent === true ? { counted: false as const } : {}
      await track(d.runner.post(fixed.column, { type: 'repair.ended', id: fixed.id, outcome: fixed.answer.outcome, cause: fixed.answer.cause, words: fixed.answer.did, ...commit, ...silent }, { who: `helper:${event.agentId}` }))
      return
    }
    const it = d.starter.turnEnded(event.agentId, end)
    if (it === null) return
    // A hand-in of its column still being checked in the background: the turn's end waits for it, so a turn whose
    // hand-in passes is never counted as one without a proof.
    for (const h of inFlight.values()) {
      if (h.column !== it.seat.column) continue
      h.after.push(() => d.runner.turnEnded(it, { answered: h.taken && h.caller === it.agent }))
      return
    }
    await track(d.runner.turnEnded(it))
  }

  async function heartbeat(project: string): Promise<FlowAnswer> {
    if (deps.flow() !== 'new') return no('flow-off', 'The new Evani.commons flow is not switched on')
    let o: Open
    try {
      o = await open()
    } catch (error) {
      return ledgerNo(error)
    }
    const d = await deskOf(o, project)
    if ('ok' in d) return d
    const r = await track(d.sync.heartbeat())
    await track(d.tree.step().catch(() => undefined))
    deps.changed(project)
    return { ok: true, held: r.held, words: r.words }
  }

  // Settled and closed only once the presses answered so far are on disk too (8 Dec 2026: presses.ts saves its kept answers
  // in the background, and nothing waited for that write: an Evani.App closed just after a press lost it, so the same press
  // after the restart acted on its own checks again; found on a slow disk by pressOnce's "a repeat after Evani.App
  // restarted").
  async function settle(): Promise<void> {
    await settleDesks()
    await presses.flush()
  }
  async function settleDesks(): Promise<void> {
    if (opening === null) return
    const o = await opening.catch(() => null)
    if (o === null) return
    for (let i = 0; i < 1000; i++) {
      for (const d of o.desks.values()) {
        if (!d) continue
        await d.serial
        await d.runner.settle()
        await d.repair.settled()
        await d.sync.settled()
      }
      if (pending.size === 0) return
      await Promise.allSettled([...pending])
    }
  }

  async function close(): Promise<void> {
    try {
      await closeDesks()
    } finally {
      await presses.flush()
    }
  }
  async function closeDesks(): Promise<void> {
    closed = true
    // Send all fly-around pages builds nothing more once Evani.commons closes (the page being built finishes).
    flyAll?.run.cancel()
    for (const h of inFlight.values()) {
      if (h.timer !== null) clock.clear(h.timer)
      h.timer = null
    }
    if (opening === null) return
    const o = await opening.catch(() => null)
    opening = null
    opened = null
    if (o === null) return
    for (const h of autoTimers.values()) clock.clear(h)
    autoTimers.clear()
    for (const d of o.desks.values()) {
      d?.repair.stop()
      d?.sync.stop()
    }
    for (const d of o.desks.values()) await d?.runner.settle().catch(() => undefined)
    await Promise.allSettled([...pending])
    await o.ledger.close()
  }

  // After a restart nothing may have opened the ledger yet (24 Nov 2026: 21 "its tab needs a look" alarms for finished
  // column helpers right after Restart & update, because the thread check read "not known" and fell back to its stall
  // clock). Asking opens it, so the next look knows. Once it is open, a new-flow helper no column seats any more (an
  // earlier round's helper: each round's seat names its own, and the flow only ever wakes a seated one) has nothing open.
  // Every seated helper's answer, worked out once per change of the ledger (its seq: every change of a column is an event)
  // instead of copying every column for each helper the thread check asks about (1 Dec 2026, seatsClosedOf).
  let seatsSeen: { ledger: Open['ledger']; seq: number; closed: Map<string, boolean> } | null = null
  function seatClosed(agentId: string): boolean | null {
    if (closed || typeof agentId !== 'string' || agentId === '') return null
    if (opened === null) {
      void open().catch(() => undefined)
      return null
    }
    const ledger = opened.ledger, seq = ledger.seq
    if (seatsSeen === null || seatsSeen.ledger !== ledger || seatsSeen.seq !== seq) seatsSeen = { ledger, seq, closed: seatsClosedOf(Object.values(ledger.columns())) }
    return seatsSeen.closed.get(agentId) ?? true
  }

  function seatHandingIn(agentId: string): boolean {
    if (closed || typeof agentId !== 'string' || agentId === '') return false
    for (const h of inFlight.values()) if (h.caller === agentId) return true
    return false
  }

  // The folders a Workshop helper may also write (the folder lock, activity.ts outsideProject), in Evani.App's own copy of
  // the blocks' code only (REPO-43, 28 Nov 2026): its OWN column's worktree and that column's rounds' work folders, while a
  // column of `project` seats it. Nothing for a desk in a project's own folder (that folder is the project's), nothing else
  // in the copy, never another project's column, never Evani.App's private data folder.
  function writableFor(project: string, agentId: string): string[] {
    const o = opened
    if (closed || o === null || typeof agentId !== 'string' || agentId === '' || typeof project !== 'string') return []
    const d = o.desks.get(project)
    if (!d || !d.managed) return []
    const out = new Set<string>()
    for (const c of Object.values(o.ledger.columns(project))) {
      if (!SEAT_ROLES.some((role) => c.seats[role].agent === agentId)) continue
      out.add(path.resolve(worktreeOf(d, c).worktree))
      if (typeof c.round === 'string' && c.round !== '') out.add(path.resolve(d.dir, ...workFolderOf(c.round).split('/')))
      for (const [id, r] of Object.entries(o.ledger.rounds(c.block))) if (r.column === c.column) out.add(path.resolve(d.dir, ...workFolderOf(id).split('/')))
    }
    return [...out]
  }

  return { state, attention, file, cmd, roundBuilt, roundReviewed, hostEvent, heartbeat, settle, close, seatClosed, seatHandingIn, writableFor }
}

// Why a column.add block is not a block id, in plain words (25 Nov 2026, the owner's screenshot on tab 1.5.148: the
// Workshop's Block list sent the catalogue's own id of Bark, oak, "material:bark.oak@photoreal", and the answer was the
// usage line "column.add names its block as …", which said nothing of why). `forms`: the checkout's catalogue, so a
// catalogue id is answered with the block id it stands for. null: a well-formed id.
export function blockIdProblem(block: unknown, forms?: BlockForms): string | null {
  if (typeof block !== 'string' || block === '') return 'column.add names its block as “<asset>@<style>” (a mechanic: “mechanic-<id>@code”)'
  if (BLOCK_RE.test(block)) return null
  const shown = block.length > 100 ? `${block.slice(0, 100)}…` : block
  const at = block.lastIndexOf('@')
  if (at < 0) return `“${shown}” has no style: a block is named “<asset>@<style>”, for example “rocks-pebbles@photoreal”. Nothing was added`
  const asset = block.slice(0, at)
  const style = block.slice(at + 1)
  if (asset.startsWith('material:')) {
    const long = forms?.byId.get(asset.slice('material:'.length))
    return `“${shown}” is the block list’s catalogue id (with “:” and “.”), not a block id${long !== undefined ? `: this block’s id is ${long}@${style}` : ': a block id is its canonical long key, “material-<category>-<subcategory>-<name>@<style>”'}. Nothing was added`
  }
  if (asset.length > 80 || style.length > 40) return `“${shown}” is too long for a block id (the asset up to 80 characters, the style up to 40). Nothing was added`
  return `“${shown}” is not a block id: a block id is lower-case letters, digits and “-”, as “<asset>@<style>”. Nothing was added`
}

// The models a draft card offers (tab 1.5.153; the owner's answer: only those switched on in Settings, and trusted ones
// for certified items): the project's helper types (the tab's accounts list: a name, its model as "family@major.minor"
// and its effort) whose model is a Claude model on the trusted list, each once with the efforts it runs at, newest first.
export function draftModelsOf(workers: unknown, list: TrustedList): DraftModel[] {
  const out = new Map<string, { family: string; major: number; minor: number; efforts: Set<string> }>()
  for (const w of Array.isArray(workers) ? workers : []) {
    if (!isObj(w) || typeof w.model_identity !== 'string') continue
    const who = /^([a-z]{2,20})@(\d{1,3})\.(\d{1,3})$/.exec(w.model_identity)
    if (!who) continue
    const [family, major, minor] = [who[1], Number(who[2]), Number(who[3])]
    const t = list.models.find((m) => m.provider === 'anthropic' && m.family === family)
    if (!t) continue
    const min = /^(\d{1,3})(?:\.(\d{1,3}))?$/.exec(t.min)
    if (t.min !== '' && (!min || major < Number(min[1]) || (major === Number(min[1]) && minor < Number(min[2] ?? 0)))) continue
    const key = `${family}@${major}.${minor}`
    const row = out.get(key) ?? { family, major, minor, efforts: new Set<string>() }
    if (typeof w.effort === 'string' && (EFFORTS as readonly string[]).includes(w.effort)) row.efforts.add(w.effort)
    out.set(key, row)
  }
  return [...out.entries()]
    .sort((a, b) => b[1].major - a[1].major || b[1].minor - a[1].minor || a[0].localeCompare(b[0]))
    .map(([model, r]) => ({ model, name: `${r.family.charAt(0).toUpperCase()}${r.family.slice(1)} ${r.major}.${r.minor}`, efforts: EFFORTS.filter((e) => r.efforts.has(e)) }))
}

// The helper type a Submit's trusted re-score runs on: the first of the project's helper types (the tab's accounts list:
// a name and its model as "family@major.minor") whose model is on the trusted list, in the list's own order. Claude
// models only (Anthropic): a re-score never moves work to another provider. null: none is switched on.
export function trustedWorkerOf(workers: unknown, list: TrustedList): string | null {
  const rows = Array.isArray(workers) ? workers.filter((w): w is Record<string, unknown> => isObj(w) && typeof w.name === 'string' && w.name !== '' && typeof w.model_identity === 'string') : []
  for (const m of list.models) {
    if (m.provider !== 'anthropic') continue
    for (const w of rows) {
      const who = /^([a-z]{2,20})@(\d{1,3})\.(\d{1,3})$/.exec(w.model_identity as string)
      if (!who || who[1] !== m.family) continue
      if (m.min === '') return w.name as string
      const min = /^(\d{1,3})(?:\.(\d{1,3}))?$/.exec(m.min)
      if (!min) continue
      const [major, minor, wantMajor, wantMinor] = [Number(who[2]), Number(who[3]), Number(min[1]), Number(min[2] ?? 0)]
      if (major > wantMajor || (major === wantMajor && minor >= wantMinor)) return w.name as string
    }
  }
  return null
}

// A tree run's helper type: the roster's worker whose model is this Claude family at `min` or newer, at this effort
// (the newest such model first). null: none.
export function treeWorkerOf(workers: unknown, want: { family: string; min: string; effort: string }): string | null {
  const min = /^(\d{1,3})(?:\.(\d{1,3}))?$/.exec(want.min)
  const [wantMajor, wantMinor] = min ? [Number(min[1]), Number(min[2] ?? 0)] : [0, 0]
  const rows = (Array.isArray(workers) ? workers : [])
    .filter((w): w is Record<string, unknown> => isObj(w) && typeof w.name === 'string' && w.name !== '' && typeof w.model_identity === 'string' && w.effort === want.effort)
    .map((w) => ({ name: w.name as string, who: /^([a-z]{2,20})@(\d{1,3})\.(\d{1,3})$/.exec(w.model_identity as string) }))
    .filter((r) => r.who !== null && r.who[1] === want.family)
    .map((r) => ({ name: r.name, major: Number(r.who![2]), minor: Number(r.who![3]) }))
    .filter((r) => r.major > wantMajor || (r.major === wantMajor && r.minor >= wantMinor))
    .sort((a, b) => b.major - a.major || b.minor - a.minor)
  return rows[0]?.name ?? null
}

// A root-cause repair helper's helper type (REPO-47): the project's own roster only, through the one `treeWorker` answer (the
// helper types switched on in Settings › Models, each as the model it really runs on): Opus 5.5 or newer at high effort, else
// Fable 5.1 or newer at high effort. A model that is switched off is not in the roster, so it is never asked for; none: null
// (rootRepair.ts says so plainly). Claude only: no account, route or OpenAI model is ever named for a repair.
export async function repairWorkerOf(treeWorker: FlowDeps['treeWorker'] | undefined, project: string): Promise<string | null> {
  if (!treeWorker) return null
  return (await treeWorker(project, { family: 'opus', min: '5.5', effort: 'high' })) ?? (await treeWorker(project, { family: 'fable', min: '5.1', effort: 'high' }))
}

// The step the column stands on, for a caller that only has the record (the tab's status line, tests).
export const currentStepId = (c: ColumnRecord): string | null => {
  const e = effectOf(c)
  return e !== null && 'step_id' in e ? e.step_id : null
}
