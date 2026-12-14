// How long a worker's final report to the orchestrator may be. Every report is
// added to the orchestrator's conversation and re-sent with every turn after
// it, so long ones cost again and again; the full detail stays in the
// worker's own thread (its transcript), which the orchestrator can read when
// it needs more.
//
// What reads reports keeps working with short ones: "Waiting on you" spots a
// question in the report (attentionCore.ts), the ready-to-check card shows it,
// and "What to check" (cardFiles.ts) picks up the file paths it names, so the
// rule asks for the questions and the full file list to stay in. A decision for the user is
// spelled out in the report's decision block (plainCard.ts DECISION_BLOCK_RULE), read by
// attentionCore.decisionFromReport; one without it is sent back to restate (cardRestateCore.ts).
// Only imports the shared card rule: tests load it directly (tests/autoTidy.test.mjs).

import { DECISION_BLOCK_RULE, PLAIN_CARD_RULE } from './plainCard'

import { REPORT_WORDS, DETAILED_REPORT_WORDS } from './bible/names' // words: the Evani Bible
export { REPORT_WORDS, DETAILED_REPORT_WORDS }

// The user is not technical. Their "ready to check" card (src/shared/readyWords.ts)
// takes these three lines from the top of the report, word for word when they're
// plain (a line with file names, paths, code or jargon is replaced, never shown).
import { FOR_THE_USER_RULE, WORKER_REPORT_RULE, orchestratorReportNote } from './bible/reports' // words: the Evani Bible
export { FOR_THE_USER_RULE, WORKER_REPORT_RULE, orchestratorReportNote }


// For the orchestrator: reports are short, and where the detail is; and how to tell the user.
