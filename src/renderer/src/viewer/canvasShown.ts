// Whether a view's canvas is on screen at all: on the page, with a size. A tab kept on the page but hidden
// (display:none, ProjectPanel.tsx's TabPage) gives its canvas no size, so the 3D Viewer's frame loop
// (engine.ts) sleeps instead of drawing for nobody. No three.js here (tests/canvasShown.test.mjs).
export const canvasShown = (c: { isConnected: boolean; clientWidth: number; clientHeight: number } | null | undefined): boolean =>
  !!c && c.isConnected && c.clientWidth > 0 && c.clientHeight > 0
