# Third-party notices

Evani.App uses the software below. It is not bundled with Evani.App: it is
downloaded on your request, checked, and kept in Evani.App's own folder.

## iroh and its Node binding (Evani.Collaborate, Labs)

- What it does in Evani.App: Evani.Collaborate's internet connection. The official Node binding
  `@number0/iroh` 1.2.0 (and its Windows build `@number0/iroh-win32-x64-msvc`) runs in a helper
  process of its own (`src/main/collab/net/`): direct peer-to-peer QUIC between PCs, sealed end to end,
  with a relay only as the fallback. The binding is installed with the app's npm packages; its native
  file contains iroh and the Rust crates iroh builds on (rustls with ring, noq, tokio and others).
- Sources: https://github.com/n0-computer/iroh-ffi (the binding), https://github.com/n0-computer/iroh
  (iroh and iroh-relay, whose official relay server runs on Evani's relay box: relay/iroh/README.md).
- Licence: MIT OR Apache-2.0 (n0, inc. and the iroh contributors); the crates inside the native file keep
  their own permissive licences (MIT, Apache-2.0, ISC and BSD-style, plus ring's OpenSSL-derived terms).
  No iroh code is copied into Evani.App's own source; `relay/iroh/test-binding/` is the binding's own
  source with one added switch, used only by the tests, under the same licence.

## VS Code pty host (design adapted, no code): helpers that keep running through restarts

- What it does in Evani.App: the helper host (`src/main/helper-host/host.mjs`, docs/helpers-survive-restarts.md) follows
  its lifecycle: a separate process owns each session; a window attaches and detaches; sessions nobody is attached to
  are kept on a grace timer; a new window lists them, attaches again and gets what it missed replayed, with
  acknowledged data; saved state lets them be picked back up if the host dies.
- Credit: VS Code pty host (ptyService.ts), https://github.com/microsoft/vscode/blob/main/src/vs/platform/terminal/node/ptyService.ts, MIT licence
- Licence: MIT, Copyright (c) Microsoft Corporation. No VS Code code is copied: the host is written for helper sessions
  (engine event streams, not terminal bytes).

## minisign-verify and minisign: signed updates of the built-in tabs

- What it does in Evani.App: the Rust shell checks that an over-the-air update of a built-in tab (Evani.commons) was signed
  with the owner's key before anything of it is downloaded (`rust-shell/shell/src/tab_sign.rs`, docs/tab-bundle-updates.md).
  The crate is a dependency (the same version tauri-plugin-updater already uses); the owner's offline signing tool writes
  minisign's formats with Node's own crypto (`scripts/tabBundleSignCore.mjs`); no minisign code is copied.
- Credit: minisign-verify (https://github.com/jedisct1/rust-minisign-verify), MIT; minisign (https://github.com/jedisct1/minisign), ISC
- Licence: minisign-verify is MIT, Copyright (c) 2019-2025 Frank Denis (its LICENSE ships with the crate's notices in the
  app's generated licence list); minisign is ISC, Copyright (c) Frank Denis.
- Approach also borrowed (no code): the Expo Updates protocol (https://docs.expo.dev/technical-specs/expo-updates-1/; Expo's
  client code is MIT), Tauri's updater, The Update Framework's rising version, Capgo's ready-or-roll-back check (idea only, MPL-2.0).

## pytest (idea only, no code)

- What it does in Evani.App: the `.evani/` folder in each project ignores itself in git with its own
  `.gitignore` of `*` and carries a `CACHEDIR.TAG`, the way pytest's `.pytest_cache` does
  (`src/main/evaniDirCore.ts`).
- Source: https://github.com/pytest-dev/pytest (`src/_pytest/cacheprovider.py`)
- Licence: MIT, Copyright (c) 2004 Holger Krekel and others. No pytest code is copied; the
  `CACHEDIR.TAG` format is the public specification at https://bford.info/cachedir/.

## OpenAI Codex source and c2c_img (ideas only, no code): ChatGPT pictures in threads

- What it does in Evani.App: pictures ChatGPT makes in a thread are caught, copied into the project's
  `generated-images/` and shown in the thread; Claude threads can ask for one with `generate_image`
  (`src/shared/generatedImages.ts`, `src/main/generatedImagesCore.ts`, `src/main/generateImageCore.ts`).
- OpenAI Codex source: built-in image tool and the app-server item, https://github.com/openai/codex,
  Apache-2.0 licence (Copyright OpenAI). Used: the `imageGeneration` item's field names (`savedPath`,
  `revisedPrompt`, `failure`) and the `generated_images/<thread>/<call>.png` folder layout. No Codex code
  is copied.
- c2c_img, https://github.com/actionow-ai/c2c_img, MIT licence. Used as ideas only: the two-engine design
  (app-server first, `codex exec` plus a folder check second), switching the other tools off for a one-shot
  picture call, and taking the file out of the Codex home (Evani.App copies it, leaving Codex's original in
  place). No c2c_img code is copied.

## OpenAI Codex imagegen skill: the soft-matte remover (code ported): EGM's magenta cut-outs

- Source: `remove_chroma_key.py` in Codex's `imagegen` skill, https://github.com/openai/codex
  (`codex-rs/skills/src/assets/samples/imagegen/scripts/`, read at commit 39c29c3b on 2026-11-19).
- Licence: Apache-2.0, Copyright 2025 OpenAI. Its LICENSE and the Codex NOTICE ship unchanged beside the port in
  `resources/asset-studio/egm/lib/codex-imagegen/`.
- Used: ported to JavaScript as `resources/asset-studio/egm/lib/matte.mjs` (the border key sample, soft matte, dominance
  alpha, spill clean-up, edge contract and feather), with Evani.App's own un-mix edge clean-up added; the skill's prompts
  and its image API script were read for ideas only.

## Evani.motion Audio: the CC0 sample pack, and the ideas it borrows (no code)

- What it does in Evani.App: Evani.motion Audio's sampler and loop player play a small bundled pack
  of recordings (`resources/motion-samples/`: upright piano, concert harp, marimba, glockenspiel and
  an acoustic percussion kit, plus a break made from that kit), built by
  `scripts/motion-song-pack.mjs`; the full credit list is `resources/motion-samples/CREDITS.md`.
  - Versilian Community Sample Library (VCSL), https://github.com/sgossner/VCSL (commit c1ea7bcc3c),
    by Sam Gossner and contributors: CC0 1.0 Universal (public domain dedication; no attribution is
    required, and it is given here). Only CC0 or CC-BY recordings may join the pack: never NC, SA,
    Sampling Plus or anything without a stated licence.
- Ideas only, no code copied (checked 27 Nov 2026): the song builder's names follow Tone.js
  (https://github.com/Tonejs/Tone.js, MIT; Tone.js is not used); the pattern strings' `*`, `[]`,
  `~` and `<>` follow Strudel/Tidal's mini-notation (https://codeberg.org/uzu/strudel, AGPL-3.0:
  ideas only, our own parser); the live decks' look-ahead scheduling follows
  https://web.dev/articles/audio-scheduling; the time-stretch and key-shift kernels are our own,
  written from the published approach of Signalsmith Stretch
  (https://github.com/Signalsmith-Audio/signalsmith-stretch, MIT; not used or copied).

## synaesthesia, LoFi Engine and Scribbletune (ideas only, no code)

- What it does in Evani.App: the Motion tab's built-in music makes a different variant per video in
  the order these generative-music projects use (key, mode, chord progression, bass, melody, drums,
  tempo, swing), with chords picked from a weighted "which chord may follow" table
  (`src/shared/motionAudio.ts` `musicVariant`). The table's weights, the patterns and the synth are
  our own; no code from these projects is copied, and Tone.js is not used.
- Sources and licences (checked 24 Oct 2026):
  - synaesthesia, https://github.com/wheelibin/synaesthesia: MIT, Copyright (c) 2018 wheelibin.
  - LoFi Engine, https://github.com/meel-hd/lofi-engine: MIT.
  - Scribbletune, https://github.com/scribbletune/scribbletune: MIT.

## Evani.Dev engine (downloaded by itself when this PC has no engine)

- What it does in Evani.App: the game engine behind the Evani.dev tab. On a PC with no engine of its own,
  Evani.App downloads its latest public release from GitHub, checks every file against the release's
  file list, and keeps it in its own data folder (`evani-dev\source`); newer releases are looked for at
  most once a day (`src/main/engineSourceCore.ts`, `docs/evani-engine-from-github.md`).
- Source: https://github.com/snoaper/Evani-Dev, by @Snoaper. Licence: MIT; its `LICENSE` and
  `THIRD_PARTY_NOTICES.md` are kept with the downloaded copy.

## ACE-Step 1.5 (optional add-on, downloaded only when you press Install)

- What it does in Evani.App: "Make a custom track" in the Motion tab's Music box makes a track for one
  video on this PC's graphics card (`src/main/motionMusicGenCore.ts`). Nothing is downloaded until you
  press Install; it is then kept in Evani.App's own data folder (`tools/ace-step-1.5`).
- Source: https://github.com/ace-step/ACE-Step-1.5. Code licence: MIT. Its makers don't say whether the
  music it makes may be used commercially, so Evani.App says plainly that the rights to use generated
  tracks aren't confirmed. The installer also fetches uv (https://github.com/astral-sh/uv, MIT or
  Apache-2.0) when it isn't on this PC.
- MusicGen / AudioCraft (Meta) is not used: its model weights are CC-BY-NC (non-commercial). Only the
  general shape of a text-to-music prompt (genre, mood, instruments, tempo) informed ours.

## Cua Driver

- What it does in Evani.App: lets Claude use desktop apps in the background
  (Settings › Computer use › Desktop apps). Evani.App starts it as
  `cua-driver.exe mcp` and wraps it in its own approvals, Stop and log.
- Version: 0.34.0 (release tag `cua-driver-rs-v0.34.0`), pinned in
  `src/main/cuaDriverSetupCore.ts`.
- Source: https://github.com/trycua/cua (`libs/cua-driver`)
- Licence: MIT

```
MIT License

Copyright (c) 2025 Cua AI, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Evani.App does not use Cua's separately licensed `cua-perception` extension.

## Libraries for the locked-down artifact viewer

- What they do in Evani.App: web pages and React components a model writes
  open in a locked-down viewer (`src/main/artifactViewer*.ts`). These
  libraries come with Evani.App's own files; the first time a component needs
  one, esbuild bundles it into Evani.App's data folder (`artifact-vendor`), and
  it is served only to that viewer, never from the internet.
- Licences (full texts in each package's `LICENSE` file in `node_modules`):
  - recharts 3.10.1: MIT, Copyright (c) 2015-present recharts
  - lucide-react 1.54.0: ISC, Copyright (c) 2026 Lucide Icons and Contributors
    (some icons from Feather: MIT, Copyright (c) 2013-present Cole Bemis)
  - @tailwindcss/browser 4.3.3: MIT, Copyright (c) Tailwind Labs, Inc.
  - three 0.186.1: MIT, Copyright (c) 2010-2026 three.js authors
  - react and react-dom 19: MIT, Copyright (c) Meta Platforms, Inc. and affiliates
  - esbuild 0.25.12 (the bundler, via electron-vite): MIT, Copyright (c) 2020 Evan Wallace
- Ideas (not code) from claude-artifact-runner (MIT,
  https://github.com/claudio-silva/claude-artifact-runner): the set of
  libraries a component may import.

## FFmpeg (LGPL build)

- What it does in Evani.App: the Evani.Live Stream tab's streaming tool. It
  captures the chosen screen, window or game, encodes it (the PC's own NVIDIA,
  AMD or Intel encoder, else Windows' or OpenH264) and sends it to YouTube
  Live. Evani.App runs it as a separate program (`src/main/liveStream.ts`);
  it does not link to it or change it.
- Not bundled: downloaded only when you click Download in the tab, from
  BtbN's FFmpeg-Builds (https://github.com/BtbN/FFmpeg-Builds), the LGPL
  variant `ffmpeg-n9.0-latest-win64-lgpl-9.0.zip`, pinned in
  `src/main/liveStreamCore.ts`. Its SHA-256 is checked against the release's
  published list and the build is refused unless it says it is LGPL (never a
  GPL or non-free build: no x264). It is kept in
  `%APPDATA%\Evani.App\tools\ffmpeg-lgpl`.
- Version: FFmpeg 9.0 (release branch `n9.0`).
- Source: https://ffmpeg.org (https://git.ffmpeg.org/ffmpeg.git, tag `n9.0`);
  the build scripts: https://github.com/BtbN/FFmpeg-Builds (MIT).
- Licence: GNU Lesser General Public License, version 2.1 or later. The full
  text is the `LICENSE.txt` in the downloaded folder and at
  https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html. The build's other
  libraries keep their own licences, listed in the same folder.

## OpenH264 (inside the FFmpeg build)

- What it does in Evani.App: the software video encoder the streaming tool
  falls back to when the PC has no hardware encoder.
- Source: https://github.com/cisco/openh264
- Licence: BSD-2-Clause, Copyright (c) 2013, Cisco Systems

## quest-dev (copied in unchanged): Meta Quest headsets as test devices

- What it does in Evani.App: testing a project's preview on a Meta Quest headset over a cable (Devices, the
  `headset_preview` tool). Seven files of quest-dev's 2.5.3 release are kept exactly as published in
  `src/vendor/quest-dev/` (the list, their checksums, the commit and what reading them found: `src/vendor/quest-dev/VENDORED.md`)
  and built into the app. Evani.App's own adapter (`src/main/questRunner.mjs`, `src/main/questAdbPolicy.mjs`,
  `src/main/questCore.ts`) runs them in a small hidden process and uses them for the preview link (adb reverse), opening
  the page in Meta Quest Browser, the headset's own screenshot, and its awake and battery state. Nothing of quest-dev's
  stay-awake, proximity, casting or daemon code is copied or used.
- Credit: quest-dev (myers/quest-dev), https://github.com/myers/quest-dev, MIT licence
- Licence: MIT, by Myers Carpenter. The project states it in its `package.json` and `README.md` (both kept beside the copy,
  unchanged); it ships no LICENSE file. Version 2.5.3, commit `7958ebf8a11674522e0f00a75c5f14138efeaf06`.
- Built into the same helper: `which` 2.0.2 and `isexe` 2.0.0 (both ISC, by Isaac Z. Schlueter and contributors), which quest-dev
  uses to find adb. They were already among Evani.App's npm packages; nothing was installed.
- Approach also borrowed (no code or text): Meta's developer documentation for device set-up, adb and browser remote
  debugging (https://developers.meta.com/horizon/documentation/web/browser-remote-debugging): the set-up steps in
  Evani.App's own words, the headset's localhost reaching this computer through adb reverse, and adb's device states.

## scrcpy (adapted code in the phone camera server)

- What it does in Evani.App: the Live Stream tab's phone camera. A small
  program Evani.App copies to a phone over USB and runs there as the adb shell
  user (`android/phonecam/`, built to `resources/android/evani-phonecam.jar`),
  so no app is installed. Its way of getting a context as the shell user
  (`Workarounds.java`, from scrcpy's `Workarounds.java` and `FakeContext.java`)
  and its camera pipeline (`CameraStream.java`: the Camera2 session with
  `TEMPLATE_RECORD` and a fixed frame rate, rendering straight into the
  hardware encoder, and the encoder settings, from scrcpy's `CameraCapture.java`
  and `SurfaceEncoder.java`) are adapted from scrcpy's server. Changed: only
  the parts a camera needs, our own socket protocol, controls and probe.
- Source: https://github.com/Genymobile/scrcpy
- Licence: Apache License, Version 2.0 (`android/phonecam/LICENSE-scrcpy`,
  https://www.apache.org/licenses/LICENSE-2.0). scrcpy has no NOTICE file.
- Copyright (C) 2018 Genymobile; Copyright (C) 2018-2026 Romain Vimont.

## Tango / ya-webadb (adapted code in the phone camera preview)

- What it does in Evani.App: the Live Stream tab's Camera panel shows the
  phone's own compressed video with the window's WebCodecs decoder
  (`src/renderer/src/phoneCamPreview.ts`). The H.264 codec name taken from the
  stream's set-up (RFC 6381, as `toCodecString` in `@yume-chan/media-codec`)
  and handing the set-up in with the first key frame (as
  `H26xTransformStream` in `@yume-chan/scrcpy-decoder-webcodecs`) are adapted
  from it. No package is installed; only these few lines are adapted.
- Source: https://github.com/yume-chan/ya-webadb
- Licence: MIT. Copyright (c) 2020-2026 Simon Chan.

  Permission is hereby granted, free of charge, to any person obtaining a copy
  of this software and associated documentation files (the "Software"), to deal
  in the Software without restriction, including without limitation the rights
  to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
  copies of the Software, and to permit persons to whom the Software is
  furnished to do so, subject to the following conditions:

  The above copyright notice and this permission notice shall be included in
  all copies or substantial portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
  SOFTWARE.

## gh-reaper (adapted code): one status per working copy in Disk clean-up

- Credit: gh-reaper: one status tag per worktree and an explicit "never" tag, https://github.com/ai-ecoverse/gh-reaper, Apache-2.0 licence
- What it does in Evani.App: Disk clean-up gives each of a project's working copies one status and a firm verdict
  from it (`src/shared/copyStatus.ts`, used by `src/main/diskCopiesCore.ts`). Adapted from gh-reaper's script
  `gh-reaper` (version 1.10.0, commit ea494312): how `inspect_marker` assembles one status label from separate facts
  (busy, dirty, unpushed, locked, merged, orphan; "merged supersedes unpushed"), the mapping of `is_risky` and
  `is_protected` (remove, remove only with force, never: a worktree whose thread is still open), and
  `prune_empty_parent` (an emptied holder folder goes with `rmdir` only). Changed: rewritten from Bash as pure
  TypeScript; the facts come from Evani.App's own, stricter look at each copy; there is no force, so a risky status
  always keeps; "unpushed" became "not in the main version" (Evani.App merges locally and never pushes); statuses
  added for stashed work, a merge in progress, a job on hold and what a copy holds that can't be made again. Its
  GitHub look-up (`--check-prs`) and its "last touched" rule are not used.
- Licence: Apache License, Version 2.0 (`src/shared/LICENSE-gh-reaper`, https://www.apache.org/licenses/LICENSE-2.0).
  gh-reaper has no NOTICE file.
- Also borrowed, as ideas only (no code): Gradle's cache clean-up, one fixed "unused for N days" rule per kind of
  file with age counted from last use (https://docs.gradle.org/current/userguide/directory_layout.html), for the
  rule per kind in `src/shared/diskCategories.ts` (`CATEGORY_LIFE`) and `docs/artefact-lifecycle.md`.

## Android Camera2 documentation (ideas only, no code)

- The phone camera's capability check (`android/phonecam/src/.../Probe.java`)
  asks what the Android Camera2, camera extensions and dynamic-range
  documentation describes (https://developer.android.com/media/camera/camera-extensions,
  https://source.android.com/docs/core/camera/10-bit-camera-output). Our own
  code; none of theirs.

## Ruler (design adapted, no code): the Evani Bible

- Ruler (intellectronica/ruler), https://github.com/intellectronica/ruler, MIT licence.
- What it does in Evani.App: nothing at run time. The Evani Bible (`src/shared/bible/`, `npm run bible:report`)
  borrows Ruler's layout: one rules folder, one file per topic, ordered joining of sections, "Source:" markers
  and a small output map per agent. It is written in TypeScript inside Evani.App; no Ruler code is copied.

## force-graph and react-force-graph (design adapted, no code): Evani.Map's AI-reading sparks

- force-graph and react-force-graph (vasturiano): how particles travel along links, https://github.com/vasturiano/force-graph, MIT licence.
- What it does in Evani.App: nothing at run time. Evani.Map's "AI reading" sparks (`src/shared/evaniMapSparks.ts`)
  borrow its particle model: a short list of live particles with their line, progress and colour, one-shot emits, placed
  on the same curve the line is drawn with, and a redraw loop that runs only while something is live. Written in
  TypeScript inside Evani.App; no force-graph code is copied.

## Strands Agent SOPs (adapted): the step format of Evani Workflow

- Credit: Strands Agent SOPs (AWS), https://github.com/strands-agents/agent-sop, Apache-2.0 licence
- What it does in Evani.App: Evani Workflow's recipes (`src/shared/workflow.ts`, `resources/workflows/`,
  docs/evani-workflow.md) adapt its SOP format (commit 0b9014f4, 2026-10-24: rules/agent-sop-format.md): an overview, the
  parameters a helper must know before it starts (`needs`, snake_case), steps whose constraints use the RFC 2119 words
  MUST, SHOULD and MAY with a reason on every negative constraint, and a troubleshooting note per step. Changed: the
  Markdown SOP became a zod-checked JSON graph with named decisions, each step has a plain front for people and a
  technical part for the helper, and Evani.App hands the steps over one at a time instead of serving the whole SOP as a
  prompt. No code is copied; the format's wording is reworded in our own words.
- Licence: Apache License, Version 2.0 (`src/shared/LICENSE-agent-sop`), with its NOTICE ("Copyright Amazon.com, Inc. or
  its affiliates. All Rights Reserved.", `src/shared/NOTICE-agent-sop`).
- Also borrowed, as ideas only (no code or text): keeping a procedure's state outside the model and enforcing its order at
  tool calls (arXiv 2611.10884, https://arxiv.org/abs/2611.10884), and Anthropic's Agent Skills progressive disclosure
  (a short front first, the detail only when needed: https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills).

## Plannotator (adapted flow and message layout): comments on a document in the reader

- Credit: Plannotator (backnotprop/plannotator), https://github.com/backnotprop/plannotator, Apache-2.0 or MIT (dual) licence
- What it does in Evani.App: the document reader's comments (`src/renderer/src/components/MarkdownReader.tsx`,
  `src/shared/docComments.ts`, docs/spec/doc-comments.md) follow Plannotator's flow: select words, a small floating
  button, comments collected unsent in a list, one Send that puts them all in one message; and the layout of that
  message (a numbered entry with its lines, the quoted words and the comment, then a closing line asking the AI to act).
  Reshaped for Evani.App's reader, themes and message calls. No Plannotator code is copied.
- Licence: dual, MIT or Apache License 2.0; both kept (`src/shared/LICENSE-plannotator-MIT`, with its copyright line
  "Copyright (c) 2025 backnotprop", and `src/shared/LICENSE-plannotator-APACHE`).
- Also: the W3C Web Annotation model's TextQuoteSelector (https://www.w3.org/TR/annotation-model/) and
  tilgovi/dom-anchor-text-quote (MIT, https://github.com/tilgovi/dom-anchor-text-quote) for the idea of pinning a
  comment by its exact quote plus the words before and after it (`src/shared/docAnchor.ts`); written again, no code copied.

## Squire (adapted code): Evani.Mail's rich-text composer

- What it does in Evani.App: the editor under Evani.Mail's New email, Reply, Reply all and Forward (bold, italic,
  lists, quotes, links, inline pictures, its own undo), in `src/renderer/src/components/MailRichEditor.tsx`.
- Credit: Squire, the Fastmail email composer, https://github.com/fastmail/Squire, MIT licence
- Licence: MIT, Copyright © 2011–2023 by Neil Jenkins. Its source is in `src/renderer/src/vendor/squire/` with its
  `LICENSE` file kept; `ADAPTED.md` there says what was changed (the project's own DOMPurify, a stricter paste filter).

## JWZ threading, Outlook's documentation and Zero (ideas only, no code): Evani.Mail's conversations and layout

- Jamie Zawinski's message threading (https://www.jwz.org/doc/threading.html) and its Rust port
  (https://github.com/planetaryescape/mail-threading, MIT OR Apache-2.0): the idea of grouping by References,
  In-Reply-To and the subject, written again for `src/shared/mailThreads.ts`; no code or test cases copied.
- Microsoft's Outlook documentation and Zero (https://github.com/Mail-0/Zero, MIT) with the shadcn mail example:
  the layout and behaviour only (three panes, reading pane right or bottom, density, Sweep, undo send). No code,
  logos, icons, colours, names or wording copied.

## Evani.Map, the project knowledge graph (packages used as they are; three sources of ideas, no code)

- What it does in Evani.App: reads a project into a graph of files, symbols and documents and what uses what
  (`src/main/evaniMap*.ts`, `src/shared/evaniMap.ts`, `docs/evani-map.md`), asked by helpers (`evani_map`), shown in
  the Evani.Map tab and as an advice-only note in Disk clean-up.
- Packages, unchanged, from npm (each MIT, its licence file in its own folder under `node_modules`):
  web-tree-sitter 0.27.2 (Copyright © 2018 Max Brunsfeld), es-module-lexer 3.0.5 (Copyright © 2018-2022 Guy Bedford),
  graphology 0.26.0, graphology-metrics 2.4.2 and graphology-communities-louvain 2.0.2 (Copyright © 2016-2021
  Guillaume Plique), sigma 4.0.6 (Copyright © 2012-2026 Alexis Jacomy, Guillaume Plique, Benoît Simard).
- Grammar files, unchanged: the prebuilt `.wasm` of tree-sitter-javascript 0.25.0, tree-sitter-typescript 0.23.2
  (typescript and tsx), tree-sitter-python 0.25.0, tree-sitter-rust 0.24.0 and tree-sitter-json 0.24.8 (each MIT,
  Copyright © Max Brunsfeld and the tree-sitter contributors), in `resources/evani-map/grammars/` with each licence
  beside them (`LICENSE.<grammar>.txt`). No `tags.scm` query file is copied: the queries are written for this job.
- Graphify (Graphify-Labs/graphify, https://github.com/Graphify-Labs/graphify, Apache-2.0, some earlier parts MIT):
  ideas only (a confidence tag on every edge, the most-connected and suggested-questions report, refusing an
  ambiguous name with its candidates, its rules for updating only what changed). No code, query text or file copied.
- Aider's repo map (Aider-AI/aider, https://github.com/Aider-AI/aider, Apache-2.0;
  https://aider.chat/2023/10/22/repomap.html): the approach only (weighted links, a ranking personalised to the files
  in hand, the top of it written under a token budget by a binary search), written again in TypeScript in
  `src/main/evaniMapRankCore.ts`. No code copied.
- Cursor's post on codebase indexing (https://cursor.com/blog/secure-codebase-indexing): ideas only (size and
  modified time first, then a content hash; a hash per folder; one writer off the window's thread). No code copied.
