// The app's own exe: Electron's (process.execPath), or the Rust shell's when
// the main-process code runs as its Node sidecar (rust-shell/; there
// process.execPath is the sidecar's node.exe and EVANI_SHELL_EXE the shell).
export const appExe = (): string => process.env.EVANI_SHELL_EXE || process.execPath
