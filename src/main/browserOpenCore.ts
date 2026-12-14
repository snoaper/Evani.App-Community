// How a sign-in command (`claude auth login`, `codex login`) is started so the
// browser it opens shows up on screen.
//
// These programs open the sign-in page themselves. Claude Code does it with
// `rundll32 url,OpenURL <link>` (or the program named in BROWSER). rundll32
// hands the window state of its own start-up to the browser, and a child
// started with Node's `windowsHide: true` has "hide" as that state. So a Chrome
// that is not running yet starts with a hidden window, and later links join
// that hidden window. Hence: a sign-in command is never started with
// `windowsHide`. A program without a console window (a native .exe) runs
// detached instead (no console at all, no "hide" state); only an npm .cmd
// shim, which needs cmd.exe and so a console, keeps the hiding.
//
// Everything else the app opens (links, files) goes through the shell's own
// opener (shell.openExternal: rust-shell native.rs open_external), which is
// started by the visible app itself and has no hidden state to pass on.

export interface LoginSpawnFlags {
  windowsHide: boolean
  detached: boolean
}

// A real program: not a .cmd/.bat script, and not cmd.exe itself (claudeCommand
// puts `cmd.exe /d /c` in front of an npm shim).
export function isNativeWindowsProgram(file: string): boolean {
  const f = file.trim()
  return /\.(exe|com)$/i.test(f) && !/(^|[\\/])cmd\.exe$/i.test(f)
}

// The spawn options for a command that may open the user's browser.
export function loginSpawnFlags(platform: NodeJS.Platform, file: string): LoginSpawnFlags {
  if (platform !== 'win32') return { windowsHide: false, detached: false }
  // No console window and no hidden show state.
  if (isNativeWindowsProgram(file)) return { windowsHide: false, detached: true }
  // cmd.exe needs a console: hide it (the only case left).
  return { windowsHide: true, detached: false }
}

// What the sign-in output may hold: the sign-in page address, if the program printed one.
export function signInUrl(output: string): string | null {
  return output.match(/https:\/\/\S+(?=\s)/)?.[0] ?? null
}
