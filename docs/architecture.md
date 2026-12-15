[Home](../README.md) / Architecture

# How the desktop client fits together

Start with the path that carries your change. The desktop and phone can show the same chat, but the desktop owns project state, engine processes and decisions about what the caller may do.

## Entry points and data flow

```mermaid
flowchart LR
  W[Desktop React] --> P[Isolated preload]
  P -->|named IPC| M[Desktop main]
  R[Remote React] --> C[Shared remote client]
  C -->|paired session| H[Remote hub]
  H -->|scoped calls| A[Remote API]
  A --> Q[Project queue and chat]
  M --> Q
  Q --> E[Agent runtimes]
  Q --> S[Profile stores]
  E --> T[Tool policy and approvals]
  E --> O[Process owner when available]
  E --> D[Activity and transcripts]
  D -->|desktop updates| W
  D -->|filtered events| H
```

| Start here | Responsibility and lifetime |
| --- | --- |
| [Build entries](../electron.vite.config.ts) and [remote page](../scripts/remotePage.mjs) | Main, isolated preloads, desktop and phone are separate bundles. Workers such as the file watcher and project map run outside the window. The remote build has its own asset manifest. |
| [Health](../src/main/health.ts) and [main](../src/main/index.ts) | Health selects the profile, takes the instance lock and applies a pending restore before stores load. Main creates the window, binds services and registers requests. Closing to tray keeps work alive. On quit, main saves the pause plan and flushes state before [service cleanup](../src/main/serviceShutdown.ts) runs. |
| [Desktop](../src/renderer/src/main.tsx) and [preload](../src/preload/index.ts) | React consumes the typed `window.api` surface. The preload maps it to channels. The main process checks the requesting window in `ownWindowOnly` and resolves project IDs. Web guests have separate preloads. |
| [Phone](../src/renderer/src/remote/main.tsx), [adapter](../src/renderer/src/remote/remoteApi.ts) and [client](../src/shared/remoteClient.ts) | The page provides storage and a socket. The client owns pairing, session state, reconnects and pending calls. [Hub](../src/main/remoteHubCore.ts) checks the active device and [API](../src/main/remoteApiCore.ts) checks scope, arguments and project visibility. Only selected events and fields cross back. |
| [Rust shell](../rust-shell/shell/src/main.rs) and [bridge](../rust-shell/bridge/sidecar-boot.cjs) | The native host runs the main code as a sidecar. The [main shim](../rust-shell/bridge/electron-main-shim.cjs) and [renderer bridge](../rust-shell/bridge/renderer-bridge.js) adapt desktop operations to that host. The Community development path starts Electron. |

## Trace a turn

1. Follow `sendChat` in preload. The desktop `queue:send` handler and the phone's `chat.send` backend use the same [message commands](../src/main/messageCommandsCore.ts) and [queue control](../src/main/queueControl.ts). [Queue policy](../src/main/queue.ts) checks holds, readiness and whether to steer or wait for the next turn. A read from a phone uses `peekChat` and cannot start a conversation.
2. [Chat](../src/main/chat.ts) owns the project-to-chat map, visible items, permission callbacks and admission waits. [Orchestrator](../src/main/orchestrator.ts) builds instructions and tools. [Worker account](../src/main/workerAccount.ts) coordinates helper execution and account selection. [The computer queue](../src/main/computerQueueCore.ts) handles resource admission separately from message ordering.
3. [ChatRuntime](../src/main/chatRuntime.ts) defines start, send, interrupt and close. [Claude](../src/main/claudeChatRuntime.ts) passes SDK messages through. [Codex](../src/main/codexChatRuntimeCore.ts) manages app-server threads and turns. [Gemini helpers](../src/main/geminiWorkerCore.ts) use [ACP](../src/main/agyAcpCore.ts) with a separate lifecycle. Local and managed model endpoints can supply inference to the Claude tool runtime. Inspect [model capabilities](../src/shared/capabilities.ts) and the [execution identity](../src/shared/runtimeIdentity.ts) before inferring behavior from a preset.
4. [Tool gate](../src/main/toolGate.ts), [card desk](../src/main/cardDesk.ts) and engine-specific hooks decide which steps can proceed. [Process ownership](../src/main/procOwner.ts) tracks native sessions when available. See [execution boundaries](execution.md) for what each environment enforces. [Activity](../src/main/activity.ts) maintains the per-project thread view in memory and emits changes. [Remote forwarding](../src/main/remote.ts) applies the remote event list separately.

## Persistent state

Paths below are relative to the selected profile unless specified. Close the app before copying or restoring data. Test recovery on an isolated copy. A provider transcript, credential store and workspace can live outside the profile.

| Data | Owner and recovery rule |
| --- | --- |
| `settings.json`, `selection.json` | [Store](../src/main/store.ts) caches application state. [State loader](../src/main/stateFileCore.ts) keeps a last-good copy and sets damaged files aside. Selection can be newer than settings. [Save queue](../src/main/saveQueueCore.ts) coalesces writes, and the [save thread](../src/main/saveThreadCore.ts) serializes settings writes with the final quit flush. |
| `message-queue.json` + `message-queue.json.d` | The [queue store](../src/main/messageQueueStoreCore.ts) commits one [project record](../src/main/queueFilesCore.ts) after its attachments. Interactive writes use the background writer. [Queue](../src/main/queue.ts) owns live holds, [helper receipts](../src/main/threadReceiptCore.ts) and handoff to the [outbox](../src/main/claudeDispatchCore.ts). See [interrupted work](recovery.md) before changing versions. |
| `activity/<project>.json` | [Activity loader](../src/main/activityFileCore.ts) also checks whole, newer temporary saves. [Transcript](../src/main/transcript.ts) reads separate engine histories. [Account directories](../src/main/accountDirs.ts) resolve Claude configuration and transcripts per account. |
| `jobs/<project>/<job>/` | [Job store](../src/main/jobStoreCore.ts) appends numbered timeline events, rebuilds snapshots and preserves newer schemas. [Shadow comparison](../src/main/jobShadow.ts) follows existing activity without taking over its writes. [Worker recovery](../src/main/workerRecoveryCore.ts) records permission-aware retry decisions separately. |
| `safety/`, `logs/` | [Feature flags](../src/main/featureFlags.ts) verify signed configuration. [Precedence](../src/shared/featureFlags.ts) runs from safe mode through local overrides, automatically tripped switches, signed settings and defaults. Shadow paths compare results. Inspect local recovery and health logs before retrying. Redact them before sharing. |

## Check dependency direction

Run `npm run architecture` from the repository root. For exact members and adjacency lists, use `node scripts/architecture.mjs --json`. The [analyzer](../scripts/architecture.mjs) starts with TypeScript and TSX in main, preload, renderer, shared and the public protocol. It follows resolved local runtime imports, including reachable JavaScript. It excludes declarations, erased types, packages and Vite asset references. Computed module names, IPC, callbacks and process boundaries need manual tracing.

At the initial public commit `58c2f3f`, the analysis found 2,745 modules and 13 groups with circular eager imports. The largest joined 17 main modules around chat, account selection and pause handling. After consolidation and the performance work, the scan found no eager cycles. The [startup graph test](../tests/architecture.test.mjs) checks the reachable code. The desktop entry supplies account callbacks to chat, and queue adapters load the helper runners when needed. Shared decisions live in small modules that can load independently of their callers.

The renderer loads chat and Threads first. [On-demand views](../src/renderer/src/onDemand.tsx) share a pending module load and keep their current props if a project changes while the module loads. Files and other optional panels remain mounted under the existing tab lifetime rules. Settings and tab buttons can prepare their code on keyboard focus or pointer entry. Displaying queued attachment counts never requires forwarding the image data to the desktop window.

The [desktop build](../electron.vite.config.ts) groups JavaScript files that the main process needs at launch. [Chunk selection](../scripts/desktopChunks.ts) leaves the profile bootstrap and other programs’ dependencies separate. It checks the generated chunks, including dynamic imports, to catch a worker that would accidentally start the desktop. The renderer and phone still have separate builds.

The check reports cycles for review. It rejects direct runtime imports between desktop layers, imports from shared or protocol code into those layers, and Node built-ins or Electron reached from renderer code, including through literal lazy imports. This caught a desktop probe importing the renderer and UI text reaching a signing module. The client now lives in shared code, and the text reads [catalogue constants](../platform/protocol/catalog.ts) directly.

## Model and service example

```mermaid
flowchart TD
  A[React window] --> B[Preload bridge]
  B --> C[Desktop main process]
  C --> D[Local model or personal account]
  C --> E[Signed Evani request]
  E --> F[Hosted account and credit service]
  F --> G[Managed model provider]
  F --> H[Account plan and wallet]
```

The window displays state and collects user input. The preload bridge offers named operations. The main process manages the local project, the device session and model connections. The hosted service controls access to provider-funded requests and balances.

## Follow one model refresh

1. **User interface.** [CloudModelsControl.tsx](../src/renderer/src/components/CloudModelsControl.tsx) opens the model panel, displays prices and sends explicit mode changes. [CloudCreditsLine.tsx](../src/renderer/src/components/CloudCreditsLine.tsx) renders wallet readings.
2. **Desktop bridge.** [Preload](../src/preload/index.ts) exposes the model operations to the window. Search for `evaniCloudModels`. Its matching handler is registered in [main](../src/main/index.ts).
3. **Account.** [EvaniPlatformClient](../src/main/evaniPlatformCore.ts) makes the signed request. The public [protocol](../platform/protocol/harnessProtocol.ts) describes message signing. Each device uses its own session.
4. **Validation.** [evaniCloud.ts](../src/shared/evaniCloud.ts) converts the reply into a bounded list of service, wallet, price and model fields. An unknown balance remains unavailable.
5. **Preferences.** [evaniCloudConnection.ts](../src/main/evaniCloudConnection.ts) combines the catalogue with account-specific preferences. [providerModelSettings.ts](../src/shared/providerModelSettings.ts) can show eligible models that are still Off. The chat picker only receives active workers.
6. **Updates.** A signed-in desktop checks every 15 minutes. A late reply from another account is discarded. An open purchase dialog retains its state during background updates.

To see this behavior without a network account, run `node --test tests/cloudModelManagement.test.mjs`.

## Follow a paid request

The desktop sends the requested model, work and a request identifier. The service derives the account from the session, checks whether the work is allowed and prices it using its own catalogue. It reserves sufficient credits before dispatch. The provider credential stays with the hosted service.

A second delivery of the same request must not submit or charge twice. A verified result settles usage against the reservation. An uncertain result may leave the reservation open. Clients should retrieve the original job’s status before starting new work.

The local Plus check can control the interface and offline behavior. A hosted feature must independently authorize the account. Neither a modified client nor a local test setting should establish a hosted entitlement.

## Distribution boundary

| In this repository | Outside this repository |
| --- | --- |
| Desktop user interface, workflow and provider client code | Hosted API implementation and operations |
| Request and response types, public verification keys | Provider secrets, private signing keys and production settings |
| Local preferences, model choices and wallet display | Authoritative credit ledger, payment verification and user records |
| Rust shell and helper sources | Official packaging, signing and deployment pipelines |
| Interfaces for optional integrations | Proprietary Evani.Link, external engines, model weights and separately distributed media |

Public addresses and verification keys identify services and verify signed material. They cannot authorize a credit grant or sign an official build.

## Choosing where to contribute

- For wording and layout, start in [renderer components](../src/renderer/src/components). Check narrow and wide layouts and keyboard navigation.
- For a model decision, start in [shared](../src/shared). Keep it independently testable and verify account changes, unavailable services and empty lists.
- For a device operation, trace it from [preload](../src/preload) to [main](../src/main). Validate inputs at the receiving boundary.
- For native integration, inspect [rust-shell](../rust-shell). The desktop development build uses Electron. Native changes require separate platform-specific verification.
- For a service contract change, propose an example with synthetic data before changing shared types. Preserve compatibility with an older service response.

The client source is enough to build the desktop. Hosting an independent replacement for the paid Evani service requires your own implementation and provider agreements.
