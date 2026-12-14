// "Hide empty project console windows" (Settings › Computer use): on unless you turned it off
// (src/main/strayConsole.ts, SAFE-16). It hides, never closes: the program keeps running.
export const strayConsolesOn = (s: { hideStrayConsoles?: boolean } | null | undefined): boolean => s?.hideStrayConsoles !== false
