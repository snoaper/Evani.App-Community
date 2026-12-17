[Home](../README.md) / [Architecture](architecture.md) / Recovery

# Recover interrupted work

Start by checking the conversation and the worker's latest activity. A message can have reached its destination even when the confirmation never arrived. If the work appears there, let it continue or ask for its status. Sending the same request again may repeat work.

## What happens at startup

| Evidence | What Evani does | Where to check |
| --- | --- | --- |
| A chat entry was queued and delivery had not begun | Keeps its position and waits for normal readiness and pause rules. | [Queue controller](../src/main/queue.ts) |
| The app was handing a queued entry to an engine outbox | Keeps an unconfirmed entry in the existing held-message list until the relevant settings revision is saved. After an interruption check the chat before choosing **Send it anyway**. A submission must still belong to its original conversation and be eligible for delivery. | [Save receipts](../src/main/saveQueueCore.ts), [store](../src/main/store.ts) and [note](../src/renderer/src/components/QueueSkippedNote.tsx) |
| A direct helper launch was interrupted, or the helper ended without confirming receipt | Shows **Check delivery** and keeps the original text and pictures. Check the thread and any work already done before pressing **Retry**. **Dismiss** hides an unconfirmed entry and cannot stop a running job. | [Delivery receipts](../src/main/threadReceiptCore.ts) and [thread delivery](../src/main/threadDirect.ts) |
| A helper acknowledged the message before the interruption | Keeps it delivered. A reconnected helper can acknowledge the same attempt. An older attempt cannot confirm a later retry. | [Queue controller](../src/main/queue.ts) |
| An engine outbox was already dispatching | Checks its own receipt or transcript evidence where available. Inconclusive delivery stays uncertain. A present outbox can complete independently of a held note. | [Dispatch core](../src/main/claudeDispatchCore.ts), [Claude](../src/main/accountAuto.ts) and [other runtimes](../src/main/orchestratorOutbox.ts) |
| A job snapshot is behind its timeline | Applies later numbered events. Preserves unreadable records and torn lines before replacement. A newer job schema makes the project's job store read-only. | [Job store](../src/main/jobStoreCore.ts) |
| A worker has used its automatic recovery attempt | Retains a separate claim across restarts. An unreadable claim file prevents automatic redispatch. | [Recovery ledger](../src/main/workerRecoveryCore.ts) |

The queued-chat safeguard covers handoff to Evani's local state. A saved outbox confirms local persistence only. An engine or hosted service can have its own acknowledgement and retry rules.

For a helper, Evani saves a non-sending reservation before starting the engine. A launch, a confirmed receipt and the end of the turn are separate events. The end of a turn does not prove that the task succeeded. A known pre-launch wait can retry automatically. A positively identified missing conversation can take the replacement route. A timeout after launch or a failed local status save leaves the original reservation in place. If the engine consumed the input before the interruption, an explicit retry can repeat work. A later Stop takes priority over an earlier queued reply.

## Inspect a damaged profile

1. Quit the client, including any tray instance. Preserve a private copy of the complete profile, including backups and temporary files. Account configuration, external transcripts and project files may live elsewhere.
2. Check `logs/settings-recovery.log` locally. Compare the affected store's modification times. Do not post the log, queue contents, key stores or transcripts to a public issue.
3. [Settings](../src/main/stateFileCore.ts) can restore a whole `.last-good` copy. [Activity](../src/main/activityFileCore.ts) also considers whole temporary saves. Damaged originals use `.corrupt-<time>`. A recovered copy can predate recent work.
4. [Message queues](../src/main/messageQueueStoreCore.ts) use `message-queue.json` and the adjacent `message-queue.json.d` directory together. Keep both in the same backup. A damaged legacy file is copied to `message-queue.json.unreadable-<time>` before replacement. The three newest distinct unreadable copies are kept. A damaged project record or missing or damaged picture isolates that project. An inaccessible or unknown marker, missing generation or failed preservation attempt blocks the store. Resolve access or use a compatible version, then restart.
5. For a damaged project, inspect a copy offline and compare its individual messages with the actual conversation. Recover only missing text and attachments through the application. Avoid restoring an entire old queue or carrying grants and recovery receipts between accounts.

## Compatibility and tests

On the first saved change, Evani writes the valid legacy projects and their pictures to a new directory. Its last atomic write changes `message-queue.json` from the legacy project map to a version 2 marker naming that directory. Until the switch, the old file is authoritative. Afterwards, only the named directory is read. A non-empty legacy snapshot stays in that directory as `legacy.json` for offline inspection. Treat it and any abandoned staging files as private, potentially stale data. Never copy them back as a live queue.

For a downgrade, stop all instances and keep a separate backup. From a current checkout with Node 24, export the latest committed queue to a **new file outside the profile**.

```powershell
node scripts/export-queues.mjs "C:\path\to\closed-profile" "C:\private-backups\current-queue.json"
```

The export refuses damaged or unknown data and existing output files. It restores inline attachments, leaves uncertain messages on manual retry, and omits the new attempt identifiers. Verify the output before using it as `message-queue.json` in a separate copy of the closed profile for the older client. Keep the original marker and directory together. Older clients cannot reconcile late helper acknowledgements. Resolve outstanding handoffs on the newer client whenever possible.

Run `node --test tests/messageQueue.test.mjs tests/queueFiles.test.mjs tests/queueAsync.test.mjs tests/threadReceipts.test.mjs tests/recovery.test.mjs` to check corrupted profiles, interrupted migration, stalled writes, process exits, delayed acknowledgements, explicit retries and downgrade export. The tests use temporary directories and synthetic messages.
