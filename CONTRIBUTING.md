# Contributing to Evani.App Community

Start with a bug report, documentation change, test or small fix. Fork this project, create a branch, and open a pull request against `main`. Include the problem, your change, and how you checked it. Show before and after screenshots for visible changes, with identifying details removed.

Run `npm run check` after installing the dependencies described in the [README](README.md). Use a throwaway profile and synthetic account data for tests. Keep personal files, transcripts, tokens and provider keys out of commits, screenshots and logs. Reviewers should use isolated environments without production credentials.

By submitting a contribution you agree to license your work under the project's MIT License and confirm that you have permission to contribute it. Preserve applicable third-party notices. Explain the origin and license of any new third-party content.

## Choose a component

Follow one operation from its caller to the code that owns the state. Run the focused check below while iterating and `npm run check` before review. The [architecture map](docs/architecture.md) shows the process boundaries and the [maintainer handbook](docs/maintainers.md) explains who reviews a change.

| Area | Start with | Focused check |
| --- | --- | --- |
| Shared model and account choices | [Settings](src/shared/providerModelSettings.ts) and [cloud connections](src/main/evaniCloudConnection.ts) | `node --test tests/cloudModelManagement.test.mjs tests/cloudModelConnection.test.mjs` |
| Engine adapter or helper | [Chat lifecycle](src/main/chatRuntime.ts) and [capabilities](src/shared/capabilities.ts) | `node --test tests/chatRuntime.test.mjs tests/agyAcp.test.mjs` |
| Message box, queue or remote thread | [Message commands](src/main/messageCommandsCore.ts) and [host bindings](src/main/queueCommands.ts) | `node --test tests/messageCommands.test.mjs tests/remoteClient.test.mjs` |
| Permissions, vault or admin policy | [Execution guide](docs/execution.md) and [shared fixtures](tests/fixtures) | `node --test tests/executionBoundaries.test.mjs tests/adminContracts.test.mjs` |
| Profile or job records | [Recovery guide](docs/recovery.md) and [job store](src/main/jobStoreCore.ts) | `node --test tests/messageQueue.test.mjs tests/recovery.test.mjs` |
| Desktop shell or process ownership | [Sidecar link](rust-shell/bridge/link.cjs), [owner](rust-shell/procown) and [launcher](rust-shell/guard) | `node --test "rust-shell/bridge/*.test.cjs"` and `npm run test:native` on Windows |
| Responsiveness | [Benchmark](scripts/bench-client.mjs) and [development guide](docs/development.md#measure-local-performance) | `npm run bench` before and after the change |

### Extend a desktop operation

1. Define the smallest input and result the caller needs. Keep reusable decisions in an existing shared or core module. Pass clocks, storage or a transport where the operation actually needs one.
2. Add the named desktop method in [preload](src/preload/index.ts). Register it through the window-checked handlers in [main](src/main/index.ts). Validate the runtime arguments before any state change. Test both a valid request and a rejected one with no side effects.
3. If the operation belongs on the phone, add a separate scoped call in [remote API](src/main/remoteApiCore.ts), connect the backend in [remote](src/main/remote.ts) and map it in the [phone adapter](src/renderer/src/remote/remoteApi.ts). For job actions, check [phone routes](src/shared/jobPhone.ts). Reuse the decision code. Keep the desktop channel private and choose the fields the phone actually needs.
4. For a new host, the [remote client](src/shared/remoteClient.ts) takes a socket, storage and optional timer functions. [The in-memory pairing test](tests/remoteClient.test.mjs) shows the minimum adapter. A host should stop the client and unsubscribe listeners when its view closes.

### Extend a runtime

Identify whether the change supplies inference to an existing runtime or adds a new agent loop. Preserve native events, conversation IDs and per-account settings. Document unsupported features, which service owns cancellation and what happens when protection is unavailable. Use a scripted transport to test startup, continuation, interruption, a late answer, an uncertain send and cleanup. Keep synthetic and live conformance evidence separate.

### Prepare a review

The [architecture roadmap](https://github.com/snoaper/Evani.App-Community/issues/1) favors reviewable increments. Keep generated lockfile changes separate when possible. Link the relevant work package and describe the old behavior, new behavior and evidence. For persistent state, include a restart test and how an older reader handles the file. For platform work, name the hosts actually exercised. Use [private reporting](SECURITY.md) for suspected security issues.

## Apply to maintain a component

Read the [maintainer handbook](docs/maintainers.md) for a review checklist, an example application and the limits of the role.

[Open a maintainer application](https://github.com/snoaper/Evani.App-Community/issues/new?template=maintainer.yml). Choose a component you understand, link relevant work, and describe what you would maintain. Applications are public, so use your GitHub handle and leave out personal details.

The project owner reviews applications for technical judgment, constructive reviews, reliability and respect for users’ privacy. The owner can invite an applicant to review a small change first. Applying never grants access automatically.

| Role | Responsibility |
| --- | --- |
| Contributor | Propose fixes and review changes in public |
| Component maintainer | Triage reports, review contributions and help test a named area |
| Project owner | Grant or revoke access, approve protected changes and control official releases |

Maintainers work in the public project. Hosting credentials, customer records, payment systems, signing keys and production deployment permissions stay outside it. Use [private reporting](SECURITY.md) for security issues.
