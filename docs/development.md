[Home](../README.md) / Development

# Developer setup and troubleshooting

The supported community workflow builds the TypeScript desktop client and React interface using Electron. The Rust shell sources are also available for native contributors. This repository does not produce the official signed installer.

## Prerequisites

Use Windows x64, PowerShell, Git, Node.js 24 and npm. Use a short writable checkout path. Keep application data outside the checkout. Run commands from the directory containing `package.json`.

```powershell
git --version
node --version
npm --version
git status --short
```

Node should report version 24. A new clone should have no changes. If you downloaded a source ZIP, Git commands require a clone instead.

## Build without running the app

The [community workflow](../.github/workflows/client-checks.yml) runs on pull requests, pushes to `main` and manual dispatch. The Windows build starts with these commands, which skip dependency installation scripts. Run them locally before opening a pull request.

```powershell
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run check
```

| Command | What it checks | Success looks like |
| --- | --- | --- |
| `npm run typecheck` | TypeScript project and desktop bridge types | Command exits successfully without TypeScript errors |
| `npm run architecture` | [Runtime imports and cycles](architecture.md#check-dependency-direction) | No platform boundary violations |
| `npm test` | Standalone client tests and Rust sidecar bridge tests in Node | Test summary reports zero failures |
| `npm run build` | Main process, preload bridge, renderer and remote page | Compiled files under `out/` |
| `npm run check` | Typecheck, architecture, tests, build and output verification | Both desktop and remote assets pass verification |
| `npm run scan:source` | Tracked source and configuration files in a Git checkout | No flagged file types or credential patterns |
| `npm run test:native` | Rust workspace unit tests and Windows ownership integration tests | Cargo reports zero failures |
| `npm run test:webview` | Offscreen Windows WebView2 checks on local pages | Each of the five standalone checks passes |
| `npm audit --include=dev --audit-level=high` | Registry advisories for the locked dependencies | No high or critical findings |

Use `node --test tests/cloudModelManagement.test.mjs` to run a single file while iterating. These tests use synthetic responses and a loopback proxy. Never attach a real credit wallet to a test.

CI also runs the [startup check](#check-startup) on Windows. The separate native job uses the stable Rust MSVC toolchain, Visual Studio C++ build tools, Windows SDK and Node 24. It builds the shell, process owner, launcher, admin helper and screen strip from the checked-in Cargo lockfile. The installer popup is optional in the Community tree. The audit job needs registry access and can change as new advisories appear. None of these jobs needs account tokens, signing keys or a deployment environment. Keep the workflow read-only and use disposable runners.

Run the native suite serially with `npm run test:native`. Its Windows owner fixtures use the same build directory. Two concurrent owners can each recognize launchers from that directory while testing process scheduling. The serial run keeps the before and after readings independent.

The five WebView2 tests are opt-in. Use `npm run test:webview` on a Windows desktop with the WebView2 runtime. It builds the test binary once and gives each check a separate event loop and temporary profile. Results go under `rust-shell/.tmp-wv2` and `rust-shell/.tmp-keep-running`. Run `cargo check --locked --manifest-path rust-shell/Cargo.toml --workspace --all-targets` for a compile-only pass. With cargo-audit installed, `cargo audit --file rust-shell/Cargo.lock` checks the native dependency graph.

The [source check](../scripts/scan-source.mjs) uses Evani's project-sync credential rules on tracked source files in the working tree. It reports paths and rule names only. Check untracked files before adding them. Inspect matches privately and avoid posting the values. The check does not scan Git history or replace manual review.

## Run the client

Review dependency and script changes before running someone else's branch. Use a disposable VM for untrusted code. In a trusted checkout, install the runtime dependencies and start live development.

```powershell
npm ci --include=dev
npm run dev
```

`npm ci` replaces that checkout’s installed dependencies using the lockfile. To test a production bundle instead, quit the development copy, run `npm run build`, then `npm start`. Neither command publishes or installs an official release.

For an isolated profile, run these commands from a new PowerShell window.

```powershell
$env:EVANI_PROFILE = Join-Path $env:TEMP ("evani-community-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $env:EVANI_PROFILE | Out-Null
npm run dev
```

An isolated app profile separates local settings. It is not a security sandbox. Processes may still inherit environment variables and have access to local developer tools. Never test a stranger’s changes using your personal AI accounts or release credentials.

## Check startup

After a normal install and build, `npm run smoke` starts the compiled app hidden and muted with a temporary profile. It checks startup, desktop bridge handlers, chat, helper tools and a synthetic phone connection. It uses stand-in services. Some checks need the relevant command-line tool installed locally. Read individual warnings even when the command passes. If a check fails, the command prints the local profile path for investigation.

The runner checks the [recorded verdict](../rust-shell/scripts/gateCore.mjs) against the [community checklist](../rust-shell/safety/checks.json) and prints timings. `launchToChecks` includes the renderer readiness wait, settling time and IPC registration check. `checks` covers the listed probes. `total` includes Electron shutdown. Compare runs with the same helper tools installed.

The community update check verifies the compiled entry points, the presence of the source update guide and the absence of the private installer updater. Official installer recovery is tested separately by the release team.

The Electron development runtime cannot validate signed tab bundles that require the native shell. A log message that a tab signature needs the Rust shell means the tab stayed unavailable. Leave signature checks in place. The main window and built-in client tests can still run.

## Measure local performance

Run `npm run bench` with Node 24 before and after a change, on the same machine and power plan. The [benchmark](../scripts/bench-client.mjs) warms up once, then reports median and maximum times across seven samples. It prints aggregate counts and timings only. It needs no account or running app.

| Workload | What to compare |
| --- | --- |
| Chat inbox | Time to enqueue, close and drain 128, 4,096 and 32,768 ordered events. A large burst exercises a backlogged stream. |
| Remote queue | Time and JSON bytes for a phone view of 20 queued, 100 thread and 20 skipped messages with synthetic attachments. |
| Persistence | Time and [metered writes](../src/main/writeMeterCore.ts) for 200 changes to a 128 KiB fixture. The test reads the final version back and removes its temporary directory. |

During consolidation, a Windows x64 run with Node 24.15.0 took about 1,150 ms for the largest inbox burst before batching and under 4 ms with batching. The save queue already combined 200 requests into two writes. These are isolated measurements. Compare the smoke timings separately for end-to-end effects. Timing thresholds stay out of CI because machine load and filesystem latency vary.

Use `npm run bench:queue` for the [project queue benchmark](../scripts/bench-queue.mjs). It migrates disposable queues, then times nine edits per size with 0–16 MiB of pictures. It separates time spent submitting the write from elapsed time to durability. An additional metered edit and handoff check the files written. The same-project case keeps the pictures in the edited project.

The `initial` rows cover the first asynchronous save of 16 or 64 MiB of new images and the first change in an existing legacy profile. Compare the synchronous opening cost, time to return control, longest preparation turn and total durable time separately. The legacy file must still be read and validated on opening. Synchronous worker hooks that consume text immediately keep a small synchronous commit before returning that text.

After `npm run build`, use `npm run bench:startup -- 5` for five launches with fresh headless profiles. The [startup probe](../scripts/bench-startup.cjs) opens a sample project, types a synthetic character, checks that Send becomes enabled and switches panels without sending. `launchToComposer` includes process startup. `composer` starts at renderer navigation. `inputToEnabled` measures the React update and `inputToFrame` includes the next animation frame. A hidden window can have different frame scheduling from a visible one. File counts and uncompressed bytes refer to the JavaScript referenced by the desktop HTML.

Use `npm run bench:startup -- 5 --intent` to simulate 120 ms of pointer hover before each panel click. Panel timings start at the click. Compare this with the direct-click run. A repeated Files open exercises the already mounted view.

## Update a community checkout

Quit the running community instance. Check `git status --short`. If you have local changes, save them on your own branch before updating. For a clean clone of the public repository, run the following in the project folder.

```powershell
git switch main
git pull --ff-only
npm ci --include=dev
npm run check
npm start
```

If Git reports that a fast-forward is impossible, stop and inspect your local commits. Avoid resetting a working branch. For a ZIP download, unpack a fresh copy into a new folder and follow the original build steps. Your default profile is separate from the checkout.

Model catalogue refreshes happen independently. You do not need to rebuild the client every time a compatible cloud model becomes available.

## Making a change

1. Fork the repository, clone your fork and create a topic branch with `git switch -c improve-model-picker`.
2. Find the relevant path in [Architecture](architecture.md). Prefer a small change that can be reviewed and tested on its own.
3. Add a test that demonstrates the behavior. Use a synthetic account when a feature normally needs a sign-in.
4. Run `npm run check`. Inspect `git status --short`, `git diff` and `git diff --check`. Keep generated output and local data out of the commit.
5. Open a pull request against the public repository’s `main` branch. Explain what you observed, what changed, and how someone else can reproduce the result.

## Common problems

| Symptom | First checks |
| --- | --- |
| PowerShell cannot find Git or Node | Install the missing tool, reopen PowerShell and repeat the version checks. |
| PowerShell blocks the npm script | Use `npm.cmd` in place of `npm` in that shell. |
| Package installation fails on Windows | Close processes running from this checkout, confirm the Node version, then retry from a short local path. Keep the lockfile. |
| Electron executable is missing | The build-only install skipped dependency scripts. In a trusted checkout run the normal installation command, then rebuild. |
| The desktop opens an old bundle | Quit the development instance, rebuild, and run `npm start` in the same folder. |
| A model appears in Models but not in chat | Confirm it is an available chat worker, set Manual or Auto, then select it under **Run this project on**. |
| Local connection check fails | Check the server is running, the base URL and exact served name match, and tool calling is supported. |
| Sign-in succeeds but the plan or wallet looks wrong | Check the account, refresh the model list and see [Accounts and credits](accounts-and-credits.md). Avoid repeating a payment. |
| A feature asks for a missing program | Check the [distribution boundary](architecture.md#distribution-boundary). Optional packages and the official installer are separate. |

For a public bug report, include the commit, OS, Node version, steps, expected behavior and a short redacted error. Use [private reporting](../SECURITY.md) for suspected security issues.
