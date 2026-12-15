// Topic: merging and checks, with two of the owner’s four rulings of 31 Oct. See types.ts.
import { doc, entry, ref, type BibleEntry } from './types'
import { REPO_FEWEST_TESTS, REPO_FLAKY_RETRY } from './repo'
import { CHECKS_RULE, MERGE_GATE_WORDS } from './work'
// ---- from src/shared/mergeOnGreen.ts ----

export const BACKGROUND_CHECK_COUNTS =
  'A check you ran in the background (run_in_background, or a Monitor watching it) counts as soon as it has finished and passed, if it started after your last change or your last rebase that changed anything: Evani.App reads its real exit code and output, not your word. ' +
  'Wait for its finished notice, then merge; never run the same check again in the foreground just for the gate. A `--list` or `--no-types` run, one that failed, and one that started before your last change don\'t count.'


// ---- from src/shared/mergeOnGreen.ts ----

const FAILURE_FOLLOW_UP =
  'For authorized implementation work, one helper owns each cause, even when it blocks several branches. Diagnose and fix it, verify the affected checks, then pass the required gate and submit on green. ' +
  'Never retry blindly, duplicate suites, bypass or waive checks. Respect owner Stops, read-only work, scope, safety and permissions. ' +
  'If genuinely blocked, report the exact dependency and retain the responsible helper, next action and resume condition for follow-up. '

const HELPER_FOLLOW_UP = FAILURE_FOLLOW_UP +
  'Tell the orchestrator which branches share a blocker. If yours depends on another helper’s fix, resume once it lands on main, verify your branch and resubmit on green. '

export const MERGE_ON_GREEN_RULE =
  `Merging your own work (every git project): when you work on a branch or a worktree of your own, merge it into the project's main working branch (the branch checked out in the project folder) yourself as soon as your checks pass: ${MERGE_GATE_WORDS} (\`npm run test:quick\` where the project has it), and the automatic final review when your task has one. The full suite is not a merge check: it runs before a release. ` +
  'Nobody approves a merge: don\'t ask the orchestrator or the user first, and don\'t stop at "ready to merge". ' +
  'On green: rebase your branch onto the latest main working branch; if the rebase changed anything, run the type-check and the tests nearest the files the rebase brought in (`npm run test:quick -- --rebased` where the project has it; not every check again, never the full suite); then merge locally and name the merge commit in your report, so the thread shows it as merged. ' +
  `${BACKGROUND_CHECK_COUNTS} ` +
  'Once merged, stop your own Monitors and background waits (TaskStop) and send your final report straight away: don\'t wait on a Monitor or a background command. ' +
  'A clash: sort it out yourself in your own branch, run your checks again, then merge. A merge into the main branch that stops on a clash is undone at once (git merge --abort), so the main branch is never left half merged. ' +
  'Never merge on a failed, skipped or timed-out check: fix it and check again; if it really can\'t pass, or the clash can\'t be resolved, leave the main branch as it is and end with your report saying what stops it (the thread goes to Needs help). ' +
  'A merge is local only: never push, publish or deploy as part of it, and never restart Evani.App to put it live (that stays the owner\'s or the orchestrator\'s call). ' +
  HELPER_FOLLOW_UP +
  'Evani.App refuses a merge into the main branch while your checks aren\'t green. ' +
  'A project with a merge line: MERGE-04 replaces the rebase and the merge above; your green branch is handed in and Evani.App merges it.'

export const MERGE_ON_GREEN_ORCHESTRATOR_NOTE =
  'Helpers merge their own work into the project\'s main working branch as soon as their checks pass (rebase, check again if the rebase changed anything, merge locally), in every project: they don\'t ask you, you don\'t approve merges, and you never ask the user about one or tell a helper to wait for a merge OK. ' +
  FAILURE_FOLLOW_UP +
  'Assign the fix and track every dependent branch in your plan or Next steps (ORCH-06, ORCH-37). Once the shared fix lands on main, have each waiting helper verify its branch and resubmit on green. ' +
  'Confirm each merge commit on the main working branch. Queued or blocked work remains open. ' +
  'A merge never pushes, publishes, deploys or restarts Evani.App: Restart & update stays your call or the owner\'s. Name the helpers\' own commits when you point the owner to "Compare before & after". ' +
  'Where MERGE-04 applies, the helper hands in once and waits while Evani.App rebases, checks and merges. Never merge for it or ask it to merge a queued branch. A branch marked "Sent back" in Threads wakes its own helper with the reason. If you receive "a helper needs help", carry it on with thread_restart or a fresh worker on the same branch within the same authorization.'

// ---- the merge line (src/shared/mergeLine.ts, src/main/mergeLineCore.ts, scripts/merge-line.mjs) ----

export const MERGE_LINE_RULE =
  'The merge line (a project that has `scripts/merge-line.mjs`, as Evani.App\'s own repo has): when your checks pass (`npm run test:quick`, and the automatic final review when your task has one), commit your work and hand your branch in with one command, run once in your own worktree: `npm run merge:hand-in`. That command is the whole hand-in: Evani.App checks the branch as the command starts, with the checks of any merge (your checks passed after your last change, and the automatic final review where your task has one), takes it into the line, and the command says its place. If it refuses, the refusal says what to do: fix that and run the same command again. Skip the rebase onto the main branch and skip the merge, and do not also run `git merge`: both are the line\'s work now. ' +
  'Evani.App keeps one line for every helper\'s branch, first in first out by the time each gate passed. For the branch at its head it rebases your commits onto the newest main branch in a checkout of its own, runs again only the checks that newer work made stale, and merges the result; nothing is merged over a failed or timed-out check. ' +
  'Your work is done when the line has merged your branch, not when it is handed in: once Evani.App says your branch is in the line, stay until the line has merged it or sent it back. Run `npm run merge:wait` once in your worktree, in the background, and wait for its finished notice (no polling): it ends by itself when the line merges your branch (then end with your final report and name the merge commit it gives), sends it back, or after about two hours (then run it again). A final report before the merge says "handed in, not merged yet", never merged or done. ' +
  'If the line sends your branch back (it clashes with newer work, or its check fails or runs out of time on the combined result), the reason comes to you (from `npm run merge:wait`, and as a notice in your thread, which also wakes a helper that has already ended): fix it in your branch, run `npm run test:quick` again and hand it in again. ' +
  HELPER_FOLLOW_UP +
  'Numbers every branch shares (the Evani.commons tab version, the section numbers of its guide, rule numbers in the Evani Bible): take the next free one as you see it and carry on. The line gives out the final number as your branch reaches its head and renames your own lines, so another merge taking your number is no reason to rebase or to run your gate again. ' +
  'Only if Evani.App says the line is out of order (or is not running for this project), MERGE-01 applies as before: rebase, check again if the rebase changed anything, and merge your branch yourself. Handing in never pushes, publishes or restarts anything.'

/** The hook's answer to a helper whose branch was taken into the line (`place`: "2nd"). */
export const mergeLineHandedIn = (branch: string, place: string): string =>
  `Evani.App (MERGE-04): ${branch} is in the merge line (${place}). It was not merged by this step: the line rebases it onto the newest main branch, checks only what changed and merges it in its turn, then tells this thread. Don't rebase, re-check or merge it yourself. Stay until it is merged: run \`npm run merge:wait\` in your worktree, in the background, and wait for its result before your final report (merged: name the merge commit; sent back: fix it and hand it in again). A report before then says "handed in, not merged yet".`

/** The hook's refusal of a hand-in that names no worktree of the project (the project folder itself, or a folder that is none). */
export const mergeLineWrongFolder = (dir: string): string =>
  `Evani.App (MERGE-04): nothing was handed in: ${dir} is not a worktree of your own branch (it may be the project folder itself, or a folder that is not one of this project's worktrees). Hand in from inside your own worktree, in one command: cd <your worktree folder> && npm run merge:hand-in`

/** The hook's refusal of a hand-in in the same step as a commit (or another git step that moves the branch): the hook reads
 *  the branch before the step runs, so it would hand in the commit before this one. */
export const mergeLineCommitFirst = (what: string): string =>
  `Evani.App (MERGE-04): nothing was handed in: this step runs \`${what}\` and hands in at once, but the hand-in is judged before the step runs, so it would take the commit before this one. Run the \`${what}\` step on its own first, then the hand-in as its own step: cd <your worktree folder> && npm run merge:hand-in`

/** The hook's answer to a hand-in the line could not take (out of order, another Evani.App running it, a fault of its own). */
export const mergeLineNotTaken = (branch: string, why: string): string =>
  `Evani.App (MERGE-04): the merge line did not take ${branch} (${why}), and nothing was merged by this step. This is not your branch's fault: merge it yourself as MERGE-01 says (rebase onto the newest main branch, check again if the rebase changed anything, then git merge it into the main branch).`

/** The hand-in command when the merge hook could not read the branch just now (git busy or slow on a loaded PC). */
export const mergeLineNotReached = (branch: string): string =>
  `Evani.App (MERGE-04): ${branch} was not handed in, because Evani.App could not read your branch or the main branch just now (git was busy or slow). Nothing was merged. Run the same command (\`npm run merge:hand-in\`, in your worktree) again in a minute. Only if it says this a third time, merge it yourself as MERGE-01 says.`

/** What a thread is told when the line sends its branch back. */
export const mergeLineSentBack = (branch: string, reason: string): string =>
  `[Evani.App merge line] (MERGE-04) ${branch} was sent back and not merged: ${reason}. The main branch is unchanged. Fix it in your own branch (rebase onto the newest main branch if it clashed), run \`npm run test:quick\` again, then hand it in again with the same command (\`npm run merge:hand-in\`, in your worktree). If it really can't pass, end with your report saying what stops it.`

/** What a thread is told when the line itself is out of order and its branch goes back unmerged. */
export const mergeLineOutOfOrder = (branch: string, why: string): string =>
  `[Evani.App merge line] The merge line is out of order (${why}), so ${branch} was not merged and is back with you. This is not your branch's fault. Merge it yourself as MERGE-01 says; the line takes branches again in about half an hour.`

/** What the orchestrator is told, once, when the line waits on unsaved changes in the project folder itself. */
export const mergeLineWaitsOnFolder = (branch: string, why: string, minutes: number): string =>
  minutes <= 0
    // No time limit: a git lock that does not go away (the line waits for it for as long as it takes).
    ? `[Evani.App merge line] The merge line is waiting to merge ${branch}: ${why}. Its helper can't fix that, and every branch behind it waits meanwhile. If no git command is really running in the project folder, a leftover lock file (.git/index.lock) is what holds it: remove it and the line carries on by itself.`
    : `[Evani.App merge line] The merge line is waiting to merge ${branch}: ${why}. Its helper can't fix that. Save those changes in the project folder (commit them) or put them aside, and the line carries on by itself; every branch behind it waits meanwhile. If they are still there in ${minutes} minutes, ${branch} goes back to its thread unmerged and the line moves on.`

/** The hook's refusal of a step that would move another project's main branch, where that project has a merge line
 *  (9 Dec 2026: a helper of another project merged straight into Evani.App's main branch). */
export const mergeLineOtherProject = (name: string, folder: string, what: string): string =>
  `Evani.App (MERGE-04): nothing was changed: \`${what}\` would move the main branch of ${name} (${folder}), which is another project than yours, and only that project's merge line moves its main branch. Work for ${name} goes in through its line, exactly as its own helpers' work does: commit it on a branch in a worktree of ${name}, run its check there (\`npm run test:quick\`), then hand it in from that worktree with \`npm run merge:hand-in\` as its own step, and wait with \`npm run merge:wait\`. Don't merge, cherry-pick, pull, rebase, push, reset or commit onto its main branch yourself.`

/** The hook's refusal of a step whose target it can't tell for certain (a folder the shell fills in, git not answering,
 *  two projects in one step): never waved through. */
export const mergeTargetUnsure = (why: string): string =>
  `Evani.App (merge guard): nothing was changed: Evani.App can't tell for certain which project's main branch this git step moves (${why}). Run it again with its folder named plainly and one project per step, for example: cd "C:/…/folder" && git …, or git -C "C:/…/folder" …. If git was only busy, the same step works in a minute.`

/** The hook's answer while an earlier hand-in of the same branch is being merged. */
export const mergeLineBusy = (branch: string): string =>
  `Evani.App (MERGE-04): an earlier hand-in of ${branch} is being merged right now, so this newer commit was not taken and nothing was merged by this step. Wait for its result on this thread (merged, or sent back with the reason), then hand in again.`

// ---- from src/main/doneGateCore.ts ----

export const DONE_GATE_REASON =
  'Run the check that exercises your change (tests, type-checker, build or the changed command). ' +
  "If none can run, or you can't get permission, say which and why in your report."

// ---- from src/main/mergeGateCore.ts ----

export type MergeRefusal = 'failing' | 'unchecked' | 'running' | 'refused' | 'review' | 'untyped' | 'sync-job'

export const WHY: Record<MergeRefusal, string> = {
  failing: 'your last check after your latest change failed',
  unchecked: 'no check has passed since your latest change (a skipped, cut-short or timed-out check counts as none, and a rebase or merge that changed your branch is a change: after one, `npm run test:quick -- --rebased` checks the files it brought in)',
  running: 'your last check is still running, or it ran in the background and its end (finished, with a pass) hasn\'t reached Evani.App yet',
  refused: 'your check couldn\'t run (it was refused)',
  review: 'the automatic final review hasn\'t passed',
  untyped: 'no type-check has passed since your latest change, and this project\'s merge check includes one (`npm run test:quick` runs it first; a build, a list-only run or `--no-types` doesn\'t count)',
  'sync-job': 'this work belongs to a job typed on the owner\'s other PC (project sync), and such a job is never merged into this PC\'s project: Evani.App sends its changes back to that PC, where the owner brings them in'
}

// What a helper of a synced job does instead of merging (SAFE-41).
export const SYNC_JOB_MERGE_NEXT = 'Commit your work on the job\'s own branch in its work folder and end with your report; merge nothing of it here.'

export const MERGE_GATE_NEXT =
  `Fix it and run your checks again (${MERGE_GATE_WORDS}: \`npm run test:quick\` where the project has it; not the full suite), then merge. ${BACKGROUND_CHECK_COUNTS} ` +
  'If they really can\'t pass, don\'t merge: leave the main branch as it is and end with your report saying which check fails and why (the thread goes to Needs help).'

/** The project's own check, as the refusal names it, and where Evani.App found it ("its AGENTS.md"). */
export interface MergeCheckName { command: string; source: string }

// A project whose check isn't `npm run test:quick` (a Rust repo's `cargo xtask check --quick`): the refusal names that
// check, never test:quick (Evani.Dev, 2026-11-23: a Rust repo was told to run `npm run test:quick`, which it hasn't got).
const ownCheck = (check?: MergeCheckName | null): MergeCheckName | null => (check && !/\btest:quick\b/.test(check.command) ? check : null)

export const mergeGateNext = (check?: MergeCheckName | null): string => {
  const own = ownCheck(check)
  if (!own) return MERGE_GATE_NEXT
  return `Fix it and run your checks again (this project's check: \`${own.command}\`, from ${own.source}; not the full suite), then merge. ${BACKGROUND_CHECK_COUNTS} ` +
    'If they really can\'t pass, don\'t merge: leave the main branch as it is and end with your report saying which check fails and why (the thread goes to Needs help).'
}

const whyText = (why: MergeRefusal, check?: MergeCheckName | null): string => {
  const own = ownCheck(check)
  if (own && why === 'unchecked') return `no check has passed since your latest change (a skipped, cut-short or timed-out check counts as none, and a rebase or merge that changed your branch is a change: after one, run \`${own.command}\` again)`
  return WHY[why]
}

export const mergeRefusalText = (why: MergeRefusal, detail?: string | null, check?: MergeCheckName | null): string =>
  why === 'sync-job' ? `Evani.App (SAFE-41): not merged: ${WHY['sync-job']}. Nothing was changed. ${SYNC_JOB_MERGE_NEXT}` :
  `Evani.App (MERGE-01): not merged into the main branch: ${why === 'review' && detail ? `${WHY.review} (${detail})` : whyText(why, check)}. The main branch is unchanged. ${mergeGateNext(check)}`

// ---- from src/main/doneGateCore.ts ----

export function blockReason(failing: boolean): string {
  return failing
    ? `Evani.App (TEST-02): your last check after your latest change failed. Fix it and run the check again, or if it can't pass, say which check fails and why in your report. ${DONE_GATE_REASON}`
    : `Evani.App (TEST-02): you changed files, but no check has passed since your last change. ${DONE_GATE_REASON}`
}

export const MERGING_ENTRIES: readonly BibleEntry[] = /* @__PURE__ */ (() => [
  entry({
    id: 'MERGE-01', core: "Fix failures on your branch, coordinate shared causes, verify affected checks, pass test:quick, then merge locally (MERGE-04 where available). Confirm on main. Never push.", topic: 'merging', title: 'Merge on green',
    summary: 'A helper on its own branch or worktree merges into the main working branch as soon as its checks pass: rebase, re-check if anything changed, merge locally, name the merge commit. A passing background run of the check (after the last change, same check, not --list or --no-types) counts, judged from its real exit code and output. No approval, no push. This replaces “commit only when asked”.',
    audiences: ['helper', 'codex-helper'],
    source: ref('src/shared/bible/merging.ts#MERGE_ON_GREEN_RULE'), text: MERGE_ON_GREEN_RULE, rulebookId: 'merge-on-green',
    origin: 'owner, 31 Oct (replaces “commit only when asked”). Failure follow-up, 12 Dec 2026 (MERGE-02).',
    enforcedBy: [ref('src/shared/bible/merging.ts#mergeRefusalText'), ref('src/shared/bible/merging.ts#BACKGROUND_CHECK_COUNTS'), ref('src/main/backgroundEndsCore.ts')]
  }),
  entry({
    id: 'MERGE-03', core: "A background run of the check counts for the merge once it finished and passed after your last change; never re-run it for the gate.", topic: 'merging', title: 'A background check counts for the merge',
    summary: 'A check run in the background counts for the merge gate once it has finished and passed after the last change; never re-run it in the foreground just for the gate.',
    audiences: ['helper', 'codex-helper'],
    source: ref('src/shared/bible/merging.ts#BACKGROUND_CHECK_COUNTS'), text: BACKGROUND_CHECK_COUNTS, partOf: 'MERGE-01',
    origin: 'owner, 31 Oct (helpers re-ran test:quick up to three times)', enforcedBy: [ref('src/main/backgroundEndsCore.ts')]
  }),
  entry({
    id: 'MERGE-02', core: "Assign one helper per cause. Track dependent branches through passing checks and confirmed merge on main. Never hold for approval.", topic: 'merging', title: 'Follow failures through to a confirmed merge',
    summary: 'One helper fixes each shared cause. The orchestrator tracks affected branches through checks, resubmission and confirmed merge on main without waiting for approval. Queued or blocked work remains open.',
    audiences: ['orchestrator'],
    source: ref('src/shared/bible/merging.ts#MERGE_ON_GREEN_ORCHESTRATOR_NOTE'), text: MERGE_ON_GREEN_ORCHESTRATOR_NOTE,
    origin: 'owner, 31 Oct. Merge line added 27 Nov 2026 (MERGE-04). Owner in chat, 12 Dec 2026, “but if things fail you should fix them and test and then merge” and “so remember to do so”. He endorsed one owner per shared cause through confirmed merge.'
  }),
  entry({
    id: 'MERGE-04', core: "Where the project has a merge line, hand your green branch in with npm run merge:hand-in; Evani.App rebases, re-checks and merges it.", topic: 'merging', title: 'Hand a green branch in to the merge line',
    summary: 'Where a project has a merge line, a helper whose checks passed hands its branch in instead of rebasing and merging it itself. Evani.App merges the branches one at a time, first in first out by the time each gate passed, checks again only what is provably stale, gives out the shared numbers at merge time, and sends a failing branch back to its own thread with the reason.',
    audiences: ['helper', 'codex-helper'],
    source: ref('src/shared/bible/merging.ts#MERGE_LINE_RULE'), text: MERGE_LINE_RULE, rulebookId: 'merge-line',
    origin: 'owner, 26 Nov 2026 (his task “Faster merges with a merge line”, briefed through the orchestrator; his card answer that day on where the line’s list is kept: “No, keep it in Evani.App’s work folder”); stay until merged, and a sent-back branch wakes its helper: 27 Nov 2026 (the same task, briefed through the orchestrator after three sent-back branches were stranded)',
    enforcedBy: [ref('src/main/mergeLineCore.ts'), ref('src/main/addinHooks.ts'), ref('scripts/merge-line.mjs'), ref('src/shared/bible/merging.ts#mergeLineHandedIn'), ref('src/shared/bible/merging.ts#mergeLineSentBack'), ref('tests/mergeLine.test.mjs')]
  }),
  entry({
    id: 'TEST-01', core: "Before merging run npm run test:quick (type-check, nearest tests, smoke set); the full suite runs only at release, and checks queue themselves.", topic: 'merging', title: 'Minimal tests while working',
    summary: 'Reuse current passes and check only remaining risks. The merge gate includes the type-check, nearest tests and smoke checks. Run the full suite once before a release or on explicit request.',
    audiences: ['helper', 'codex-helper'],
    source: ref('src/shared/bible/work.ts#CHECKS_RULE'), text: CHECKS_RULE, partOf: 'WORK-02',
    origin: 'owner, 31 Oct and 13 Dec 2026 (minimal testing per job)',
    enforcedBy: [ref('scripts/test-quick.mjs'), ref('scripts/affectedTests.mjs#SMOKE_TESTS'), ref('src/shared/bible/work.ts#MERGE_GATE_WORDS'), doc('AGENTS.md', 'Use the fewest tests that prove a change safe')]
  }),
  entry({
    id: 'TEST-02', core: "Before reporting a code change as done, run a check that exercises it; if none can run, say which and why.", topic: 'merging', title: 'A check that exercises the change before “done”',
    summary: 'Before reporting a code change as done, run a real check that exercises it; if none can run, say which and why.',
    audiences: ['helper', 'codex-helper'],
    source: ref('src/shared/bible/merging.ts#DONE_GATE_REASON'), text: DONE_GATE_REASON, origin: 'owner (done gate)',
    enforcedBy: [ref('src/shared/bible/merging.ts#blockReason')]
  }),
  entry({
    id: 'TEST-03', topic: 'merging', title: 'Use the fewest tests that prove a change safe',
    summary: 'test:quick is the type-check, the nearest tests and the core smoke set with a time budget; tests never start a real AI model unless EVANI_LIVE_MODEL_TESTS=1.',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/repo.ts#REPO_FEWEST_TESTS'), text: REPO_FEWEST_TESTS, origin: 'owner, 31 Oct (CLAUDE.md)', enforcedBy: [ref('tests/liveModel.mjs')]
  }),
  entry({
    id: 'TEST-04', core: "A failing test file is re-run once, alone, at low priority; passing then it is reported unreliable under load and the run is green.", topic: 'merging', title: 'A test that fails only under load is re-run once, alone',
    summary: 'A failing test file is re-run once, alone, at low priority; passing then it is “unreliable under load” (named, recorded in .evani/tmp/flaky-tests.json) and the run is green; failing again it stays a failure.',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/repo.ts#REPO_FLAKY_RETRY'), text: REPO_FLAKY_RETRY, origin: 'owner, 9 Nov (card: “Stop busy-PC false alarms”)',
    enforcedBy: [ref('scripts/flakyRetry.mjs'), ref('scripts/test.mjs'), ref('src/shared/flakyTests.ts'), ref('tests/flakyRetry.test.mjs')]
  })
])()
