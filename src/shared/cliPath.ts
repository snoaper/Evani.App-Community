// The install-time "command tools" note (src/main/cliPathSetup.ts), as the window gets it.
export interface CliPathNoticeView {
  note: string | null
  show: boolean // the OK card may show now (not seen yet, and first-time setup isn't covering the app)
}
