// 5 Whys reports that never reached the chat (2026-10-24 evening to 2026-10-25 morning): their requests
// had "Root cause first (5 Whys): on." in the confirmed brief, but the app read the switch from the
// owner's own words, so their workers were never told to post a card (rootCauseCore.ts requestFlagged).
// Each card below is made from that worker's own final report (its root cause, in its words, made
// plain); nothing was added. The reports recorded no step-by-step evidence, so the whys carry no
// Proven / Best guess labels. rootCause.ts delivers them once (MISSED_ROOT_CAUSES_MARKER), each under
// the owner's request message, with the comment box going to that worker's thread.
// Requests with no card here: see docs/audits/2026-10-25-five-whys-delivery.md.

import type { RootCauseBranch } from '../shared/fiveWhys'

export const MISSED_ROOT_CAUSES_MARKER = 'missed-5-whys-2026-10-25'

export interface MissedRootCause {
  projectId: string
  submissionId: string // the request (and the owner's message in the chat)
  agentId: string // the worker that did the work
  worker: string // its task title, if its thread is gone
  problem: string
  branches: RootCauseBranch[]
  fix: string
  details: string
  at: number // when its report came in
}

const from = (task: string, run: string, when: string) =>
  `Recovered from the final report of "${task}" (${run}, ${when}). The 5 Whys switch was on for this request, but the worker was never told to post a card (the switch was read from the owner's words, not the confirmed brief). No step-by-step evidence was recorded, so the whys carry no Proven / Best guess labels.`

export const MISSED_ROOT_CAUSES: readonly MissedRootCause[] = [
  {
    projectId: 'p-app',
    submissionId: '2ebd5cf7-c995-400c-a19c-7e99522f3834',
    agentId: 'a50d40cd63b050c8c',
    worker: 'Triage startup bug report against 0.2.11',
    problem: 'A customer’s Evani.App showed as running in Task Manager but never opened its window.',
    branches: [{
      whys: [
        'The app stopped partway through starting, before it could open the window.',
        'While starting, the part that handles paused work looked at the list of chats before that list had been set up.',
        'This only happened with a saved usage pause, because two parts of the app load each other and one was not ready yet.',
        'The error was not shown, and the outer app kept waiting forever, so nothing ever appeared on screen.'
      ],
      root: 'A start-up check ran before the app had finished loading, and a failed start had no screen to fall back on.'
    }],
    fix: 'The check now waits until everything has loaded. If starting ever fails, a recovery screen appears with Try again, start without the last session, reset the window and copy a bug report. Holding Shift while opening the app brings it up too.',
    details: from('Triage startup bug report against 0.2.11', 'a50d40cd63b050c8c', '2026-10-24 evening') + '\nWorker: usage-pause module read the chat list at load through an import cycle while chat.ts was still loading; the rejection only failed the engine start promise and the shell waited. Same code in 0.2.9 to 0.2.11. Also covers "Fix running-but-invisible window on Windows" (a9cad8c80b6926999), whose worker stopped before writing its analysis.',
    at: Date.parse('2026-10-24T21:40:00Z')
  },
  {
    projectId: 'p-app',
    submissionId: 'feb06e14-414c-4402-a4de-1ddc4b557efb',
    agentId: 'a3c86e48a6dac6ec5',
    worker: 'Diagnose intermittent renderer jank on desktop',
    problem: 'The whole app, robot mascots included, froze for about a second every 20 to 30 seconds.',
    branches: [{
      whys: [
        'About every half minute the app re-checked all the files tied to sent messages at the same moment, 600 to 1,500 of them.',
        'Each of those re-checks includes a safety check on the keys folder that costs a little under a thousandth of a second per file.',
        'All of them ran in one go, so each round froze the app for 1.6 to 2.2 seconds and nothing on screen could move.'
      ],
      root: 'A safety step was done for every one of those items in one go instead of a few at a time.'
    }],
    fix: 'The re-checks are now spread out, at most 16 at a time, including the ones left over between rebuilds. In testing the worst pause dropped from about 1.5 seconds to under a tenth of a second.',
    details: from('Diagnose intermittent renderer jank on desktop', 'a3c86e48a6dac6ec5 and its carry-on worker', '2026-10-24 night') + '\nWorker: promptStageFiles.ts re-validated every file in the sent-message views per rebuild; keyFolder check about 0.75 ms per file. Measured: 1,525 ms rebuild before, 85 ms after; longest window task 104 ms.',
    at: Date.parse('2026-10-24T22:30:00Z')
  },
  {
    projectId: 'p-app',
    submissionId: '5618b411-346c-48c2-8047-6d7265822b03',
    agentId: 'a6a98db7dd2d09290',
    worker: 'Fix uninitialised parent-stages main-process crash',
    problem: 'An error box about a problem in the main part of the app popped up six times in a row.',
    branches: [{
      whys: [
        'While a shared review runs, the app checks once a second whether the request it is reviewing is still current.',
        'The review remembers that request by project, account and number, once, when it starts.',
        'While it ran, the project moved to another account, so the request’s saved settings were stored under the new account.',
        'The check then found nothing and crashed instead of answering "not ready yet", and the review’s clean-up failed the same way.'
      ],
      root: 'The review kept looking for its request under the account it started with, and a missing record made it crash.'
    }],
    fix: 'A missing record now counts as "not ready yet", the clean-up finds the request where it lives now, and problems in the once-a-second check are noted without stopping it. A review cut short is never counted as passed; it runs again.',
    details: from('Fix uninitialised parent-stages main-process crash', 'a6a98db7dd2d09290', '2026-10-24 22:38') + '\nWorker: promptStagesCore lookup by promptKey (project, owner, submission) taken at review start; prepareClaudeAccountMove rewrites owners. Six errors 19:39:23 to 19:39:36; "Full code audit" review left marked reviewing.',
    at: Date.parse('2026-10-24T20:38:35Z')
  },
  {
    projectId: 'p-app',
    submissionId: '710a91a3-e2a9-417a-8d7c-86b528324b49',
    agentId: 'aef6748675b41dd35',
    worker: 'Capacity gate never re-checks after usage drops',
    problem: 'Work stayed held with a card saying the Claude bundle couldn’t take more work, even after usage had dropped back down.',
    branches: [{
      whys: [
        'Held work was only looked at again when a new usage reading came in.',
        'A known reset (one account went from 85% to 0%) and reserved work being let go never started a new look.',
        'Room reserved for paused, archived or replaced workers also kept counting as work in progress until a restart.'
      ],
      root: 'The app decided once that there was no room, then waited for a signal that never came.'
    }],
    fix: 'Held work and its cards are now checked again when usage changes, when reserved work is let go and just after each known reset. Old reservations stop counting, and only projects with work really waiting get the card, which clears itself.',
    details: from('Capacity gate never re-checks after usage drops', 'aef6748675b41dd35', '2026-10-24 night') + '\nWorker: claudePlacement re-check only on new usage samples; cards settled only when work restarted in the same project; usage pause offered the card to every project on the paused account. Full write-up in docs/audits.',
    at: Date.parse('2026-10-24T23:00:00Z')
  },
  {
    projectId: 'p-app',
    submissionId: 'e62cfd12-df30-4efd-9a6b-2d87d84be3d6',
    agentId: 'a76cb36ec35d7a1f1',
    worker: 'Stale thread resurfacing in Pending action',
    problem: 'An old request, "Provider account bundles on Automatic", kept showing in Pending action with "None of my helpers delivered a result."',
    branches: [{
      whys: [
        'It had not come back: it had been sitting there since its last helper dropped out of the saved history.',
        'Its reply finished on 22 October, but its shared review was still marked out of date.',
        'A rule keeps requests whose helper history was cleared out of Pending action, and that leftover review mark overrode it.'
      ],
      root: 'A leftover out-of-date review mark kept an old, finished request in Pending action.'
    }],
    fix: 'Old finished requests with no helper history left now move to Archived by themselves, with a note saying why, and stay there after a restart. Retry still works there, and Restore brings one back for good.',
    details: from('Stale thread resurfacing in Pending action', 'a76cb36ec35d7a1f1', '2026-10-25 07:38') + '\nWorker: requestRowCore stale-history rule overridden by a qq "stale" stage; auto-archive added in threadTidy with a saved Restore.',
    at: Date.parse('2026-10-25T07:38:13Z')
  },
  {
    projectId: 'p-app',
    submissionId: '98befa68-b9d2-4d30-aa0e-c874ab3e7c2f',
    agentId: 'ac24c46ad875701d3',
    worker: 'Raise sidebar bottom dock for notifications',
    problem: 'The drag line above "I’m away" in the sidebar seemed stuck, so the notifications had no room to grow.',
    branches: [{
      whys: [
        'The drag line was there and working, but it could only grow the area to the exact height of what was inside it.',
        'When everything already fitted, there was nothing to grow into, so it could not move up at all.',
        'It could also only take space from the small Chats section above it.'
      ],
      root: 'The notification area was capped at the height of its contents and could only borrow space from one small section.'
    }],
    fix: 'It now grows up to the window height less a fixed margin, takes the space from the project list (which keeps its usual minimum) and remembers the height you choose. Extra notifications scroll inside their own area.',
    details: from('Raise sidebar bottom dock for notifications', 'ac24c46ad875701d3', '2026-10-25 09:55') + '\nWorker: max height was the content height; now window height minus 290 px, project list min 130 px; 10-row cap removed.',
    at: Date.parse('2026-10-25T09:55:39Z')
  },
  {
    projectId: 'f0a103c4-7341-4d4a-a51d-c8087a303134',
    submissionId: 'f598e602-8f61-4ec1-b655-a042ae932b58',
    agentId: 'a3dc695c21aae2924',
    worker: 'Fix flicker, full ammo, rebalance world scale',
    problem: 'Shadows on the islands kept flickering in and out while sailing.',
    branches: [{
      whys: [
        'Island shadows only showed in a small patch near the ship.',
        'That patch was the area shadows are worked out in, a 52 metre square around the point the camera looks at.',
        'The game never set its own shadow area, so it got the engine’s starting size, meant for scenes a few metres across.',
        'With the camera over 100 metres back and islands 75 to 230 metres wide, islands sat at the edge of that square and faded in and out as it moved with the ship.'
      ],
      root: 'The game used a shadow area far too small for its world, so island shadows sat on its edge.'
    }],
    fix: 'The shadow area now reaches 140 metres around the camera’s aim, with its other shadow settings sized to match. Shadows stay on and the engine is unchanged.',
    details: from('Fix flicker, full ammo, rebalance world scale', 'a3dc695c21aae2924', '2026-10-25 09:15') + '\nWorker: directional light shadow camera left at the engine default (52 m); now 140 m with matching normal offset and bias. Committed locally in Broadside3D as 3fadbbe.',
    at: Date.parse('2026-10-25T09:15:46Z')
  }
]
