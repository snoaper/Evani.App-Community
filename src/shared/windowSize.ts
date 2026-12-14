// The main window's size limits (src/main/index.ts sends them to the shell when it makes the window;
// rust-shell/shell/src/window.rs). Pure: no Electron. Checked by tests/viewportMatrix.test.mjs.
//
// The smallest window is about a small 13-inch laptop's screen (the owner's floor, 2026-10-24): a
// Surface Laptop 13.5" at its default 200% is 1128 x 752, a 1920 x 1080 laptop at 150% leaves about
// 1280 x 672 under the taskbar. Every screen is checked down to this size (the viewport matrix,
// scripts/viewport-matrix.mjs), so nothing breaks above it, and the window can't be made smaller.
// Note: it is wider than half of a 1920-wide screen (960), so Windows' half-screen snapping on a
// 24-inch display at 100% gives a window that overhangs its half; the shell lowers the minimum on a
// screen whose work area is smaller than it, so the window always fits on the screen. The owner
// chose to keep this minimum knowing that (2026-10-24): don't lower it for half-screen snapping.
export const MIN_WINDOW = { width: 1120, height: 640 } as const

// The size it asks for when it opens; the shell shrinks it to fit a smaller screen's work area.
export const START_WINDOW = { width: 1440, height: 900 } as const
