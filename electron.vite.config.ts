import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import { build as viteBuild, type Plugin, type ResolvedConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { MODULES_FILE } from './scripts/buildFingerprint.mjs'
import { addToModuleList, buildRemotePage, sourceFiles } from './scripts/remotePage.mjs'
import { checkDesktopChunks, desktopModules } from './scripts/desktopChunks'

// electron-vite builds three bundles from src/:
//   main     -> out/main     (Node side: terminals, git, files, settings;
//                             browserHost.js: the Browser tab's pages in a
//                             process of their own, started by index.js)
//   preload  -> out/preload  (index.js: the small bridge exposed as window.api;
//                             browserGuest.js: the Browser tab's web page preload,
//                             which shares no code with index.js; evaniSiteGuest.js:
//                             the Website tab's page bridge, likewise)
//   renderer -> out/renderer (the React UI)
// Dependencies listed in package.json "dependencies" stay external to the
// main bundle, which is what native modules like node-pty need.
//
// Each bundle also lists the source files it was made from
// (out/<bundle>/vibedeck-modules.json), so Evani.App can tell which part of it a
// change touches: changes that only the window's bundle uses are applied
// without pausing any work (src/shared/updateKind.ts, src/main/liveUpdate.ts).
function moduleList(bundle: 'main' | 'preload' | 'renderer'): Plugin {
  const root = resolve('.')
  // Shared with the builds made inside this one (main's `?modulePath` imports,
  // e.g. the speech process): their files belong to this bundle too.
  const files = new Set<string>()
  return {
    name: 'vibedeck-module-list',
    apply: 'build',
    generateBundle(_options, output) {
      const entry = Object.values(output).some((item) => item.type === 'chunk' && item.isEntry && item.name === 'index')
      sourceFiles(output, files, root)
      // Only the bundle itself writes the list (not a build inside it).
      if (!entry) return
      this.emitFile({ type: 'asset', fileName: MODULES_FILE, source: JSON.stringify({ version: 1, bundle, files: [...files].sort() }, null, 1) })
      files.clear()
    }
  }
}

// Release builds (EVANI_SOURCEMAPS=1): source maps for crash reports, written
// next to the bundles without the comment that points at them ('hidden'), then
// moved out by scripts/sourcemaps-keep.mjs so they never ship. Other builds
// (Restart & update, checks) make none.
const sourcemap = process.env.EVANI_SOURCEMAPS === '1' ? ('hidden' as const) : false

// Each additional require() is a synchronous file open on the startup path.
// Keep workers isolated even if they later gain another dynamic dependency.
let hostOnly = new Set<string>()
const hostModules: Plugin = {
  name: 'evani-desktop-modules',
  apply: 'build',
  buildEnd(error) {
    if (error) return
    const modules = desktopModules(this.getModuleIds(), id => this.getModuleInfo(id))
    if (modules.size) hostOnly = modules
  },
  generateBundle(_options, output) {
    checkDesktopChunks(Object.values(output).flatMap(item => item.type === 'chunk' ? [item] : []))
  }
}

export default defineConfig({
  main: {
    plugins: [moduleList('main'), hostModules],
    build: {
      sourcemap,
      rolldownOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          browserHost: resolve('src/main/browserHost.ts'),
          // Project sync's reader: file content is read in a process of its own (src/main/syncReaderCore.ts).
          syncReader: resolve('src/main/syncReader.ts'),
          // Evani.Map: a project's knowledge graph is read and asked in a process of its own (src/main/evaniMapClientCore.ts).
          evaniMapProcess: resolve('src/main/evaniMapProcess.ts'),
          // Evani.Link's picture lane: the watched PC's pictures on a thread of their own (src/main/linkLaneCore.ts).
          linkLane: resolve('src/main/linkLane.ts'),
          commonsLedgerReplay: resolve('src/main/commonsLedgerReplay.ts'),
          previewWorker: resolve('src/main/previewWorker.ts'),
          // Shred project: a confirmed shred's file work runs on a thread of its own (src/main/shredJobCore.ts, SAFE-50).
          shredWorker: resolve('src/main/shredWorker.ts'),
          // The open project's file watch: the system's changes are sorted on a thread of their own (src/main/files.ts).
          filesWatchWorker: resolve('src/main/filesWatchWorker.ts'),
          pluginsScanWorker: resolve('src/main/pluginsScanWorker.ts')
        },
        // Shared pieces sit next to index.js, not in a chunks/ folder below it:
        // main's code finds its files from its own folder (__dirname:
        // ../preload/index.js, browserHost.js, vibedeck-build.json), and
        // Rolldown (Vite 8) moves much of that code into shared pieces, which
        // in chunks/ would look one folder too deep.
        output: {
          chunkFileNames: '[name]-[hash].js',
          codeSplitting: { groups: [{ name: 'desktop-host', test: id => hostOnly.has(id), includeDependenciesRecursively: false }] }
        }
      }
    }
  },
  preload: {
    plugins: [moduleList('preload')],
    build: {
      sourcemap,
      rolldownOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          browserGuest: resolve('src/preload/browserGuest.ts'),
          evaniSiteGuest: resolve('src/preload/evaniSiteGuest.ts')
        }
      }
    }
  },
  renderer: {
    plugins: [react(), moduleList('renderer'), remotePage()],
    build: {
      sourcemap,
      minify: true,
      cssMinify: false,
      // Group the desktop entry's static dependencies. Otherwise every
      // overlap with a lazy panel creates another file to open at startup.
      rolldownOptions: {
        output: {
          codeSplitting: { groups: [{ name: 'desktop', test: /[\\/]renderer[\\/]src[\\/]main\.tsx$/ }] }
        }
      }
    }
  }
})

// Evani Remote's phone page (src/renderer/remote.html, docs/remote.md), built
// on its own right after the window's page, into the same folder. On its own so
// the window's page is built exactly as before (its chunks and the order of its
// style sheets); the phone page gets its own copies of the views it reuses.
// Its manifest (.vite/manifest.json) tells the PC's server (src/main/remoteServer.ts)
// which files the page needs: it serves those and nothing else (plus the
// Android app, copied into android/ next to it). Its source files
// join the window's list (moduleList). If it can't be built, the window's page
// still is (the phone page is a paid extra, off by default): the error is shown.
// The build itself is in scripts/remotePage.mjs. Restart & update's parallel
// build (rust-shell/scripts/appBuild.mjs, EVANI_REMOTE_PAGE=separate) builds it
// in a process of its own at the same time as the window's page, the same way.
function remotePage(): Plugin {
  let config: ResolvedConfig
  let wrote = false
  return {
    name: 'evani-remote-page',
    apply: 'build',
    configResolved(c) {
      config = c
    },
    writeBundle() {
      wrote = true
    },
    async closeBundle() {
      if (!wrote) return
      wrote = false
      if (process.env.EVANI_REMOTE_PAGE === 'separate') return
      const outDir = config.build.outDir
      try {
        const files = await buildRemotePage({ viteBuild, react, root: config.root, mode: config.mode, outDir, sourcemap })
        addToModuleList(outDir, files)
      } catch (e) {
        config.logger.error(`Evani Remote's phone page wasn't built (the window's page was): ${(e as Error).message}`)
      }
    }
  }
}
