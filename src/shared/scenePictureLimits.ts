// How many pictures, and how big, the owner may give "Build your own scene" with one click (Evani.commons tab 1.5.146):
// his message's pictures (Send) and a style of his own (Add style). One place, read by both sides of the door: the scene
// rules (commonsScenes.ts, which check each picture) and the tab bridge's size check (customTabs.ts readTabRequest), so a
// click the scene desk would take is never turned away at the bridge for its size (the owner's first scene, 2026-11-27:
// a 1.5 MB photo with his words was refused there as "That isn’t a valid request."). A leaf: no imports, safe in the window.

// Up to 5 MB a picture (the owner, 2026-11-27, on the root-cause card: "we can allow a 5 mb file here").
export const SCENE_PICTURE_MAX_BYTES = 5 * 1024 * 1024
export const SCENE_PICTURES_PER_MESSAGE = 4
export const STYLE_PICTURES_MAX = 8

// A data: URL's length for a picture of `bytes` bytes (base64, plus its "data:image/…;base64," start).
const dataUrlChars = (bytes: number): number => Math.ceil(bytes / 3) * 4 + 64
// Room for everything else in the click (his words up to 4000 characters, escaped, picture names, the style's look, ids).
const SCENE_REQUEST_EXTRA_CHARS = 64 * 1024

// The largest request (its params as JSON) a click carrying `pictures` full-size pictures can be.
export const scenePictureRequestChars = (pictures: number): number => pictures * dataUrlChars(SCENE_PICTURE_MAX_BYTES) + SCENE_REQUEST_EXTRA_CHARS
