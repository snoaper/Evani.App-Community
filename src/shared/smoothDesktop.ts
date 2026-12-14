// "Keep my mouse and apps smooth while helpers work" (Settings › Computer use):
// on unless you turned it off (src/main/smoothDesktop.ts).
export const smoothDesktopOn = (s: { smoothDesktop?: boolean } | null | undefined): boolean => s?.smoothDesktop !== false
