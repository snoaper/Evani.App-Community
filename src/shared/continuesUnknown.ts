// The invalid-params answer of a start whose `continues` names a helper this tab didn't start in this project (gone, or an id
// that was never one of its own), in error.data.reason (src/main/tabAbilitiesCore.ts start). Not a busy answer: nothing was
// started, and asking again with the same `continues` can never work. The Evani.commons starter reads it to start a fresh
// helper in its place (src/main/commons/starter.ts, 8 Dec 2026, Evani.Dev column 147). Electron-free.
export const CONTINUES_UNKNOWN = 'continues-unknown'
