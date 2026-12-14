// The built-in E.Mesh tab's files as this Evani.App ships them (resources/builtin-tabs/emesh), each pinned at build time: the
// security review's defect 5 (TOOL-47). E.Mesh's Start, Stop, Install and status run only while that folder on disk is exactly
// these files (customTabsCore.ts folderMatchesPins) and the page was served nothing else (pinnedNow). Written only by
// scripts/emesh-tab-vendor.mjs --take (a new tab version taken deliberately); its verify() fails, in tests and in packaging,
// when the folder and these pins differ. Do not edit by hand.
//
// Each value: the SHA-256 of the file's text with CRLF read as LF (customTabsCore.ts pinnedFileHash).
// Pure: no Electron, no Node.

export const EMESH_TAB_VERSION = '0.5.10'

export const EMESH_TAB_PINS: Readonly<Record<string, string>> = Object.freeze({
  'emesh.js': '9408137bbe16ed40f4ae38e38ac9ee03794b02aced6fb29505a4c78d94e42a38',
  'emesh.js.LEGAL.txt': 'cc7cc7e2f53d5db0235ab2226e85fc6e91655161573b39813b41bb00e5919674',
  'hardware_spec.json': 'c4b5c12e86bbac4aacd1665bda82a72d3bf3b6f3bd27beea482b90aab310c881',
  'index.html': '828d071d289a8ec8515b0ebc2d972efeee1d1162e5dd50e79a84beecb609bfc1',
  'style.css': '8f5578166a4d6106f9494dcfe8c08317603823591b43531154c57d10991f0298',
  'tab.json': '228ce2521806a56203512978130985ce1f454c6bdee75cf2d3c3dc4ae2084a4a'
})
