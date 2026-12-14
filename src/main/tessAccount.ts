// Which account "Hey Evani" runs on (pickTessAccount: the signed-in one with
// the most room left), and which account a scheduled run uses (pickRunAccount).
// Both are part of the one account policy in src/shared/accountPolicy.ts, with
// failover and Automatic accounts; this file keeps the names EVANI AI and the
// scheduler have always used. Pure (no Electron), so tests/tessAccount.test.mjs
// can load it.

export {
  pickRunAccount,
  pickTessAccount,
  usable,
  whyNotUsable,
  type AccountReading as TessAccountCandidate,
  type RunAccountChoice,
  type RunAccountOptions
} from '../shared/accountPolicy'
