// The Launch Pad page this Evani.App ships (integrations/launch-pad/, template 1.5.0), file by file (ASK-26; the first
// review's M1; docs/launch-pad.md "Only Evani.App's own Start counts").
//
// The App update release's Start publishes all the way to live on the owner's click alone, so that click counts only on
// Evani.App's own Start: a Launch Pad page whose every served file is exactly one of these (customTabsCore.ts pinnedNow,
// checked file by file as the page is served, never from what the folder holds later). A tab whose code anyone changed,
// a worker's custom_tab_update included, keeps working for status and its other buttons, but its release Start is
// refused until the tab is this copy again. These pins change only with Evani.App itself (a reviewed, merged change that
// ships through Restart & update); tests/launchPadGrant.test.mjs fails when they don't match the template.
//
// Each value: the SHA-256 of the file's text with CRLF read as LF (customTabsCore.ts pinnedFileHash).
// Pure: no Electron, no Node.

export const LAUNCH_PAD_TEMPLATE_VERSION = '1.5.0'

export const LAUNCH_PAD_TEMPLATE_PINS: Readonly<Record<string, string>> = Object.freeze({
  'app.js': '68584a42fd0963d341d5cb2a450e0a301dc2d1db815f0143e044c31185cbe645',
  'index.html': 'cf96bf942c4ed684854673bd6d0ac78dd36c58b9d2fe012b8a01debb2e110733',
  'style.css': 'dc036c0a98e5b955e595a3ef5cde67150cf33dc2b9cd37a2ec1d8b82bf792ee2',
  'tab.json': '61db68e925201e6dece13a73cdcabc4413090bf5af899e513b40666c44a2de55'
})
