// The standing rule for every card the user sees (ask cards, ready-to-check cards,
// Prior art cards, prompt engineer cards, EVANI AI's questions): compact, and written
// for non-programmers. The ONE place the rule is written is the Evani Bible (ASK-03); each prompt that
// produces card text includes it (the orchestrator, the workers' reports, the
// ask_user tool, the researcher, the prompt engineer, EVANI AI and the small models
// that rewrite cards), so a change here reaches all of them.
// tests/plainCardRule.test.mjs checks that each of those prompts contains it.
// The checker for new decision cards is src/shared/cardContract.ts.
// Its one import is the Evani Bible's card topic (pure): tests load it directly.

// The words live in the Evani Bible (src/shared/bible/cards.ts, ASK-03 and ASK-04); these names stay for the
// code that renders them.
export { CARD_RULE as PLAIN_CARD_RULE, DECISION_BLOCK as DECISION_BLOCK_RULE, DECISION_BLOCK_LINES, RECOMMEND_SAFEST } from './bible/cards'
