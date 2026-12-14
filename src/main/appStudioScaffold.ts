// A new App Studio design: the files of a small mobile app that Vite serves
// (with hot reload) in the studio's device frame and Capacitor wraps for
// Android. Plain HTML, CSS and JavaScript: one CSS file of design tokens and
// one small module per screen, so an edit like "make the button green" is a
// one-line change Claude finds at once, and Vite swaps CSS and screens in
// place without losing the app's state or the screen you're on.
//
//   studio.json            name, Android app id, release stage, version (what makes it a design)
//   package.json           Vite + Capacitor (core, android, cli), nothing else
//   vite.config.js         dev server on 127.0.0.1; relative paths for the Android build
//   capacitor.config.json  app id, name, webDir dist
//   index.html             <div id="app"> and src/main.js
//   src/main.js            router (#/<screen>), hot reload, studio bridge (dev only)
//   src/studio-bridge.js   tells the studio the screens; goes to one when asked
//   src/app.js             the frame: top bar, bottom tab bar
//   src/state.js           the app's data, kept across hot reloads and saved on the device
//   src/styles.css         the look: CSS variables first
//   src/screens/*.js       one per screen
//   README.md, .gitignore
// The Android project (android/) is added on the first ship (appStudioBuild.ts).
// No Electron here, so the tests scaffold into a temp folder.

import fs from 'node:fs'
import path from 'node:path'
import { appIdFor, cleanDesignName, designSlug, validAppId, type StudioManifest } from '../shared/appStudio'

export const CAPACITOR_VERSION = '^8.5.2'
export const VITE_VERSION = '^8.3.2'
export const MANIFEST = 'studio.json'

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const jsString = (s: string) => JSON.stringify(s)
// Text inside a screen's HTML template literal: HTML-escaped, and no `, $ or  to break out of it.
const inTemplate = (s: string) => esc(s).replace(/[`$\\]/g, (c) => `&#${c.charCodeAt(0)};`)

export function templateFiles(manifest: StudioManifest, slug: string): Record<string, string> {
  const name = manifest.name
  return {
    [MANIFEST]: JSON.stringify(manifest, null, 2) + '\n',

    'package.json':
      JSON.stringify(
        {
          name: slug,
          private: true,
          version: manifest.version,
          type: 'module',
          scripts: {
            dev: 'vite --host 127.0.0.1',
            build: 'vite build',
            preview: 'vite preview --host 127.0.0.1',
            android: 'vite build && cap sync android'
          },
          dependencies: { '@capacitor/android': CAPACITOR_VERSION, '@capacitor/core': CAPACITOR_VERSION },
          devDependencies: { '@capacitor/cli': CAPACITOR_VERSION, vite: VITE_VERSION }
        },
        null,
        2
      ) + '\n',

    'vite.config.js': `// Vite: the dev server App Studio shows in its device frame (hot reload),
// and the build that Capacitor wraps into the Android app.
import { defineConfig } from 'vite'

export default defineConfig({
  // Relative paths: the Android app loads these files from inside itself.
  base: './',
  server: {
    host: '127.0.0.1',
    strictPort: true,
    watch: { ignored: ['**/.studio/**', '**/android/**', '**/ios/**', '**/dist/**'] }
  },
  build: { outDir: 'dist', emptyOutDir: true }
})
`,

    'capacitor.config.json':
      JSON.stringify({ appId: manifest.appId, appName: name, webDir: 'dist', android: { allowMixedContent: false } }, null, 2) + '\n',

    'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="#ffffff" />
    <title>${esc(name)}</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,

    'src/main.js': `// Starts the app: shows the screen named in the address (#/home) inside the
// frame from app.js. The screens are the files in src/screens/.
// Keep this file as it is: App Studio relies on it for hot reload and its
// screen switcher.
import './styles.css'
import { state, save } from './state.js'
import { layout } from './app.js'
import { connectStudio } from './studio-bridge.js'

const modules = import.meta.glob('./screens/*.js', { eager: true })

const screens = Object.entries(modules)
  .map(([file, m]) => ({ ...m, id: file.replace(/^.*\\/|\\.js$/g, '') }))
  .map((s) => ({ ...s, title: s.title ?? s.id, order: s.order ?? 100, tab: s.tab !== false }))
  .sort((a, b) => a.order - b.order || String(a.title).localeCompare(String(b.title)))

const root = document.getElementById('app')

function currentScreen() {
  const id = decodeURIComponent(location.hash.replace(/^#\\/?/, ''))
  return screens.find((s) => s.id === id) ?? screens[0]
}

function go(id) {
  if (location.hash === '#/' + id) render()
  else location.hash = '#/' + id
}

function update() {
  save()
  render()
}

function render() {
  const screen = currentScreen()
  if (!screen) {
    root.innerHTML = '<p style="padding:24px">No screens yet.</p>'
    return
  }
  root.innerHTML = layout({ screen, screens, state, body: screen.render ? screen.render(state) : '' })
  root.querySelectorAll('[data-go]').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault()
      go(a.dataset.go)
    })
  )
  const el = root.querySelector('[data-screen]') ?? root
  screen.setup?.(el, { state, go, update })
  studio?.showing(screen)
}

// Only while App Studio shows the app (never in the built app).
const studio = import.meta.env.DEV && window.parent !== window ? connectStudio({ screens, go, current: currentScreen }) : null

window.addEventListener('hashchange', render)
render()

if (import.meta.hot) {
  import.meta.hot.accept()
  import.meta.hot.dispose(() => {
    window.removeEventListener('hashchange', render)
    studio?.close()
  })
}
`,

    'src/studio-bridge.js': `// Talks to Evani.App's App Studio while the app runs in its device frame
// (the dev server only; it's left out of the built app). It tells the studio
// which screens there are and which one is showing, reports errors, and goes
// to a screen when the studio asks. Keep this file as it is.
export function connectStudio({ screens, go, current }) {
  const send = (message) => window.parent.postMessage({ source: 'vibedeck-app', ...message }, '*')
  const list = () => screens.map((s) => ({ id: s.id, title: String(s.title) }))
  const announce = () => send({ type: 'screens', screens: list(), current: current()?.id ?? null })
  const onMessage = (e) => {
    if (e.source !== window.parent || !e.data || e.data.source !== 'vibedeck-studio') return
    if (e.data.type === 'go' && typeof e.data.screen === 'string') go(e.data.screen)
    if (e.data.type === 'hello') announce()
  }
  const onError = (e) => {
    const message = e?.message ?? e?.reason?.message ?? String(e?.reason ?? 'Something went wrong')
    send({ type: 'error', message: String(message).slice(0, 500) })
  }
  window.addEventListener('message', onMessage)
  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onError)
  announce()
  return {
    showing: (screen) => send({ type: 'screen', id: screen.id, title: String(screen.title), screens: list() }),
    close() {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onError)
    }
  }
}
`,

    'src/app.js': `// The frame around every screen: the top bar and the bottom tab bar.
// Screens with \`export const tab = false\` aren't in the tab bar.
export function layout({ screen, screens, body }) {
  const tabs = screens.filter((s) => s.tab)
  const tabBar =
    tabs.length > 1
      ? \`<nav class="tab-bar">\${tabs
          .map(
            (s) =>
              \`<a href="#/\${s.id}" data-go="\${s.id}" class="tab\${s.id === screen.id ? ' active' : ''}">
                <span class="tab-icon" aria-hidden="true">\${s.icon ?? '•'}</span><span>\${s.title}</span>
              </a>\`
          )
          .join('')}</nav>\`
      : ''
  return \`
    <header class="app-bar"><h1>\${screen.title}</h1></header>
    <main class="screen\${tabBar ? ' with-tabs' : ''}" data-screen="\${screen.id}">\${body}</main>
    \${tabBar}
  \`
}
`,

    'src/state.js': `// The app's data: kept while you move between screens (and while App Studio
// hot-reloads the app), and saved on the device.
const KEY = ${jsString(`${slug}-state`)}

const initial = {
  taps: 0
}

export const state = load()

function load() {
  try {
    return { ...initial, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
  } catch {
    return { ...initial }
  }
}

export function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
  } catch {
    // Storage is full or blocked: the data stays in memory.
  }
}
`,

    'src/styles.css': `/* The app's look. Change the variables first: they set the colours, type
   and shapes everywhere. */
:root {
  --color-bg: #f6f6fa;
  --color-surface: #ffffff;
  --color-text: #1c1b29;
  --color-muted: #6c6b80;
  --color-primary: #5b4ff5;
  --color-on-primary: #ffffff;
  --color-border: #e3e3ee;
  --font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --radius: 16px;
  --radius-button: 999px;
  --space: 16px;
  --tab-bar-height: 64px;
}

* {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  min-height: 100%;
}

body {
  font-family: var(--font);
  background: var(--color-bg);
  color: var(--color-text);
  -webkit-tap-highlight-color: transparent;
}

#app {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

/* Top bar */
.app-bar {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: calc(env(safe-area-inset-top) + 14px) var(--space) 14px;
  background: var(--color-surface);
  border-bottom: 1px solid var(--color-border);
}
.app-bar h1 {
  margin: 0;
  font-size: 20px;
}

/* The screen's content */
.screen {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space);
  padding: var(--space);
}
.screen.with-tabs {
  padding-bottom: calc(var(--tab-bar-height) + var(--space) + env(safe-area-inset-bottom));
}

/* Bottom tab bar */
.tab-bar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  background: var(--color-surface);
  border-top: 1px solid var(--color-border);
  padding-bottom: env(safe-area-inset-bottom);
}
.tab {
  flex: 1;
  min-height: var(--tab-bar-height);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  color: var(--color-muted);
  text-decoration: none;
  font-size: 12px;
}
.tab.active {
  color: var(--color-primary);
  font-weight: 600;
}
.tab-icon {
  font-size: 20px;
}

/* Building blocks */
.card {
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  padding: var(--space);
}
.button {
  min-height: 48px;
  padding: 0 24px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-button);
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  font-size: 16px;
  font-weight: 600;
  cursor: pointer;
}
.button.primary {
  background: var(--color-primary);
  border-color: transparent;
  color: var(--color-on-primary);
}
.button:active {
  transform: scale(0.98);
}
.muted {
  color: var(--color-muted);
}
.hero h2 {
  margin: 8px 0 4px;
  font-size: 28px;
  line-height: 1.2;
}
.hero p {
  margin: 0;
}
`,

    'src/screens/home.js': `// The first screen.
export const title = 'Home'
export const icon = '🏠'
export const order = 1

export function render(state) {
  return \`
    <section class="hero">
      <h2>${inTemplate(name)}</h2>
      <p class="muted">Tell App Studio what to change, like “make the button green” or “add a settings screen”.</p>
    </section>
    <button class="button primary" id="main-action">Get started</button>
    <p class="muted">Tapped \${state.taps} \${state.taps === 1 ? 'time' : 'times'}</p>
  \`
}

export function setup(el, { state, update }) {
  el.querySelector('#main-action')?.addEventListener('click', () => {
    state.taps++
    update()
  })
}
`,

    'src/screens/about.js': `// About the app.
export const title = 'About'
export const icon = 'ℹ️'
export const order = 9

export function render() {
  return \`
    <div class="card">
      <h3>${inTemplate(name)}</h3>
      <p class="muted">Version ${esc(manifest.version)}</p>
    </div>
  \`
}
`,

    'README.md': `# ${name}

A mobile app designed in Evani.App's **App Studio**. It's plain HTML, CSS and
JavaScript, served by [Vite](https://vite.dev) while you design it and wrapped
by [Capacitor](https://capacitorjs.com) for Android, so what you see in the
studio is what ships.

## Where things are

| File | What it is |
| --- | --- |
| \`src/styles.css\` | The look. Colours, fonts, spacing and shapes are the variables at the top. |
| \`src/screens/*.js\` | One file per screen: its title, icon, place in the tab bar, HTML and buttons. |
| \`src/app.js\` | The frame around every screen (top bar, bottom tab bar). |
| \`src/state.js\` | The app's data, kept between screens and saved on the device. |
| \`src/main.js\`, \`src/studio-bridge.js\` | Start-up, hot reload and the link to App Studio. Leave these as they are. |
| \`studio.json\` | Name, Android app id (\`${manifest.appId}\`), release stage and version. |
| \`capacitor.config.json\` | Capacitor's settings (app id, name, \`webDir: dist\`). |
| \`android/\` | The Android project, added the first time you ship. |

## Running it yourself

\`\`\`
npm install --include=dev
npm run dev        # http://127.0.0.1:5173
npm run build      # the web part, into dist/
\`\`\`

## Android

App Studio does this when you say "ship it" (Ship panel), but by hand it is:

\`\`\`
npx cap add android          # first time only
npm run build && npx cap sync android
cd android
gradlew assembleDebug        # android/app/build/outputs/apk/debug/app-debug.apk
\`\`\`

Needs JDK 21 and the Android SDK (ANDROID_HOME). Release builds are signed with
a key Evani.App keeps outside this folder (never commit a keystore).

## iOS (later)

The same source works for iOS: on a Mac, \`npm install @capacitor/ios\` and
\`npx cap add ios\`, then build in Xcode.
`,

    '.gitignore': `node_modules/
dist/
.studio/
.vite/
# Android build output and this computer's settings (the android/ project itself is kept)
android/app/build/
android/build/
android/.gradle/
android/local.properties
android/keystore.properties
android/app/release/
android/.idea/
*.jks
*.keystore
*.p12
.env*
`
  }
}

export interface ScaffoldInput {
  name: string
  appId?: string
  description?: string
  now?: number
}

// Write a new design into <parent>/<slug>/ (the folder must not exist or be empty).
export function scaffoldDesign(parent: string, input: ScaffoldInput): { root: string; slug: string; manifest: StudioManifest; files: string[] } {
  const name = cleanDesignName(input.name)
  if (!name) throw new Error('Give the app a name.')
  const slug = designSlug(name)
  const appId = input.appId?.trim() || appIdFor(name)
  if (!validAppId(appId)) throw new Error(`"${appId}" isn't a valid Android app id (like com.example.myapp).`)
  const root = path.join(parent, slug)
  if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error(`There's already a folder called ${slug}. Pick another name.`)
  const description = String(input.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000)
  const manifest: StudioManifest = {
    vibedeckStudio: 1,
    name,
    appId,
    stage: 'prototype',
    version: '1.0.0',
    versionCode: 1,
    createdAt: input.now ?? Date.now(),
    ...(description ? { description } : {})
  }
  const files = templateFiles(manifest, slug)
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }
  return { root, slug, manifest, files: Object.keys(files).sort() }
}

// ---- studio.json ----

export function readManifest(root: string): StudioManifest | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(root, MANIFEST), 'utf8'))
    if (m?.vibedeckStudio !== 1 || typeof m.name !== 'string' || typeof m.appId !== 'string') return null
    return {
      vibedeckStudio: 1,
      name: cleanDesignName(m.name) || path.basename(root),
      appId: m.appId,
      stage: ['prototype', 'internal', 'released'].includes(m.stage) ? m.stage : 'prototype',
      version: typeof m.version === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(m.version) ? m.version : '1.0.0',
      versionCode: Number.isInteger(m.versionCode) && m.versionCode > 0 ? m.versionCode : 1,
      createdAt: Number(m.createdAt) || 0,
      ...(typeof m.description === 'string' && m.description ? { description: m.description.slice(0, 2000) } : {})
    }
  } catch {
    return null
  }
}

export function writeManifest(root: string, change: (m: StudioManifest) => void): StudioManifest {
  const m = readManifest(root)
  if (!m) throw new Error('This folder isn’t an App Studio design (no studio.json).')
  change(m)
  fs.writeFileSync(path.join(root, MANIFEST), JSON.stringify(m, null, 2) + '\n')
  return m
}
