// Evani Remote's phone page (src/renderer/remote.html, docs/remote.md): its own
// Vite build, shared by electron.vite.config.ts (built right after the window's
// page, in the same process) and rust-shell/scripts/appBuild.mjs (Restart &
// update's parallel build: in a process of its own, at the same time as the
// window's page, into a folder of its own that is merged in afterwards).
// Plain JS with no package imports: the caller passes Vite's build and the
// React plugin, so both paths use the same packages as the window's build.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { MODULES_FILE } from './buildFingerprint.mjs'

export const ANDROID_APP_FILES = ['evani-remote.apk', 'evani-remote.json']
export const PHONECAM_FILES = ['evani-phonecam.jar', 'evani-phonecam.json']

// The project's own source files a bundle was made from (not packages).
export function sourceFiles(output, files, root = resolve('.')) {
  for (const item of Object.values(output)) {
    if (item.type !== 'chunk') continue
    for (const id of Object.keys(item.modules)) {
      if (id.startsWith('\0')) continue
      const rel = relative(root, id.split('?')[0]).replace(/\\/g, '/')
      if (!rel || rel.startsWith('..') || /^[a-zA-Z]:/.test(rel) || rel.includes('node_modules/')) continue
      files.add(rel)
    }
  }
}

// Builds the page into `outDir` (the window page's folder, or a folder of its
// own), copies the Android app beside it, and returns its source files.
export async function buildRemotePage({ viteBuild, react, root, mode, outDir, sourcemap }) {
  const files = new Set()
  await viteBuild({
    configFile: false,
    envFile: false,
    root,
    base: './',
    mode,
    logLevel: 'warn',
    plugins: [
      react(),
      {
        name: 'evani-remote-module-list',
        generateBundle(_options, output) {
          sourceFiles(output, files)
        }
      }
    ],
    build: { outDir, emptyOutDir: false, sourcemap, manifest: true, rollupOptions: { input: { remote: resolve(root, 'remote.html') } } }
  })
  // The Evani Remote Android app (android/remote/build.mjs), served to phones beside the page.
  for (const f of ANDROID_APP_FILES) {
    const src = resolve(root, '..', '..', 'resources', 'android', f)
    if (!existsSync(src)) continue
    mkdirSync(join(outDir, 'android'), { recursive: true })
    copyFileSync(src, join(outDir, 'android', f))
    files.add(`resources/android/${f}`)
  }
  // The phone camera server (android/phonecam/build.mjs) for the Live Stream tab (src/main/phoneCam.ts):
  // copied beside it for the PC's own use only, so it stays out of the list phones are served from.
  for (const f of PHONECAM_FILES) {
    const src = resolve(root, '..', '..', 'resources', 'android', f)
    if (!existsSync(src)) continue
    mkdirSync(join(outDir, 'android'), { recursive: true })
    copyFileSync(src, join(outDir, 'android', f))
  }
  return files
}

// The page's source files join the window's list (out/renderer/vibedeck-modules.json).
export function addToModuleList(rendererOut, files) {
  const listFile = join(rendererOut, MODULES_FILE)
  const list = JSON.parse(readFileSync(listFile, 'utf8'))
  list.files = [...new Set([...list.files, ...files])].sort()
  writeFileSync(listFile, JSON.stringify(list, null, 1))
}
