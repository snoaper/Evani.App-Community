[Home](../README.md) / [Architecture](architecture.md) / Execution boundaries

# Execution boundaries

A tool request crosses several independent checks. Start with the caller, then identify the runtime, the permission decision and the process that owns the work. A model's ability to call a tool does not authorize an action.

## Who can request work

| Caller | Receiving boundary | Checks to keep |
| --- | --- | --- |
| Desktop or pop-out | [Window access](../src/main/windowAccessCore.ts) and [main registration](../src/main/index.ts) | Check the current web contents on each invocation. Guests and disposed windows cannot use the main bridge. Individual services may require the main window alone. |
| Paired phone | [Pairing](../src/main/remotePairingCore.ts), [hub](../src/main/remoteHubCore.ts), [backend](../src/main/remote.ts) and [remote API](../src/main/remoteApiCore.ts) | A device has a view or send scope. The hub checks the sealed session and the current device. The backend checks the local entitlement. The call list checks method, scope, arguments and project visibility. A public method must also select and mask its response fields. |
| Desktop or phone composer | [Message commands](../src/main/messageCommandsCore.ts) | Validate inputs before restoring an archived thread or interpreting the owner's words. The adapter supplies the origin. A generated desktop message does not acquire owner authority from its wording. A phone cannot supply desktop-only flags. |
| Agent or integration | [Tool gate](../src/main/toolGate.ts), [card desk](../src/main/cardDesk.ts), [tool permission](../src/main/toolPermissionCore.ts) and [register](../src/main/permissionRegisterCore.ts) | Recheck the live request and binding when an answer arrives. Keep per-action decisions separate from remembered grants. A verified tool read can have an explicit project or app scope tied to its tool and connection. |

## Runtime differences

| Path | Lifecycle | Protection and unavailable features |
| --- | --- | --- |
| [Claude Agent SDK](../src/main/claudeChatRuntime.ts) | The SDK reads the ordered inbox and returns its native stream. The chat retains the query for SDK-only controls. | Evani supplies hooks and permission callbacks. [Session ownership](../src/main/procOwner.ts) depends on the installed launcher and owner. A session can run without full ownership. |
| Local or Evani Cloud model | The model supplies inference. The SDK can still supply the tool loop. Check [provider admission](../src/main/modelProvidersCore.ts) and [capabilities](../src/shared/capabilities.ts) for the actual model. | A capability record cannot grant a hosted entitlement, override a price or skip a tool approval. |
| [Codex chat](../src/main/codexChatRuntimeCore.ts) and [helpers](../src/main/codexHelperRuntimeCore.ts) | Chat uses app-server. Helpers can use app-server or exec according to the [switch](../src/main/codexRuntimeMode.ts), CLI support and any attached run. App-server binds the thread before first dispatch. Unconfirmed delivery holds the chat. | [Startup](../src/main/codexGuard.ts) requires the safety list and a verified [protected profile](../src/main/codexSandboxCore.ts) for Windows chat and work or read helpers. A text-only helper has a separate restricted tool policy. A hidden synthetic conformance run checks its own tools with a stand-in. It cannot certify MXC on a user's machine. |
| [Gemini helper](../src/main/geminiWorkerCore.ts) | [ACP](../src/main/agyAcpCore.ts) negotiates support for loading a session. Cancellation targets a session. The worker retains native stop reasons. | The client offers no filesystem or terminal service. A step goes through checks and a one-step card. Paid requests and unknown options are refused. A headless fallback needs separate user consent because the external tool controls its steps. |

The [shared runtime code](../src/main/chatRuntime.ts) distinguishes a synchronous refusal from an accepted send. After acceptance, check delivery evidence before retrying. An interrupt may still send a cancellation response. Ending the turn invalidates outstanding callbacks, even when the next turn reuses an ID. A waiter timing out does not mean the underlying turn ended.

[Process jobs](../src/main/processJob.ts) report the active mode. The [native owner](../rust-shell/procown) provides session tracking, admission, stop and pause. On Windows the fallback periodically adopts processes and reports limited protection. If neither helper starts, full tracking is unavailable. The engine's own admission checks still apply. Process grouping alone does not restrict filesystem access.

## Data handling

- [Device sessions](../src/main/evaniPlatform.ts), saved [provider keys](../src/main/providerAccounts.ts) and the [key vault](../src/main/keyVault.ts) depend on OS-backed storage. The [vault](../src/main/keyVaultCore.ts) compares protected revisions during recovery. Test it with synthetic handles and temporary files.
- Treat the whole profile as confidential. Remote pairing material has a compatibility path on systems without a key store. Workspace files, provider histories and exported logs can contain private text. Keep them out of reports.
- [Redaction](../src/main/secretRedact.ts) covers selected desktop messages. Remote views use separate field selection and masking. A new field should travel only where a client needs it. Never send raw backend objects by default.

## Verify a change

Run `node --test tests/messageCommands.test.mjs tests/remoteClient.test.mjs tests/executionBoundaries.test.mjs` for caller and grant checks. Use `node --test tests/chatRuntime.test.mjs tests/agyAcp.test.mjs` for engine behavior. Run `npm run test:native` on Windows for actual ownership tests and `npm run smoke` after building for the hidden desktop check.

These checks use synthetic data. They do not prove the security of an external service or every installed engine version. Follow [private reporting](../SECURITY.md) for a suspected vulnerability.
