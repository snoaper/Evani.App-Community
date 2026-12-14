// App Studio's Android builds: what this computer has for them (the toolchain
// check), the ship pipeline, and making a signing key.
//
//   Toolchain  Node and npm, JDK 21 (JAVA_HOME, else java on PATH, else
//              Android Studio's bundled one), the Android SDK (ANDROID_HOME /
//              ANDROID_SDK_ROOT / the usual folder) with platform 36, build
//              tools and accepted licences, keytool. Gradle comes with the
//              Android project (the wrapper downloads it on the first build).
//              Nothing is ever installed system-wide: missing pieces are
//              reported with what to install.
//   Pipeline   (npm install if needed) -> vite build -> cap add android (the
//              first time) -> version from studio.json -> cap sync android ->
//              gradlew assembleDebug / assembleRelease / bundleRelease ->
//              the artifact's path and size. Every line goes to onLine.
//   Signing    release builds get the key through Gradle's injected signing
//              properties, passed as environment variables
//              (ORG_GRADLE_PROJECT_android.injected.signing.*), so the
//              password is never on a command line or in a file in the
//              project. Keys are made with keytool only when you ask.
// No Electron here: the main process (appStudio.ts) supplies the key and
// password (kept encrypted in Evani.App's app data), the tests and the live
// script run it directly.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BuildArtifact, ShipPlan, StudioManifest, ToolCheck, ToolchainStatus } from '../shared/appStudio'
import { findNode, findNpmCli, installDesign, runCapacitor, runTool, toolEnv, viteBin, type RunResult } from './appStudioDev'

export const ANDROID_PLATFORM = 36 // Capacitor 8's compileSdk
export const MIN_JDK = 21
export const MIN_NODE: [number, number] = [20, 19]

const isWindows = process.platform === 'win32'
const exe = (name: string) => (isWindows ? `${name}.exe` : name)

function capture(file: string, args: string[], env?: Record<string, string>, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve) => {
    let out = ''
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      resolve('')
      return
    }
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout?.on('data', (d) => (out += d))
    child.stderr?.on('data', (d) => (out += d))
    child.on('error', () => resolve(out))
    child.on('close', () => {
      clearTimeout(timer)
      resolve(out)
    })
  })
}

// ---- Finding things ----

function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    const full = path.join(dir, exe(name))
    try {
      if (fs.statSync(full).isFile()) return full
    } catch {
      // not here
    }
  }
  return null
}

const isDir = (p?: string) => {
  try {
    return !!p && fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

// A JDK home: JAVA_HOME, else the java on PATH, else Android Studio's bundled JBR.
export function findJavaHome(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates: string[] = []
  if (env.JAVA_HOME) candidates.push(env.JAVA_HOME)
  const java = onPath('java', env)
  if (java) candidates.push(path.dirname(path.dirname(fs.realpathSync.native(java))))
  if (isWindows) {
    for (const base of [env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]) {
      if (base) candidates.push(path.join(base, 'Android', 'Android Studio', 'jbr'))
    }
  } else if (process.platform === 'darwin') candidates.push('/Applications/Android Studio.app/Contents/jbr/Contents/Home')
  else candidates.push('/opt/android-studio/jbr', path.join(os.homedir(), 'android-studio', 'jbr'))
  return candidates.find((c) => fs.existsSync(path.join(c, 'bin', exe('java')))) ?? null
}

export function findAndroidHome(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT]
  if (isWindows && env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'Android', 'Sdk'))
  else if (process.platform === 'darwin') candidates.push(path.join(os.homedir(), 'Library', 'Android', 'sdk'))
  else candidates.push(path.join(os.homedir(), 'Android', 'Sdk'))
  return candidates.find((c) => isDir(c)) ?? null
}

export const parseJavaMajor = (versionText: string): number | null => {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(versionText)
  if (!m) return null
  const major = Number(m[1])
  return major === 1 ? Number(m[2]) : major // "1.8.0_x" is Java 8
}

const listDir = (p: string) => {
  try {
    return fs.readdirSync(p)
  } catch {
    return []
  }
}

// ---- The toolchain check ----

export async function checkToolchain(env: NodeJS.ProcessEnv = process.env): Promise<ToolchainStatus> {
  const checks: ToolCheck[] = []
  const node = findNode()
  const nodeVersion = node ? (await capture(node, ['-v'])).trim() : ''
  const nv = /^v(\d+)\.(\d+)/.exec(nodeVersion)
  const nodeOk = !!nv && (Number(nv[1]) > MIN_NODE[0] || (Number(nv[1]) === MIN_NODE[0] && Number(nv[2]) >= MIN_NODE[1]))
  checks.push({
    id: 'node',
    label: 'Node.js',
    ok: nodeOk,
    ...(nodeVersion ? { found: nodeVersion } : {}),
    ...(nodeOk ? {} : { fix: 'Install Node.js 22 LTS (or newer) from nodejs.org.' })
  })
  const npm = findNpmCli(node)
  const npmVersion = node && npm ? (await capture(node, [npm, '-v'])).trim() : ''
  checks.push({ id: 'npm', label: 'npm', ok: !!npmVersion, ...(npmVersion ? { found: npmVersion } : {}), ...(npmVersion ? {} : { fix: 'npm comes with Node.js: reinstall Node.js from nodejs.org.' }) })

  const javaHome = findJavaHome(env)
  const javaText = javaHome ? await capture(path.join(javaHome, 'bin', exe('java')), ['-version']) : ''
  const major = parseJavaMajor(javaText)
  const jdkOk = !!major && major >= MIN_JDK
  checks.push({
    id: 'jdk',
    label: `Java (JDK ${MIN_JDK})`,
    ok: jdkOk,
    ...(javaHome ? { found: `${major ? `JDK ${major}` : 'unknown version'} (${javaHome})` } : {}),
    ...(jdkOk ? {} : { fix: `Install JDK ${MIN_JDK} (e.g. Eclipse Temurin 21 from adoptium.net, or Android Studio, which includes one) and set JAVA_HOME to it.` })
  })
  const keytool = javaHome ? path.join(javaHome, 'bin', exe('keytool')) : null
  checks.push({ id: 'keytool', label: 'keytool (for signing keys)', ok: !!keytool && fs.existsSync(keytool), ...(keytool && fs.existsSync(keytool) ? { found: keytool } : { fix: 'keytool comes with the JDK.' }) })

  const sdk = findAndroidHome(env)
  checks.push({
    id: 'sdk',
    label: 'Android SDK',
    ok: !!sdk,
    ...(sdk ? { found: sdk } : { fix: 'Install Android Studio (developer.android.com/studio), open it once to download the SDK, then set ANDROID_HOME to the SDK folder.' })
  })
  if (sdk) {
    const platforms = listDir(path.join(sdk, 'platforms'))
    const hasPlatform = platforms.some((p) => new RegExp(`^android-${ANDROID_PLATFORM}(\\.|$)`).test(p))
    checks.push({
      id: 'platform',
      label: `Android ${ANDROID_PLATFORM} platform`,
      ok: hasPlatform,
      ...(platforms.length ? { found: platforms.join(', ') } : {}),
      ...(hasPlatform ? {} : { fix: `In Android Studio's SDK Manager, install "Android API ${ANDROID_PLATFORM}" (or run: sdkmanager "platforms;android-${ANDROID_PLATFORM}").` })
    })
    const buildTools = listDir(path.join(sdk, 'build-tools'))
    checks.push({
      id: 'buildTools',
      label: 'Android build tools',
      ok: buildTools.length > 0,
      ...(buildTools.length ? { found: buildTools.join(', ') } : { fix: `Install "Android SDK Build-Tools" in Android Studio's SDK Manager (or run: sdkmanager "build-tools;${ANDROID_PLATFORM}.0.0").` })
    })
    const adb = fs.existsSync(path.join(sdk, 'platform-tools', exe('adb')))
    checks.push({ id: 'platformTools', label: 'Platform tools (adb, to install on a phone)', ok: adb, optional: true, ...(adb ? { found: 'adb' } : { fix: 'Install "Android SDK Platform-Tools" in the SDK Manager.' }) })
    const licences = fs.existsSync(path.join(sdk, 'licenses', 'android-sdk-license'))
    checks.push({
      id: 'licenses',
      label: 'Android SDK licences accepted',
      ok: licences,
      ...(licences ? {} : { fix: 'Accept the licences once: open Android Studio’s SDK Manager, or run "sdkmanager --licenses" and answer y.' })
    })
  }
  const dists = path.join(env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle'), 'wrapper', 'dists')
  const cached = listDir(dists).filter((d) => isDir(path.join(dists, d)))
  checks.push({ id: 'gradle', label: 'Gradle', ok: true, optional: true, found: cached.length ? cached.join(', ') : 'downloaded automatically on the first build (needs internet, about 150 MB)' })

  return {
    ok: checks.every((c) => c.ok || c.optional),
    checks,
    ...(javaHome ? { javaHome } : {}),
    ...(sdk ? { androidHome: sdk } : {}),
    checkedAt: Date.now()
  }
}

// ---- Signing keys ----

export interface SigningKey {
  file: string
  alias: string
  password: string // store and key password (PKCS12 keeps one)
}

// Make an upload key with keytool (PKCS12, RSA 2048, ~27 years). The password
// goes through an environment variable, never the command line.
export async function createKeystore(o: { javaHome: string; file: string; alias: string; password: string; name: string }): Promise<void> {
  if (fs.existsSync(o.file)) throw new Error('A signing key already exists there.')
  if (o.password.length < 12) throw new Error('The password is too short.')
  fs.mkdirSync(path.dirname(o.file), { recursive: true })
  const keytool = path.join(o.javaHome, 'bin', exe('keytool'))
  const dname = `CN=${o.name.replace(/[,=+<>#;"\\]/g, ' ').trim() || 'App'}, O=Evani.App App Studio`
  const r = await runTool(
    keytool,
    ['-genkeypair', '-noprompt', '-keystore', o.file, '-storetype', 'PKCS12', '-alias', o.alias, '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-storepass:env', 'VD_KEY_PASS', '-keypass:env', 'VD_KEY_PASS', '-dname', dname],
    { cwd: path.dirname(o.file), env: { ...toolEnv(), VD_KEY_PASS: o.password }, timeoutMs: 60_000 }
  )
  if (r.code !== 0 || !fs.existsSync(o.file)) throw new Error(`keytool couldn’t make the key: ${r.output.trim().split('\n').slice(-2).join(' ')}`)
}

// Gradle's injected signing properties, as environment variables (not on the command line).
export function signingEnv(key: SigningKey): Record<string, string> {
  return {
    'ORG_GRADLE_PROJECT_android.injected.signing.store.file': key.file,
    'ORG_GRADLE_PROJECT_android.injected.signing.store.password': key.password,
    'ORG_GRADLE_PROJECT_android.injected.signing.key.alias': key.alias,
    'ORG_GRADLE_PROJECT_android.injected.signing.key.password': key.password
  }
}

// ---- The pipeline ----

export interface ShipStep {
  id: 'install' | 'web' | 'add' | 'version' | 'sync' | 'gradle'
  label: string
}

export function shipSteps(plan: ShipPlan, o: { installed: boolean; androidAdded: boolean }): ShipStep[] {
  return [
    ...(o.installed ? [] : [{ id: 'install' as const, label: 'Install the app’s building blocks' }]),
    { id: 'web', label: 'Build the web part of the app' },
    ...(o.androidAdded ? [] : [{ id: 'add' as const, label: 'Add the Android project' }]),
    { id: 'version', label: 'Set the version' },
    { id: 'sync', label: 'Copy the app into the Android project' },
    { id: 'gradle', label: plan.kind === 'release-aab' ? 'Build the signed Play bundle' : plan.kind === 'release-apk' ? 'Build the signed APK' : 'Build the test APK' }
  ]
}

// Where Gradle puts each kind of build.
export function artifactPath(root: string, plan: ShipPlan, signed: boolean): string {
  const out = path.join(root, 'android', 'app', 'build', 'outputs')
  if (plan.kind === 'release-aab') return path.join(out, 'bundle', 'release', 'app-release.aab')
  if (plan.kind === 'release-apk') return path.join(out, 'apk', 'release', signed ? 'app-release.apk' : 'app-release-unsigned.apk')
  return path.join(out, 'apk', 'debug', 'app-debug.apk')
}

// Set versionCode and versionName in the Android project from studio.json.
export function applyVersion(root: string, manifest: Pick<StudioManifest, 'version' | 'versionCode'>): boolean {
  const file = path.join(root, 'android', 'app', 'build.gradle')
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return false
  }
  const next = text
    .replace(/versionCode\s+\d+/, `versionCode ${Math.max(1, Math.floor(manifest.versionCode))}`)
    .replace(/versionName\s+"[^"]*"/, `versionName "${manifest.version.replace(/"/g, '')}"`)
  if (next !== text) fs.writeFileSync(file, next)
  return true
}

export interface ShipRun {
  root: string
  plan: ShipPlan
  manifest: StudioManifest
  javaHome: string
  androidHome: string
  key?: SigningKey
  signal?: AbortSignal
  onStep?: (index: number, step: ShipStep) => void
  onLine?: (line: string) => void
}

export type ShipResult =
  | { ok: true; artifact: BuildArtifact; ms: number }
  | { ok: false; step: ShipStep; output: string; cancelled: boolean; ms: number }

export async function runShip(o: ShipRun): Promise<ShipResult> {
  const started = Date.now()
  const installed = fs.existsSync(viteBin(o.root))
  const androidAdded = fs.existsSync(path.join(o.root, 'android', 'app', 'build.gradle'))
  const steps = shipSteps(o.plan, { installed, androidAdded })
  if (o.plan.signed && !o.key) throw new Error('This build has to be signed, and there is no signing key yet.')
  const node = findNode()
  if (!node) throw new Error('Node.js wasn’t found. Install it from nodejs.org.')
  const javaEnv = { JAVA_HOME: o.javaHome, ANDROID_HOME: o.androidHome, ANDROID_SDK_ROOT: o.androidHome }
  const line = (l: string) => o.onLine?.(l)

  for (const [index, step] of steps.entries()) {
    o.onStep?.(index, step)
    if (o.signal?.aborted) return { ok: false, step, output: '', cancelled: true, ms: Date.now() - started }
    line(`▸ ${step.label}`)
    let r: RunResult | null = null
    const base = { signal: o.signal, onLine: line }
    switch (step.id) {
      case 'install':
        r = await installDesign(o.root, base)
        break
      case 'web':
        r = await runTool(node, [viteBin(o.root), 'build'], { ...base, cwd: o.root, env: toolEnv({ FORCE_COLOR: '0' }, 'production'), timeoutMs: 5 * 60_000 })
        break
      case 'add':
        r = await runCapacitor(o.root, ['add', 'android'], { ...base, env: toolEnv(javaEnv, 'production'), timeoutMs: 5 * 60_000 })
        break
      case 'version':
        if (!applyVersion(o.root, o.manifest)) line('(no version line found in android/app/build.gradle; left as it is)')
        else line(`Version ${o.manifest.version} (code ${o.manifest.versionCode})`)
        continue
      case 'sync':
        r = await runCapacitor(o.root, ['sync', 'android'], { ...base, env: toolEnv(javaEnv, 'production'), timeoutMs: 5 * 60_000 })
        break
      case 'gradle': {
        const dir = path.join(o.root, 'android')
        const env = toolEnv({ ...javaEnv, ...(o.plan.signed && o.key ? signingEnv(o.key) : {}) })
        const args = [o.plan.task, '--no-daemon', '--console=plain', '--warning-mode=none']
        // The full path: cmd.exe may not look in the current folder (NoDefaultCurrentDirectoryInExePath).
        if (isWindows) r = await runTool(path.join(dir, 'gradlew.bat'), args, { ...base, cwd: dir, env, shell: true, timeoutMs: 30 * 60_000 })
        else {
          try {
            fs.chmodSync(path.join(dir, 'gradlew'), 0o755)
          } catch {
            // left as it is
          }
          r = await runTool(path.join(dir, 'gradlew'), args, { ...base, cwd: dir, env, timeoutMs: 30 * 60_000 })
        }
        break
      }
    }
    if (r && (r.code !== 0 || r.cancelled || r.timedOut)) {
      return { ok: false, step, output: r.timedOut ? `${r.output}\nThe step took too long and was stopped.` : r.output, cancelled: r.cancelled, ms: Date.now() - started }
    }
  }
  const file = artifactPath(o.root, o.plan, !!o.key)
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    return { ok: false, step: steps[steps.length - 1], output: `The build finished but ${path.basename(file)} wasn’t where it should be (${file}).`, cancelled: false, ms: Date.now() - started }
  }
  return { ok: true, artifact: { kind: o.plan.kind, path: file, size, signed: o.plan.signed }, ms: Date.now() - started }
}
