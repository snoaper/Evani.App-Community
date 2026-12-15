[Home](../README.md) / [Architecture](architecture.md) / Recovery

# Recover interrupted work

Start by checking the conversation and the worker's latest activity. A message can have reached its destination even when the confirmation never arrived. If the work appears there, let it continue or ask for its status. Sending the same request again may repeat work.

## What happens at startup

| Evidence | What Evani does | Where to check |
| --- | --- | --- |
| A chat entry was queued and delivery had not begun | Keeps its position and waits for normal readiness and pause rules. | [Queue controller](../src/main/queue.ts) |
| The app was handing a queued entry to an engine outbox | Keeps an unconfirmed entry in the existing held-message list until the relevant settings revision is saved. After an interruption check the chat before choosing **Send it anyway**. A submission must still belong to its original conversation and be eligible for delivery. | [Save receipts](../src/main/saveQueueCore.ts), [store](../src/main/store.ts) and [note](../src/renderer/src/components/QueueSkippedNote.tsx) |
| A direct helper message was sent without a reply | Marks the message for explicit retry. Check the thread before pressing **Retry**. | [Queue startup](../src/main/queue.ts) and [thread delivery](../src/main/threadDirect.ts) |
| An engine outbox was already dispatching | Checks its own receipt or transcript evidence where available. Inconclusive delivery stays uncertain. A present outbox can complete independently of a held note. | [Dispatch core](../src/main/claudeDispatchCore.ts), [Claude](../src/main/accountAuto.ts) and [other runtimes](../src/main/orchestratorOutbox.ts) |
| A job snapshot is behind its timeline | Applies later numbered events. Preserves unreadable records and torn lines before replacement. A newer job schema makes the project's job store read-only. | [Job store](../src/main/jobStoreCore.ts) |
| A worker has used its automatic recovery attempt | Retains a separate claim across restarts. An unreadable claim file prevents automatic redispatch. | [Recovery ledger](../src/main/workerRecoveryCore.ts) |

The queued-chat safeguard covers handoff to Evani's local state. A saved outbox confirms local persistence only. An engine or hosted service can have its own acknowledgement and retry rules.

## Inspect a damaged profile

1. Quit the client, including any tray instance. Preserve a private copy of the complete profile, including backups and temporary files. Account configuration, external transcripts and project files may live elsewhere.
2. Check `logs/settings-recovery.log` locally. Compare the affected store's modification times. Do not post the log, queue contents, key stores or transcripts to a public issue.
3. [Settings](../src/main/stateFileCore.ts) can restore a whole `.last-good` copy. [Activity](../src/main/activityFileCore.ts) also considers whole temporary saves. Damaged originals use `.corrupt-<time>`. A recovered copy can predate recent work.
4. [Message queues](../src/main/messageQueueStoreCore.ts) keep the project-keyed JSON format. A damaged file is copied to `message-queue.json.unreadable-<time>` before replacement. The three newest distinct unreadable copies are kept. Healthy project queues remain usable when a sibling is damaged. An unreadable file, an unrecognized version or a failed preservation attempt blocks edits to that store. Resolve access or use a compatible version, then restart.
5. For a damaged project, inspect a copy offline and compare its individual messages with the actual conversation. Recover only missing text and attachments through the application. Avoid restoring an entire old queue or carrying grants and recovery receipts between accounts.

## Compatibility and tests

The optional `interrupted` field on a held message preserves delivery context. There is no bulk migration. Older clients see an ordinary skipped message and will not automatically dispatch it. Resolve outstanding handoffs on the newer client before downgrading, since an older client's manual restore can lose the submission linkage. Preserve a backup before changing versions.

Run `node --test tests/messageQueue.test.mjs tests/recovery.test.mjs` to simulate corrupted profiles, failed writes, delayed acknowledgements, explicit retries and version rollback. The tests use temporary directories and synthetic messages.
