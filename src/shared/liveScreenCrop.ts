// Which part of a shared screen the stream shows: the one place this is decided, for the stream's own
// capture (src/main/liveStream.ts startCapture) and for the Layout panel's preview of it (the stage
// feed and the screen's shape the preview frames: liveStream.ts stageFeedWant, sourceAspect).
//
// "Dynamic screen streaming" (the setting stored as `strip.on`: src/shared/liveStream.ts cleanStrip;
// docs/live-reserved-strip.md): on a screen wider than 16:9 (a 3440 x 1440 ultrawide), going live keeps
// the right-hand strip for the streamer's panels and the stream shows only the 16:9 part on the left.
//
//   - While live, the stream crops to the strip actually kept (its left edge, as the strip program
//     reported it), and the preview shows that same crop. A stream whose strip couldn't be kept shows
//     the whole screen, and so does the preview; ticking the setting during a stream waits for the next one.
//   - Before going live with the setting ticked, the preview shows the crop going live will make (the
//     same split the strip program makes: rust-shell/strip/src/lib.rs `split`), without keeping
//     anything: the owner's windows don't move until he goes live.
//   - With the setting off, nothing is cropped, before or while live.
//
// Pure: no Electron (tests/liveScreenCrop.test.mjs).

export interface CropBox {
  x: number
  y: number
  width: number
  height: number
}

// The part of the screen the stream shows, in the screen's own physical pixels from its top-left
// corner, and how much is left off on the right (the capture's crop_right).
export interface ScreenCrop {
  x: number
  y: number
  width: number
  height: number
  right: number
}

export const MIN_STRIP = 320

// A screen's split (the same sums as rust-shell/strip/src/lib.rs `split`): the streamed part is 16:9
// at the screen's full height, the strip is the rest; null when the screen has no room for one.
export function stripSplit(width: number, height: number): { region: number; strip: number } | null {
  if (!(width > 0 && height > 0)) return null
  const region = Math.floor((height * 16 + 4) / 9) & ~1
  const strip = width - region
  return strip >= MIN_STRIP ? { region, strip } : null
}

// The crop a strip whose left edge is `stripLeft` (from the screen's left) leaves: everything left of
// it, at the screen's full height. Null when that leaves nothing or everything.
export function cropLeftOf(screen: { width: number; height: number }, stripLeft: number): ScreenCrop | null {
  const width = Math.round(stripLeft)
  const right = Math.round(screen.width) - width
  if (!(width > 0 && right > 0 && screen.height > 0)) return null
  return { x: 0, y: 0, width, height: Math.round(screen.height), right }
}

// THE crop for a shared screen (null: the whole screen).
//   screen: the shared screen's size (null: a window, a camera or nothing: never cropped)
//   live: a stream is going out (starting, live or stopping)
//   held: the strip kept on THIS screen right now, in desktop pixels (null: none kept, or on another screen)
//   on: the setting
export function screenCropFor(o: { screen: { width: number; height: number } | null; live: boolean; held: { monitor: CropBox; strip: CropBox } | null; on: boolean }): ScreenCrop | null {
  if (o.live) {
    const h = o.held
    if (!h) return null
    return cropLeftOf({ width: h.monitor.width, height: h.monitor.height }, h.strip.x - h.monitor.x)
  }
  if (!o.on || !o.screen) return null
  const sp = stripSplit(o.screen.width, o.screen.height)
  return sp ? cropLeftOf(o.screen, sp.region) : null
}

// The shape of what the stream shows of a screen of this size with this crop.
export const cropAspect = (screen: { width: number; height: number }, crop: ScreenCrop | null): number => (crop ? crop.width / crop.height : screen.width / screen.height)
