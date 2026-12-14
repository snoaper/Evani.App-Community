# quest-dev, copied in unchanged

This folder is a copy of part of **quest-dev** by Myers Carpenter, kept exactly as published. Evani.App's own code
around it is `src/main/questRunner.mjs` (the adapter), `src/main/questAdbPolicy.mjs` (what may be sent to a headset)
and `src/main/questCore.ts`. Nothing in this folder is edited: `tests/questDevices.test.mjs` checks every file below
against its checksum.

- Project: quest-dev (myers/quest-dev), https://github.com/myers/quest-dev
- Licence: MIT
- Version: 2.5.3 (the npm package `@myerscarpenter/quest-dev@2.5.3`)
- Git tag and commit: `v2.5.3`, `7958ebf8a11674522e0f00a75c5f14138efeaf06` (18 October 2026, "chore: release 2.5.3")
- Package file: https://registry.npmjs.org/@myerscarpenter/quest-dev/-/quest-dev-2.5.3.tgz
  - sha1 `a226ead4e33d7ec4f115900fbbcb60c631277599`
  - integrity `sha512-7ggAUo0no6xhvVNsbi71KtqygMJFUfU1Yz5ADq+QpxgoPfwgsP9nhmd26bEgRkX3YZhl5vbsbZDLS9SGeLPq3Q==`
- Taken on 13 November 2026, from the package file (its `build/` folder is the project's own compiled output; the git
  repository holds only the TypeScript it is built from).

## The licence

quest-dev says it is MIT in two places, both copied here unchanged: `package.json` (`"license": "MIT"`) and the last
section of `README.md`. The project ships **no LICENSE file**, in its repository or in its package, so there is none to
keep beside this copy; those two files are its licence statement. The author named in `package.json` is
Myers Carpenter. The MIT terms apply to these files: they may be used, copied, changed and shared, provided the
copyright and permission notice stay with them, and they come with no warranty.

## The files

Only what Evani.App uses, and what those files load. Each `.d.ts` is the type description the package ships beside
its `.js`.

| File | sha256 |
| --- | --- |
| `README.md` | `81682bbad991679535eacd1de7b0cb7d9918eb224951efc5333bb927711b595e` |
| `build/commands/screenshot.d.ts` | `807a49507d1996bf1a5b3942fd1cb5c8411fac3e6abcc3225f103c0ea22b4c7a` |
| `build/commands/screenshot.js` | `745d03a0ec0d843db7c6619e57b6b56004d641591ac7f25e403c2f2561585a9d` |
| `build/utils/adb.d.ts` | `8da6cefa5042fb97d2319c1ddf415e69f3991b41f9f03a9745057b7185d01341` |
| `build/utils/adb.js` | `258479c79b91677e43ead9d2e64d85e2a3cc1e44b8cff5e1b88646c122effb7f` |
| `build/utils/device-id.d.ts` | `02abe8d8e3d6ab0c5f9e54dad77b2accc836dc4708b4ff04073609982d0e0acd` |
| `build/utils/device-id.js` | `25dde7f070ba633c581b3a2eb57e7231b1cf5fbd39bee839ab906f3c17c287e4` |
| `build/utils/exec.d.ts` | `d9e949645a95d3622bf4a99f50bad126e46bc6fdaf83c215abe876dff81a4560` |
| `build/utils/exec.js` | `81ed8d750a4fc825e57ba5a400ad7207c7afa8e9596eb15282442ea620724eda` |
| `build/utils/filename.d.ts` | `5da0379d69cb2846bcf13c4be82453a7187ac7e164f76d9010e3de76bebb72b9` |
| `build/utils/filename.js` | `21654c0bcec606db74dfc2c4e177d831c3120df1e758fa8d6c32a1dadc21942f` |
| `build/utils/jpeg-comment.d.ts` | `1d8750d9a11bdfb10a70546e17e964911abe0fe9d2445bd1c0165010586db84f` |
| `build/utils/jpeg-comment.js` | `699aca5a0464cfe62ba24771ba71d567ce81ad9c89357ed4a974cdaf0d76c545` |
| `build/utils/verbose.d.ts` | `1903a2443c5da4c391815636cfb06bca52a99817a4f92d3303e78e203fd5d00c` |
| `build/utils/verbose.js` | `c1f31a6c133876cdc83dd2cba5106aa92aa4fb87cc22e3fe86e859d0239dc0e3` |
| `package.json` | `31fe72dfa2396a121072e9cb8fec272672d5039f49cf340c8e38c20ad0ae6f1a` |

Its one outside dependency in these files is `which` (looking adb up on PATH). Nothing was installed for it: the
`which` 2.0.2 (ISC) that Evani.App already ships is used; quest-dev asks for 4.x, and only `which.sync`, which both have,
is called.

## Not copied

The rest of quest-dev is not here and not used: its command line (`index.js`), the stay-awake command and
`quest-protections.js` (they change the headset's guardian, dialogs, auto-sleep and proximity sensor through Meta's test
settings and need the Store PIN), casting and its daemon (a local web server, and an Android package it copies out of
Meta Quest Developer Hub and installs on the headset), logcat capture, device aliases and settings files in the home
folder, and the `cdp-cli` tab steps of `open` (an extra program).

## What reading it found

- No telemetry and no internet calls. Its only network use is to its own daemon on 127.0.0.1 (not copied).
- It is a command-line tool: on a failure it calls `process.exit(1)`, it prints to the console, and it starts `adb` from
  PATH without hiding the window. So Evani.App never loads it into its own process: the adapter runs it in a small
  hidden process per request, turns "exit" into a plain result, and starts adb itself (the one Evani.App uses, hidden).
- `checkADBDevices` and `ensureAdbHealthy` can restart the adb server (`adb kill-server`), which would cut off every
  other device; `waitForPanelComposited` can relaunch an app with `monkey`. The adapter refuses both, and every other
  command outside reading, the preview link, opening the one page and the headset's own screenshot.
- `launchBrowser` passes the address to the headset's shell unquoted, so an address with `&` or `;` would be cut or run
  as a command there. The adapter quotes it first.
- `open` has no clean-up of its `adb reverse`. Evani.App removes the reverse (and the browser's debugging link) itself
  when the headset is given back.
- `screenshotCommand` deletes the picture it just took from the headset after copying it (only that file).
- `checkQuestAwake` treats an adb that fails as "awake"; the adapter reads the battery first and reports "not known"
  when adb can't be reached.
