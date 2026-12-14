// The two separate switches in Settings › Computer & browser, kept apart on purpose:
//   - "Chrome browser" (saved as settings.computerUse, per-project override project.chrome):
//     Claude drives a web browser through Claude in Chrome.
//   - "Desktop apps" (Cua Driver, desktopControl): Claude uses Windows apps in the background.
// Turning Chrome off must not switch desktop control off, and the other way round.
// No Electron here, so tests can load it.

// Where each switch lives, for messages that tell the user where to go.
// (The group and card names in shared/settingsSections.ts.)
export const CHROME_SETTINGS_PATH = 'Settings › Computer & browser › Browser'
export const DESKTOP_SETTINGS_PATH = 'Settings › Computer & browser › Windows apps'

// What a new chat gets, from the two switches.
export interface ComputerPlan {
  chromeArg: 'chrome' | 'no-chrome' // the flag Claude Code starts with
  chromeNote: boolean // the Chrome part of the prompt
  desktopServer: boolean // the `desktop` tools
  desktopNote: boolean // the desktop part of the prompt
}

// `chrome`: Chrome is on for the project. `desktopReady`: Cua Driver is set up and
// "Desktop apps" is on. Desktop control never depends on Chrome.
export function computerPlan(chrome: boolean, desktopReady: boolean): ComputerPlan {
  return { chromeArg: chrome ? 'chrome' : 'no-chrome', chromeNote: chrome, desktopServer: desktopReady, desktopNote: desktopReady }
}

// Told to Claude (and shown to the user) when a desktop tool is called while it's off or not set up.
export const DESKTOP_OFF_MESSAGE = `Desktop control is off. The user can set it up in ${DESKTOP_SETTINGS_PATH}.`
export const DESKTOP_NOT_INSTALLED_MESSAGE = `Cua Driver is not installed. Set it up in ${DESKTOP_SETTINGS_PATH}.`
