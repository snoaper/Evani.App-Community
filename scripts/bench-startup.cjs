// Run with Node after a production build. Observe the actual desktop renderer
// in a new, headless profile per launch. No benchmark IPC or flags in the app.
const { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { basename, join, resolve } = require('node:path')
const { spawnSync } = require('node:child_process')
const { fileURLToPath } = require('node:url')

const root = resolve(__dirname, '..')
const renderer = join(root, 'out', 'renderer')
const fixture = require('../rust-shell/safety/sample-projects.json').projects[0]

// This function runs inside the local app page. Type one character into the
// controlled textarea and require React to enable Send. Never click Send.
async function measure(projectId, intent) {
  // Hidden Windows can throttle animation frames to one a second. Observe
  // actual DOM commits, and measure the first input frame separately.
  const wait = (label, check) => new Promise((resolve, reject) => {
    const observer = new MutationObserver(probe)
    const timer = setTimeout(() => {
      observer.disconnect()
      reject(Error('Timed out waiting for ' + label))
    }, 20000)
    function probe() {
      if (!check()) return
      clearTimeout(timer)
      observer.disconnect()
      resolve(performance.now())
    }
    observer.observe(document.body, { childList: true, subtree: true, attributes: true })
    probe()
  })
  const visible = el => el && el.getClientRects().length && !el.closest('[hidden],[inert]')
  const project = await wait('selected project', () => visible(document.querySelector('.project.selected[data-project-id="' + projectId + '"]')))
  const box = () => document.querySelector('.chat .composer textarea:not(:disabled)')
  const composer = await wait('chat composer', () => visible(box()))
  const input = box()
  const send = () => document.querySelector('.chat .composer .pa-send')
  if (input.value || !send()?.disabled) throw Error('Expected an empty composer')
  input.focus()
  const start = performance.now()
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }))
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'x')
  input.dispatchEvent(new InputEvent('input', { data: 'x', inputType: 'insertText', bubbles: true }))
  input.dispatchEvent(new KeyboardEvent('keyup', { key: 'x', bubbles: true }))
  const accepted = await wait('first character', () => box()?.value === 'x' && send()?.disabled === false)
  await new Promise(requestAnimationFrame)
  const responsive = performance.now()
  if (box()?.value !== 'x' || send()?.disabled !== false) throw Error('Input lost before the first frame')
  const nav = performance.getEntriesByType('navigation')[0]
  const open = async (trigger, content) => {
    const button = document.querySelector(trigger)
    if (!button) throw Error('Missing ' + trigger)
    if (intent) {
      button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    const at = performance.now()
    button.click()
    return (await wait(content, () => visible(document.querySelector(content)))) - at
  }
  const files = await open('[data-tab-id="files"]', '.fa-tools')
  const search = document.querySelector('.fa-find input')
  if (!search) throw Error('Files search is missing')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'readme')
  search.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'readme' }))
  const threads = await open('[data-tab-id="threads"]', '.threads')
  const settings = await open('[data-tour="sidebar-settings"]', '.settings-search input')
  document.querySelector('.settings-close').click()
  await wait('Settings to close', () => !document.querySelector('.settings-modal'))
  const filesAgain = await open('[data-tab-id="files"]', '.fa-tools')
  if (document.querySelector('.fa-find input')?.value !== 'readme') throw Error('Files state lost across a tab switch')
  await open('[data-tab-id="threads"]', '.threads')
  if (box()?.value !== 'x') throw Error('Draft lost while opening a panel')
  // Let the final render and its effects send their requests before tearing
  // down the window. Assert that the live window still has IPC access.
  await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))
  const state = await window.api.getState()
  if (state.selectedProjectId !== projectId) throw Error('Selected project lost during startup')
  if (!Array.isArray(await window.api.getProviderModelGroups())) throw Error('Model groups unavailable')
  return { origin: performance.timeOrigin, domReady: nav.domContentLoadedEventEnd, project, composer, responsive,
    inputToEnabled: accepted - start, inputToFrame: responsive - start, files, threads, settings, filesAgain }
}

function assets(files) {
  const names = new Set(files.map(file => basename(file)))
  let bytes = 0
  for (const name of names) bytes += statSync(join(renderer, 'assets', name)).size
  return { files: names.size, bytes }
}

const intent = process.argv.includes('--intent')
function launch() {
  const profile = mkdtempSync(join(tmpdir(), 'evani-startup-'))
  try {
    const project = { id: fixture.id, name: fixture.name, path: join(profile, fixture.id) }
    mkdirSync(project.path)
    for (const [file, text] of Object.entries(fixture.files)) writeFileSync(join(project.path, file), text)
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({
      projects: [project], selectedProjectId: project.id, settings: { projectsRoot: profile }
    }))
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (/^(EVANI_|VIBEDECK_|ELECTRON_RUN_AS_NODE$|ELECTRON_RENDERER_URL$)/.test(key)) delete env[key]
    Object.assign(env, { EVANI_PROFILE: profile, VIBEDECK_PROFILE: profile, EVANI_HEADLESS: '1', VIBEDECK_HEADLESS: '1' })
    const electron = require('electron')
    const started = Date.now()
    const result = spawnSync(electron, [__filename, '--mute-audio', '--user-data-dir=' + profile, ...(intent ? ['--intent'] : [])],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'], timeout: 300000 })
    if (result.error) throw result.error
    if (result.status !== 0) throw Error('Startup probe failed. Exit ' + result.status)
    const { origin, startMain, madeWindow, ...times } = JSON.parse(readFileSync(join(profile, 'timings.json'), 'utf8'))
    const navigation = origin - started
    return { ms: Object.fromEntries(Object.entries({ launchToMain: startMain - started, launchToWindow: madeWindow - started, navigation, ...times,
      launchToComposer: navigation + times.composer, launchToInputFrame: navigation + times.responsive
    }).map(([key, ms]) => [key, +ms.toFixed(1)])) }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

if (process.versions.electron) {
  const { app } = require('electron')
  const profile = process.env.EVANI_PROFILE
  if (process.env.EVANI_HEADLESS !== '1' || !profile || profile !== process.env.VIBEDECK_PROFILE ||
      !process.argv.includes('--user-data-dir=' + profile) || !basename(profile).startsWith('evani-startup-')) throw Error('Run with Node')
  const fail = e => { console.error(e); app.exit(1) }
  setTimeout(() => fail(Error('No startup result')), 100000).unref()
  const startMain = Date.now()
  app.once('browser-window-created', (_, win) => {
    const madeWindow = Date.now()
    win.webContents.once('dom-ready', async () => {
      try {
        const url = new URL(win.webContents.getURL())
        if (url.protocol !== 'file:' || resolve(fileURLToPath(url)) !== join(renderer, 'index.html')) throw Error('Expected built desktop page')
        const result = await win.webContents.executeJavaScript('(' + measure.toString() + ')(' + JSON.stringify(fixture.id) + ',' + intent + ')')
        writeFileSync(join(profile, 'timings.json'), JSON.stringify({ startMain, madeWindow, ...result }))
        app.exit(0)
      } catch (e) { fail(e) }
    })
  })
  require('../out/main/index.js')
} else {
  const count = Number(process.argv.slice(2).find(arg => arg !== '--intent') ?? 3)
  if (!Number.isInteger(count) || count < 1 || count > 50) throw Error('Pass 1 to 50 launches')
  const html = readFileSync(join(renderer, 'index.html'), 'utf8')
  const referenced = assets([...html.matchAll(/(?:src|href)="([^"]+\.js)"/g)].map(m => m[1]))
  const runs = Array.from({ length: count }, (_, i) => {
    const run = launch()
    console.error('[startup] completed', i + 1, 'of', count, 'launch to input frame', run.ms.launchToInputFrame, 'ms')
    return run
  })
  const medians = Object.fromEntries(Object.keys(runs[0].ms).map(key => {
    const sorted = runs.map(run => run.ms[key]).sort((a, b) => a - b)
    return [key, +((sorted[Math.floor((count - 1) / 2)] + sorted[Math.floor(count / 2)]) / 2).toFixed(1)]
  }))
  console.log(JSON.stringify({ platform: process.platform, electron: require('electron/package.json').version, intent, referenced, medians, runs }, null, 2))
}
