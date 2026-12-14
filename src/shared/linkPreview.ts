// The built-in Evani.Link is a Preview in this release (the owner's decision, 2026-11-17: shipped off by default for
// new users and labelled Preview; docs/evani-link-built-in.md). Settings › Evani Plus › Evani.Link and screen share shows these
// words (src/renderer/src/components/LinkAgentSettings.tsx). Pure: no Electron, no React (tests/linkRelease.test.mjs).
//
// Only what works from Evani.App with the built-in agent (no tray) is promised: linking two of your own PCs on the
// same network (Settings' "Link my other PC"), one mouse and keyboard for both, and (Evani.Link 0.4.2 and later,
// carried since 0.5.2) files dragged across the shared screen edge, copied to the other PC by the agent itself, and (0.5.3) the other PC full screen on a key press, at home too, shown by Evani.App's own view window. No
// version numbers on the face. Who can see this screen over the internet is said plainly (security review S4: Evani.Link
// 0.5.x shows this screen to a PC driving it over the internet; linkPair.ts INTERNET_SCREEN_LINE says the same in the Yes boxes).

export const LINK_PREVIEW_LABEL = 'Preview'
export const LINK_PREVIEW_TITLE = 'Evani.Link is still being tested'

// The one plain sentence by the label.
export const LINK_PREVIEW_TEXT = 'Preview: it links two of your own PCs on the same network, with one mouse and keyboard for both, and files you drag across the edge of the screen are copied to the other PC. A key press (Alt+Shift+1 for the first other PC) shows that PC full screen, on the screen your pointer is on, and you work on it. It is still being tested, and both PCs need the same version of Evani.App.'

// The setup card's face (the owner, 18 Nov 2026: a short card): one short sentence; LINK_PREVIEW_TEXT moves into its
// More options fold.
export const LINK_PREVIEW_SHORT = 'Preview: still being tested. Both PCs need the same version of Evani.App.'

// What to know while it is a preview (behind "More"), in plain words.
export const LINK_PREVIEW_LIMITS: readonly string[] = [
  'It is made for PCs on the same network. A PC you let use this one also sees this PC’s screen while it controls it, even with screen sharing off: in its full-screen view at home, and whenever your PCs reach each other over the internet instead (some home networks do this).',
  'Alt+Shift and a PC’s number (1 for the first other PC, 2 for the next) shows that PC full screen, on the screen your pointer is on, at home too. Press the same keys again, or Ctrl+Alt+Esc, to come back. Both PCs need to share their mouse and keyboard and have ticked each other.',
  'To drag files across, both PCs share their mouse and keyboard and let each other use them. Dropping them on a program running as administrator copies nothing.',
  'The other PC’s mouse and keyboard can never click a Windows administrator prompt: use that PC’s own.',
  'While an administrator prompt or the lock screen shows on a PC, its own mouse and keyboard work there, and the other PC lets go.',
  'Paid-feature checks are not active in the preview.',
  'The way Evani.Link makes its screen video is still under licence review.'
]

// What it does on the network (built with Evani.Link's release-hints: no public relay or name service).
export const LINK_NETWORK_NOTE = 'While it is on, it looks for your other PC on your own network only. While it is off, nothing of it runs on this PC.'

// Two PCs on different Evani.Link versions can't work together (Evani.Link's own rule: any difference puts the link
// in "Update needed"). The line Settings shows for that other PC.
export function versionMismatchLine(name: string, theirs: string, ours: string): string {
  const versions = theirs && ours && theirs !== ours ? ` (it has ${theirs}, this PC has ${ours})` : theirs ? ` (it has ${theirs})` : ''
  return `${name} has a different version of Evani.Link${versions}, so they can’t link: update Evani.App on both PCs to the same version.`
}
