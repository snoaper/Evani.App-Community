// Helpers merge on green (owner's rule, 2026-10-31: "no waiting on me, helpers merge as soon as their checks pass
// instead of asking the orchestrator"). In every git project, a helper working on a branch or worktree of its own
// merges it into the main working branch (MERGE-01) as soon as its checks pass: no orchestrator approval, no card for the owner. Its checks are the ones helpers already run (the
// type-check and tests for its change, and the automatic final review where its task has one); nothing is added or
// taken away. Evani.App refuses a merge into the main branch while they aren't green (src/main/mergeGateCore.ts),
// and the ready card says the work is merged once a commit its report names is in that branch (doneCheck.ts).
// Local only: a merge never pushes, publishes, deploys or restarts Evani.App.
// The checks (owner's rule 2026-10-31, "the minimal amount of tests to prove the system's robust"): MERGE_GATE_WORDS,
// never the full suite, which runs once before a release (release/gate.mjs).

import { MERGE_GATE_WORDS } from './workHabits'

/** A check run in the background counts for the merge like a foreground one (2026-10-31: helpers re-ran `test:quick` up to three times). */
import { BACKGROUND_CHECK_COUNTS } from './bible/merging' // words: the Evani Bible
export { BACKGROUND_CHECK_COUNTS }

/** What every helper is told (worker prompts on every engine; rulebook id 'merge-on-green'). */
import { MERGE_ON_GREEN_RULE, MERGE_ON_GREEN_ORCHESTRATOR_NOTE } from './bible/merging' // words: the Evani Bible
export { MERGE_ON_GREEN_RULE, MERGE_ON_GREEN_ORCHESTRATOR_NOTE }

/** What every orchestrator is told. */

/** Test files a green check named "unreliable under load" (passed when re-run alone: scripts/flakyRetry.mjs, TEST-04): allowed, and listed. */
export { flakyFilesOf, flakyNote } from './flakyTests'

/** The ready card's line once a helper's work is in the main branch (short is the commit's first 7 characters). */
export const mergedLine = (short: string, branch?: string | null): string =>
  `Merged into ${branch ? `the ${branch} branch` : 'the main branch'} (${short}) after its checks passed.`
