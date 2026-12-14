// One side of an Android review, from nothing to the chosen screen: which app
// goes on the phone (the newest release build, or the project's own debug
// build of the working copy), installing it, opening it, and getting it to a
// screen. Used by appStudioAndroid.ts (the window's phones) and by the live
// check (scripts/app-studio-android-live.mjs), so both run the same code.
// No Electron here.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { PhoneSide, PhoneStep } from '../shared/androidPreview'
import type { AndroidShell } from '../shared/appStudioApps'
import { screenUrl, type ComparisonScreen, type Comparisons, type PanePrep, type PreviewManifest } from '../shared/previewManifest'
import {
  DEVICE_PORT,
  MAX_RELAUNCHES,
  SideError,
  debugBuildUrl,
  nextOpenMove,
  onPhone,
  openByNameStart,
  pickReleaseBuild,
  releaseLabel,
  type AppOnPhone,
  type OpenResult,
  type PhoneFleet,
  type RunningPhone,
  type SideOps
} from './androidPhonesCore'
import {
  BuildError,
  alreadyInstalled,
  apkFromBundle,
  bringToFront,
  buildDebug,
  connectPage,
  debugBuildInputs,
  devtoolsPrepDeps,
  findReleaseBuilds,
  frontPackage,
  grantHealthAccess,
  installApk,
  launchApp,
  noteInstalled,
  readKept,
  reversePort,
  shell,
  uiDump,
  writeKept,
  type AndroidTools,
  type PageDevtools
} from './androidPhones'
import { runPanePrep } from './appStudioPrepCore'

export interface AndroidReviewCtx {
  dir: string // the app's folder
  appName: string
  android?: AndroidShell // what App Studio detected (Capacitor, its app id)
  previewPath?: string // the app's start page
  manifest: PreviewManifest | null
  comparisons: Comparisons
  afterServer(): Promise<string> // the working copy's dev server (started when needed)
}

export interface SideHooks {
  line(l: string): void
  steps(steps: PhoneStep[]): void
  cancelled(): boolean
  devtools: { get(): PageDevtools | undefined; set(d: PageDevtools | undefined): void }
  remember(phone: RunningPhone, app?: AppOnPhone): void
  log?(l: string): void
}

export const AFTER_LABEL = 'Your working copy (debug build)'

// The after side opens the demo when the app's preview settings say how.
export const demoOf = (ctx: Pick<AndroidReviewCtx, 'manifest'>): boolean => !!ctx.manifest?.setup && !!ctx.manifest.android?.debug.devServer

export function phoneSideOps(t: AndroidTools, fleet: PhoneFleet, ctx: AndroidReviewCtx, side: PhoneSide, h: SideHooks): SideOps {
  const settings = ctx.manifest?.android ?? null
  return {
    steps: (steps) => !h.cancelled() && h.steps(steps),
    startPhone: (onFirstBoot) => fleet.start(side, { onFirstBoot, cancelled: h.cancelled }),
    app: () => (side === 'after' ? debugApp(t, ctx, h.line) : releaseApp(t, ctx, h.line)),
    install: async (phone, app) => {
      h.remember(phone)
      if (await alreadyInstalled(t, phone, app.apk, app.pkg)) {
        h.line(`${app.label} is already on the phone.`)
        return
      }
      await installApk(t, phone, app.apk, app.pkg, h.line)
      noteInstalled(t, phone, app.apk, app.pkg)
    },
    launch: async (phone, app) => {
      h.remember(phone, app)
      if (side === 'after' && settings?.debug.devServer) {
        const url = await ctx.afterServer()
        const port = Number(new URL(url).port)
        await reversePort(t, phone, DEVICE_PORT, port)
        h.line(`The phone’s localhost:${DEVICE_PORT} is your working copy’s preview (port ${port}).`)
      }
      if (side === 'after' && demoOf(ctx)) {
        const n = await grantHealthAccess(t, phone, app.pkg)
        if (n) h.line(`The demo’s Health Connect access is granted (${n}), as a set-up phone has it.`)
      }
      h.devtools.get()?.close()
      h.devtools.set(undefined)
      await launchApp(t, phone, app.pkg, { restart: true })
    },
    open: (phone, app, name) => openOnPhone(t, ctx, side, phone, app, name, h),
    cancelled: h.cancelled
  }
}

// ---- The two apps ----

export async function debugApp(t: AndroidTools, ctx: AndroidReviewCtx, line: (l: string) => void): Promise<AppOnPhone> {
  const settings = ctx.manifest?.android ?? null
  const capacitor = ctx.android?.kind === 'capacitor'
  const deviceUrl = settings?.debug.devServer ? debugBuildUrl({ path: ctx.manifest?.start?.path ?? ctx.previewPath ?? '/', query: ctx.manifest?.setup?.query ?? {} }) : undefined
  // The dev server first: a broken working copy is better found before a long build.
  if (settings?.debug.devServer) {
    line('Starting your working copy’s preview server…')
    try {
      await ctx.afterServer()
    } catch (e) {
      throw new SideError('build', 'Your working copy’s preview server didn’t start.', { detail: (e as Error).message })
    }
  }
  const inputs = crypto
    .createHash('sha1')
    .update(debugBuildInputs(ctx.dir, JSON.stringify([settings, deviceUrl])))
    .digest('hex')
  const kept = readKept(t).builds[ctx.dir]
  // Only a build that opens the dev server can be kept: a bundled one has the web code inside.
  if (settings?.debug.devServer && kept && kept.inputs === inputs && fs.existsSync(kept.apk)) {
    line('The Android side hasn’t changed since the last build: using it (your web changes show live).')
    return { apk: kept.apk, pkg: kept.pkg, label: AFTER_LABEL }
  }
  try {
    const b = await buildDebug({ appDir: ctx.dir, settings, capacitor, ...(deviceUrl ? { deviceUrl } : {}), onLine: line })
    writeKept(t, (k) => {
      k.builds[ctx.dir] = { inputs, apk: b.apk, pkg: b.pkg, ...(b.versionName ? { versionName: b.versionName } : {}), at: Date.now() }
    })
    return { apk: b.apk, pkg: b.pkg, label: AFTER_LABEL }
  } catch (e) {
    if (e instanceof BuildError) throw new SideError('build', e.message, { detail: e.detail })
    throw new SideError('build', (e as Error).message)
  }
}

export async function releaseApp(t: AndroidTools, ctx: AndroidReviewCtx, line: (l: string) => void): Promise<AppOnPhone> {
  const settings = ctx.manifest?.android ?? null
  const found = await findReleaseBuilds(t, ctx.dir, settings)
  const packageId = settings?.package ?? ctx.android?.appId
  const pick = pickReleaseBuild(found.candidates, { ...(found.explicit ? { explicit: found.explicit } : {}), ...(packageId ? { packageId } : {}) })
  if (!pick) throw new SideError('no-release', 'No release build was found.', { looked: found.looked })
  line(`The released version: ${path.relative(ctx.dir, pick.file)} (${releaseLabel(pick)}).`)
  let apk = pick.file
  if (pick.kind === 'aab') {
    try {
      apk = await apkFromBundle(t, pick.file, line)
    } catch (e) {
      throw new SideError('no-release', (e as Error).message, { detail: e instanceof BuildError ? e.detail : '', looked: found.looked })
    }
  }
  const pkg = pick.applicationId ?? packageId
  if (!pkg) throw new SideError('no-release', 'App Studio couldn’t tell which app the release build is.', { looked: found.looked })
  return { apk, pkg, label: releaseLabel(pick) }
}

// ---- Opening a screen ----

export function phonePrep(c: Pick<Comparisons, 'signedOutText' | 'timeoutMs'>, screen: ComparisonScreen): PanePrep {
  return {
    screen: screen.name,
    storage: screen.storage,
    sessionStorage: screen.sessionStorage,
    cookies: screen.cookies,
    ...(screen.waitFor ? { waitFor: screen.waitFor } : {}),
    ...(screen.signInScreen ? { signInScreen: true } : {}),
    signedOutText: c.signedOutText,
    timeoutMs: Math.max(c.timeoutMs, 45_000),
    local: true
  }
}

export async function openOnPhone(t: AndroidTools, ctx: AndroidReviewCtx, side: PhoneSide, phone: RunningPhone, app: AppOnPhone, name: string, h: Pick<SideHooks, 'devtools' | 'cancelled' | 'log'>): Promise<OpenResult> {
  const screen = ctx.comparisons.screens.find((x) => x.name === name) ?? ctx.comparisons.screens[0]
  // Whatever else is in front (another app's set-up screen, a dialog) goes first.
  await bringToFront(t, phone, app.pkg).catch(() => false)
  if (side === 'after') {
    // The debug build's page: the same preparation as a web frame, through DevTools.
    // If the app has closed on the way (a very busy computer), it's opened again once.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        if ((await frontPackage(t, phone)) !== app.pkg) {
          h.devtools.get()?.close()
          h.devtools.set(undefined)
          await launchApp(t, phone, app.pkg)
        }
        let dt = h.devtools.get()
        if (!dt || dt.closed) {
          dt = await connectPage(t, phone, app.pkg, 45_000)
          h.devtools.set(dt)
        }
        const here = String((await dt.evaluate('location.href').catch(() => '')) || '')
        const base = here ? new URL(here).origin + '/' : `http://localhost:${DEVICE_PORT}/`
        const url = onPhone(screenUrl(base, screen), Number(new URL(base).port) || DEVICE_PORT)
        const res = await runPanePrep(phonePrep(ctx.comparisons, screen), url, `${Date.now()}`, devtoolsPrepDeps(dt, { step: () => {}, cancelled: h.cancelled }))
        if (res.ok) return { ok: true }
        if (res.kind === 'cancelled') return { ok: false, error: 'Stopped.' }
        return { ok: false, error: res.error }
      } catch (e) {
        if (h.cancelled()) return { ok: false, error: 'Stopped.' }
        h.devtools.get()?.close()
        h.devtools.set(undefined)
        h.log?.(`after: the page's DevTools didn't answer (${(e as Error).message}); ${attempt < 2 ? 'opening the app again' : "going by the screen's name"}`)
      }
    }
  }
  return openByName(t, phone, app.pkg, screen, ctx.comparisons.signedOutText, ctx.comparisons.screens[0]?.name === screen.name, { cancelled: h.cancelled, ...(h.log ? { log: h.log } : {}) })
}

// The released app can't be driven from inside: read the screen (the UI dump
// includes a web view's words), say when it's a sign-in screen, and tap the
// screen's name (a tab or menu item) when it's somewhere else. The app is opened
// again if it closes on the way (a very busy computer), twice at most.
export async function openByName(
  t: AndroidTools,
  phone: RunningPhone,
  pkg: string,
  screen: ComparisonScreen,
  signedOutText: string[],
  isFirst: boolean,
  o: { cancelled?: () => boolean; log?: (l: string) => void } = {}
): Promise<OpenResult> {
  let state = openByNameStart(Date.now())
  for (;;) {
    if (o.cancelled?.()) return { ok: false, error: 'Stopped.' }
    const front = await frontPackage(t, phone)
    const nodes = await uiDump(t, phone).catch(() => [])
    const next = nextOpenMove(state, { now: Date.now(), pkg, front, nodes, screen, signedOutText, isFirst })
    state = next.state
    const move = next.move
    if (move.kind === 'done') return move.result
    if (move.kind === 'tap') {
      await shell(t, phone.serial, `input tap ${move.x} ${move.y}`).catch(() => '')
      await new Promise((res) => setTimeout(res, 1500))
      continue
    }
    if (move.kind === 'relaunch') {
      o.log?.(`${move.restart ? `${pkg}'s page didn't load` : `${pkg} wasn't in front (${front})`}: opening it again (${state.relaunches} of ${MAX_RELAUNCHES})`)
      await launchApp(t, phone, pkg, { restart: move.restart }).catch((e) => o.log?.(`opening ${pkg} again failed: ${(e as Error).message}`))
      continue
    }
    await new Promise((res) => setTimeout(res, 1200))
  }
}
