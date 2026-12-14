// Where a studio_review should be looked at: in App Studio (a phone or tablet
// app's screens, compared before and after, side by side) or in the Browser tab
// (a page, scene or game you try out and move around in: 3D scenes, games, a
// single web page). Pure, shared by the main process (the tool, which stores
// the choice on the card), the window (the card's buttons and wording) and the
// tests (tests/reviewTarget.test.mjs).
//
// Simple scoring, nothing clever: words in the note and the app's name, the
// libraries it uses and whether it has a phone target each add to one side;
// the page side has to win outright, so when in doubt it stays App Studio.

export type ReviewPrimary = 'browser' | 'studio'

export interface ReviewTargetInput {
  appName?: string
  note?: string
  framework?: string // 'vite', 'static'... (AppFramework)
  targets?: readonly string[] // release targets: 'web', 'android'
  hasAndroidShell?: boolean // a Capacitor / Cordova / native Android project
  pwa?: boolean
  libs?: readonly string[] // dependency names from the app's package.json
}

export interface ReviewTargetChoice {
  primary: ReviewPrimary
  pageScore: number
  appScore: number
  reasons: string[] // plain words, for the tool's reply and for debugging
}

// Things you look around in: 3D, games, camera moves, canvases.
const PAGE_WORDS: [RegExp, string][] = [
  [/\b(3\s?-?d|three\.?js|webgl|webgpu|babylon(\.?js)?|a-?frame|playcanvas|phaser|pixi(\.?js)?)\b/i, '3D or game wording'],
  [/\b(scenes?|cinematic|diorama|terrain|landscape|skybox|shaders?|particles?)\b/i, 'a scene'],
  [/\b(games?|gameplay|platformer|sprites?|player controls?)\b/i, 'a game'],
  [/\b(orbit|auto-?rotat\w*|drag to (?:rotate|look|move|orbit)|scroll to zoom|pinch to zoom|fly(?:-| )?through|camera)\b/i, 'camera or orbit controls'],
  [/\b(canvas|animation|simulation|visuali[sz]ation|demo|experience|viewer)\b/i, 'something to watch or play with']
]

// Things you compare screen by screen on a phone or tablet.
const APP_WORDS: [RegExp, string][] = [
  [/\b(phone|tablet|mobile|android|ios|iphone|ipad|touch|responsive|breakpoints?)\b/i, 'phone or tablet wording'],
  [/\b(screens?|layouts?|navigation|nav ?bar|tab bar|menus?|sidebar|settings|forms?|buttons?|modals?|dialogs?|login|sign-?in|dashboard|onboarding|list view|toolbar|header|footer)\b/i, 'app screens'],
  [/\b(restyle[sd]?|redesign\w*|spacing|padding|colou?rs?|typography|fonts?|dark mode)\b/i, 'visual styling of screens']
]

// Libraries that make a page rather than an app's screens.
const PAGE_LIBS = /^(three|@react-three\/(fiber|drei)|babylonjs|@babylonjs\/.+|phaser|pixi\.js|playcanvas|aframe|p5|ogl|cannon-es|matter-js|@dimforge\/rapier3d.*|kaboom|excalibur)$/i
// Libraries that mean an app with screens.
const APP_LIBS = /^(@capacitor\/.+|@ionic\/.+|cordova|react-native|@angular\/material|@mui\/material|antd|@chakra-ui\/react)$/i

// A desktop app's window (Electron, Tauri): its screens, never a page to try in the Browser tab (Evani.App uses three.js for
// its 3D views, which made its card lead with Open in Browser, 2026-11-15).
const DESKTOP_LIBS = /^(electron|electron-vite|@tauri-apps\/(api|cli)|@neutralinojs\/.+)$/i

export function chooseReviewTarget(i: ReviewTargetInput): ReviewTargetChoice {
  const reasons: string[] = []
  let pageScore = 0
  let appScore = 0

  const words = `${i.appName ?? ''} ${i.note ?? ''}`
  for (const [re, why] of PAGE_WORDS) {
    if (re.test(words)) {
      pageScore += 2
      reasons.push(`page: ${why}`)
    }
  }
  for (const [re, why] of APP_WORDS) {
    if (re.test(words)) {
      appScore += 2
      reasons.push(`app: ${why}`)
    }
  }

  const libs = i.libs ?? []
  if (libs.some((l) => PAGE_LIBS.test(l))) {
    pageScore += 3
    reasons.push('page: it uses a 3D or game library')
  }
  if (libs.some((l) => DESKTOP_LIBS.test(l))) {
    appScore += 3
    reasons.push('app: a desktop app’s window')
  }
  if (libs.some((l) => APP_LIBS.test(l))) {
    appScore += 1
    reasons.push('app: it uses a phone-app library')
  }

  if (i.hasAndroidShell || i.targets?.includes('android')) {
    appScore += 3
    reasons.push('app: it has an Android version')
  }
  if (i.pwa) {
    appScore += 1
    reasons.push('app: it is installable (PWA)')
  }

  // A plain HTML site with no phone target and no app wording is a page.
  if (i.framework === 'static' && !i.hasAndroidShell && !i.targets?.includes('android') && appScore === 0) {
    pageScore += 1
    reasons.push('page: a plain HTML site with no phone target')
  }

  // The page side must win outright; ties stay with App Studio.
  const primary: ReviewPrimary = pageScore > appScore ? 'browser' : 'studio'
  return { primary, pageScore, appScore, reasons }
}

// The words on the card for each choice (the window and the tool's reply share them).
export function reviewCardWords(primary: ReviewPrimary): { ready: string; note: string } {
  return primary === 'browser'
    ? {
        ready: 'ready to try in the Browser',
        note: 'Opens the working copy in the Browser tab, so you can move around in it. You can still compare it with the earlier version in App Studio.'
      }
    : {
        ready: 'ready to review in App Studio',
        note: 'Compare them side by side, then approve or ask for changes. Nothing ships until you approve it.'
      }
}
