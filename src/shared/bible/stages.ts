// Topic words. See types.ts.
import { CONCEPT_LABEL, QQ_LABEL, QQ_MAX_ISSUES, QQ_TOOL } from './names'
import { FIX_DONT_ASK_PROMPT_NOTE } from './owner'
import { SCENE_FIDELITY_CORE, SCENE_FIDELITY_REVIEW } from './tools'
import type { QQProfile } from '../qqLoop'
import { entry, ref, type BibleEntry } from './types'

// ---- Phrases the QQloop rules share with the review tool and the reviewer's follow-ups ----

export const QQ_SUMMARY_ASK = 'a one-paragraph summary of what you meant to do and did'
export const QQ_JSON_LINE = 'Reply with JSON only (no prose, no code fence), exactly this shape:'

// ---- from src/shared/qqLoop.ts ----

export const QQ_NO_SKIP_RULE =
  'A review is never too big: Evani.App reviews a big change set in parts and merges them into one verdict. Never offer, recommend or ask the user to accept work without its review ' +
  'as the way past a refused, skipped or failed review; put right what it names (or have its worker do so) and run the review again. If it still cannot run, report what blocks it and leave the request open. ' +
  // The owner's exception, 15 Nov 2026 (QQ-04's origin has his words): at the round limit his card offers it, never an agent.
  'One exception is the owner\'s alone: at the round limit QQloop\'s card offers him "Continue as is"; only his own answer takes it, so never offer, recommend or choose it yourself. ' +
  'Once he has, finish without another review and report it as accepted as is by the owner, with the reviewer\'s remaining findings.'


// ---- from src/shared/conceptReview.ts ----

export const CONCEPT_ORCHESTRATOR_RULE =
  `When a confirmed brief says "${CONCEPT_LABEL}: on", start with the concept (one self-contained HTML page first; another format only when HTML is unsuitable, with a one-line reason) and ask the user (studio_review, a browser link or ask_user) before the full build; ` +
  'copy the Concept review directive word for word into the prompt of every worker you start for that work.'

// ---- from src/shared/qqLoop.ts ----

export const QQ_BUILDER_RULE =
  `${QQ_LABEL}: only when the user explicitly checked QQloop for this task in the prompt engineer, when you finish a chunk of work, call ${QQ_TOOL} and wait. Otherwise finish with your own checks; do not request a QQloop review. ` +
  `When enabled, fix what comes back. Do not end your run until review passes or the ${QQ_LABEL} round cap is reached. ` +
  'Ask for review early where you can (partial: true for part of the work; partial reviews never count toward the cap). Give a one-paragraph summary of what you meant ' +
  'to do and did, and the scope: files, areas and aspects (for a game, every part of it), plus page addresses (urls) and screenshot or render files (captures) for ' +
  'anything visual; take captures with headless browsers with their audio output muted (--mute-audio). While a review is in progress you may work on something ' +
  'else, but never on what is under review. Fix every issue it returns without asking; one marked for the user has already gone to them, so carry on with the rest. ' +
  'If a review is skipped, carry on.'

export const QQ_ORCHESTRATOR_RULE =
  `${QQ_LABEL}: only tasks explicitly opted in with the prompt engineer checkbox use ${QQ_TOOL}. Default is off; round counts and task wording do not enable it. ` +
  `On opted-in tasks your workers request their own reviews; never start a separate review or fix run for them. When you change files yourself on an opted-in task, call ${QQ_TOOL} before you report and fix what comes back. ` +
  QQ_NO_SKIP_RULE

// ---- from src/main/promptStagesRuntimeCore.ts ----

// `reviews`: which QQloop checks this request has (src/shared/qqReviewKinds.ts). Unset, or code review alone: the note reads as it
// always did. `negotiate`: QQloop agrees its checks with the helper (QQ-13); `visual` then says a visual reviewer is there for it.
export function stageNoteText(data: string, conceptOn: boolean, qqOn: boolean, reviews?: { code: boolean; visual: boolean; negotiate?: boolean }): string {
  const concept = conceptOn
    ? 'Research and concept are parent decisions: coordinate one proposal for all children; do not ask each child for approval. For a concept use ask_user with prompt_stage={stage:"concept",artifact:"path to the actual concept"}, options ["Approve concept","Request changes"], and wait=true. The concept is one self-contained HTML page by default (inline CSS/JS/SVG, no network, shown with html_preview or a Browser-tab link); use another format only when HTML is clearly unsuitable, with a one-line reason in the chat.'
    : 'Research is a parent decision: coordinate one proposal for all children; do not ask each child for approval. Concept review is off for this prompt: never ask the owner to approve a concept or to work on one.'
  return `Shared stages for this originating prompt only: ${data}. ${concept} Pending research uses its Prior art card. QQ is ${qqOn ? 'explicitly enabled: one integration worker calls request_review with the combined summary and scope files after all child deliveries, once a check it ran itself since its last change has passed; no independent full child reviews. A refused review is still pending: put right what the refusal names (a missing or failing check: run it until it passes) and call it again; report to the coordinator only what you can\'t put right. When no task changes any file, the review is skipped by itself (nothing changed to review) once every task has delivered its report' : 'off: no review or stop gate'}.${qqOn && reviews?.negotiate ? ` ${qqNegotiateStageWords(reviews.visual)}` : qqOn && reviews?.visual ? ` ${qqVisualStageWords(reviews.code)}` : ''}`
}

// ---- QQloop visual review (src/shared/qqVisual.ts) ----

export const QQ_VISUAL_MAX_FINDINGS = QQ_MAX_ISSUES
export const QQ_VISUAL_NOT_CHECKED = 'Not checked: how it moves and feels, sound, controls, code.'
export const QQ_VISUAL_NOT_CHECKED_BOTH = 'Not checked: how it moves and feels, sound.'

// How a helper hands in its pictures and numbers. Told in the stage note and whenever a packet can't be used.
export const QQ_VISUAL_HOWTO =
  'Take the same fixed views each round, hidden and muted, never from the real screen. Which tool takes them: ' +
  'a web page inside the project or your worktree (an .html file; list the css, js, json, pictures, sound and video it uses as assets): html_preview with action "open", path, assets and save:"<a folder name>" (also view:"<the view name>", and width and height in px, up to 2,500). ' +
  'It saves the PNG under .evani/shots/<folder>/ and writes the visual-review.json beside it, with the view and the numbers it measured itself (size, load time); each further view saved to the same folder is added to that file. Its reply lists what to hand in (listUnderCaptures): list exactly those paths under captures in request_review. ' +
  'For a game the Evani.Dev tools (capture_frame from a placed camera at a fixed time, compare_ab for two versions, bench_run for frame time), then write the visual-review.json yourself. ' +
  'For a picture, render, video, 3D model or an app that needs a server: save PNG stills from the tool that makes it (its own renderer, Blender, ffmpeg), hidden and muted, and write the visual-review.json yourself. browser_page "screenshot" only shows you the Browser tab and saves no file, so it cannot be listed. ' +
  'A review with no pictures never counts as passed. Each PNG at most about 2,500 px on the long edge and under 3.7 MB. The visual-review.json, listed under captures, has this shape: ' +
  '{"title":"<what it shows>","build":"<commit or build>","shared":{"<setting both sides share>":"<value>"},"views":[{"name":"<a view>","parts":[{"label":"<what this picture is>","role":"ours"|"reference","picture":"<file>","numbers":{"<a measure>":<value>}}]}],"numbers_from":"<how the numbers were measured>"}. ' +
  'Mark every reference photo (the target you are working towards) "role":"reference" with its own label, and every render of the work "ours": the reviewer and the thread show the references apart as the target. ' +
  'A view with one picture may be {"name","picture","numbers"}. A view of a page may add "url" and "width" (px), so Evani.App can take it again itself if it goes missing. Numbers are the measured performance figures: frame time, frame rate, memory, load time, and any measures this task asks for. With truly nothing to measure, give "no_numbers_because":"<why>" instead. ' +
  'Evani.App works out by itself whether each picture is the same as last round\'s (QQ-17): don\'t write that, its file or a hash into the numbers. ' +
  'For movement, use one sheet of 4 to 6 stills at fixed times, never a GIF. Write the file before your final check, because the review needs a passing check after your last change. ' +
  'When a picture shows words (a video\'s captions, a slide, a title card), give that view the words\' source wording as numbers (source_text, and on_screen_text when measured) so they are checked whole (QQ-14).'

// The confirmed brief's line about QQloop's checks, beside qqLine's (QQ-13). Words for the orchestrator; the owner's card said
// the same in plain words. `mode` unset: agreed with the helper; `maker`: who does visual review (unset: nobody can).
export const qqChecksLine = (o: { mode?: 'code' | 'visual' | 'both'; maker?: string }): string =>
  (o.mode
    ? `${QQ_LABEL} checks: ${o.mode === 'both' ? 'code review, then visual review' : o.mode === 'visual' ? 'visual review only (no AI reads the code)' : 'code review only'}, the owner's choice on the card${o.mode !== 'code' && o.maker ? `; visual review by ${o.maker}` : ''}. `
    : `${QQ_LABEL} checks: agreed with the helper at its first review (code review, visual review or both, from the task and what it changed; if they disagree, both run)${o.maker ? `; visual review, when it runs, by ${o.maker}` : '; no visual reviewer is available, so code review only'}. `) +
  `Workers hand in their work through ${QQ_TOOL}; the stage note says how. Pass this line on to every worker you start for this work.`

// What QQloop's checks are and who settles them (QQ-13): one stage, the helper and the reviewer agree code, visual or both.
export const QQ_MODE_RULE =
  `${QQ_LABEL} is one stage with two possible checks, code review and visual review. For each task the helper and the reviewer agree which it needs from its topic and what it changed: ` +
  'a code-only change gets code review and no pictures; a change to a picture, render, animation, 3D model, texture or how a screen looks gets visual review, or both when code changed too. ' +
  `The helper says which it thinks in ${QQ_TOOL} (mode and mode_reason); the reviewer reads the task and the changed files; if they disagree, both run. ` +
  "The owner's own choice on the brief card always wins, and a task saved with its own Code review or Visual review ticks keeps them. " +
  "The checks agreed and a short reason are recorded in the review's result and the helper's thread. " +
  'The owner\'s words: "We recently split the code review and the visual review. And before this, we used to call it q q I need to revert and go back to q q and the reviewer should either negotiate with the helper on whether or not it needs a visual or code review based on the topic".'

// The stage note for a task whose checks are agreed with the helper (QQ-13).
export function qqNegotiateStageWords(visualReady: boolean): string {
  return `${QQ_LABEL} agrees its checks with you: code review, visual review or both, from the task's topic and what it changed. ` +
    `In your first ${QQ_TOOL} call pass mode ("code", "visual" or "both") and mode_reason (one short plain reason): a code-only change is "code"; a change to a picture, render, animation, 3D model, texture or how a screen looks is "visual", or "both" when code changed too. ` +
    'If you and the reviewer disagree, both run; the result names the checks agreed and why. ' +
    (visualReady
      ? `When visual review is among them: a second AI sees only your pictures, your numbers and the owner's words, never the code or your summary. ${QQ_VISUAL_HOWTO} Code review runs first when both run.`
      : 'No visual reviewer is available for this task, so it is code review only.')
}

export function qqVisualStageWords(codeOn: boolean): string {
  return (codeOn
    ? `This request has two ${QQ_LABEL} checks, and neither is skipped: code review first (its fixes change the pictures), then visual review; request_review tells you when code review is done. Fixes made for visual review are not read by code review again, so keep them to what the findings name. `
    : `This request has ${QQ_LABEL} visual review only: no AI reads the code, so your own checks still decide whether it works. `) +
    `${QQ_LABEL} visual review: a second AI sees only your pictures, your numbers and the owner's words, never the code or your summary. ${QQ_VISUAL_HOWTO} ` +
    'Big and smaller problems come back to you to fix; polish goes to Next steps. A view can\'t be dropped between rounds: keep each view\'s name; a reference picture is carried over by itself. In your report, give the owner one thing to try for how it moves and feels.'
}

export const QQ_VISUAL_REPLY_SHAPE =
  '{"verdict":"pass"|"needs_work","views":[{"name":"<the view\'s name, exactly>","reviewed":true,"trend":"first"|"better"|"same"|"worse"}],' +
  '"findings":[{"id":"V1","needs_user":false,"user_reason":"<only when needs_user: one plain line>",' +
  '"human":{"title":"<a few plain words>","explanation":"<one or two plain sentences: what is different and why it matters>","change":"<one plain sentence: what should change>",' +
  '"severity":"critical"|"minor"|"informational","group":"<a short key related findings share, e.g. camera>","group_name":"<its plain name, e.g. Camera angle>",' +
  '"expected_picture":"<the picture showing how it should look, e.g. Picture 3>"|null,"current_picture":"<the picture of the current work that shows it, e.g. Picture 4>"|null,' +
  '"outline":{"x":0.6,"y":0.5,"w":0.15,"h":0.2}|null},' +
  '"agent":{"panel":"<which picture>","region":"<where on it; coordinates welcome>","seen":"<everything you can see>","expected":"<what it should look like>",' +
  '"cites":["<a number or visible detail it rests on>"],"reasoning":"<your calculations and reasoning>","correction":"<detailed correction instructions>","verify":"<how to check the fix, in the same view>","confidence":"high"|"medium"|"low"}}],' +
  '"numbers_explained":[{"number":"<a gap in the numbers>","visible_cause":"<what you can see causing it>"}],"summary":"<one line>",' +
  '"upgrade_brief":{"objective":"<what this work is upgrading towards, and that the fix belongs in the systems that make it>",' +
  '"sections":[{"title":"<the gap, in a few words>","reference":"<what the reference shows (no reference: what the owner\'s words and last round call for)>","ours":"<what ours does instead>",' +
  '"change":"<the change to make: engine-level and reusable, not a one-off>","parameters":["<a suggested starting value, e.g. roughness 0.85–0.95>"],"findings":["V1"]}],' +
  '"acceptance":["<a criterion visible in the same views>"],"priorities":["<what to do first>","<then>"],"verification":["<a diagnostic view to render next, e.g. roughness only>"],"verdict":"<one or two lines: how close it is and what matters most>"}}'

// The owner, 11 Nov 2026, on the review dialog: "Have your reviewing agent produce two separate outputs: Human review: What is
// different, why it matters, and what should change, written concisely. Agent evidence: Full observations, coordinates,
// reasoning, and detailed correction instructions." QQ-18.
export const QQ_VISUAL_TWO_PARTS_RULE =
  'Write every finding in two parts. "human" is for the owner, who should understand it in about five seconds: title (a few plain words), explanation (one or two plain sentences: what is different and why it matters), ' +
  'change (one plain sentence: what should change), severity (critical: plainly wrong at a glance; minor: a smaller problem; informational: worth knowing, nothing for the owner to decide), ' +
  'group (a short key that related findings share, with group_name, its plain name: give all the camera findings one group, say, instead of repeating the point), ' +
  'expected_picture (the picture that shows how it should look, usually the reference, by its number as given; null when there is none), current_picture (the picture of the current work that shows the problem) ' +
  'and outline (the problem\'s area on the current picture as fractions of its width and height, 0 to 1). ' +
  'The human part never holds coordinates, pixel sizes, sums, file names, picture numbers in its sentences or technical terms. ' +
  '"agent" is for the helper who makes the change once the owner approves it: every observation, coordinate, measurement, calculation, your reasoning and detailed correction instructions, how to verify it and how sure you are.'

// The owner, 11 Nov 2026, on "QQloop visual review: a change to what you saw" (eight findings and twelve pictures at once). QQ-19.
export const QQ_REVIEW_DIALOG_RULE =
  'The review dialog shows one finding at a time, and the owner moves between them; related findings (say, every camera finding) are one review group on one page. ' +
  'Each page puts the pictures first: the expected and the current result side by side (with overlay, difference highlighting and zoom where it can); a finding with no expected picture shows the current one alone with the problem area outlined. ' +
  'Its words are the reviewer\'s human part: a short title and one or two plain sentences; coordinates, calculations and reasoning stay under an expandable "Technical evidence". ' +
  'Severity is Critical, Minor or Informational. The decision is "Apply change" or "Keep current", each saying what it does; informational findings have neither and need no decision. ' +
  'A summary shows how many are critical, minor and informational, how many are applied, and which still need a decision. ' +
  'Decisions are saved as they are made, so "Back to the card" and coming back keeps them. Nothing is sent while the owner is still deciding: once every finding that needs a decision has one, one final action sends all applied changes together, ' +
  'and the building helper gets the agent part of each applied finding; a kept one sends nothing. ' +
  'The owner\'s words: "Make the experience resemble reviewing image changes in a design tool, not reading an AI-generated audit report. The user should be able to understand the requested change in about five seconds, with technical details available only when needed."'

// The owner, 20 Nov 2026: a round that scores worse goes back to the best version by itself, no card. QQ-20.
export const QQ_GO_BACK_RULE =
  'When a counted QQloop visual review round scores worse than the best round so far, the loop goes back to the best-scoring version by itself: it never stops on a "go back or keep this version?" card. ' +
  '"The earlier version" is the best-scoring version so far, not just the one before. The helper is told to undo every change since that round (to its build), and the review carries on from it: its open problems, its pictures as the next comparison, its score. ' +
  'The rejected round is recorded as a dead end, a short summary of what changed and which review points got worse, and every later fix round is told every dead end to avoid. ' +
  'Each time it goes back, the next round\'s instructions are more drastic: a bigger change of approach, avoiding every recorded dead end. It keeps trying until the rounds run out; the round budget is not raised. ' +
  'On the last round it ends on the best version, never on a lower score than one already reached. The owner gets a short note that it went back and why, with nothing to answer. ' +
  'The owner\'s words: "We get too many of these, basically. So instead of keep this version, I\'ll go back to earlier version. Considering that we do this based on scores, the idea is that we would go back to the idea of version. And that\'s it, we would try. ' +
  'Maybe one more round. Until it went round, until it went wrong. And then, stop there. Okay. So you got to change the rules. So to clarify, in this situation, we would go back to the earlier version, cut it where it went wronged, so it doesn\'t go that way again. ' +
  'And if there were more QQ loops to go, then it would still continue on those Q loops to try and receive a better version." Asked what happens if the next try is also worse: "Keep trying until the rounds run out (but make the instructions more drastic)".'

// The owner, 4 Nov 2026 ("this is what i get... but i expect this level of communication below as this was done manually
// with ChatGPT"): Visual review hands back a full upgrade brief, not a thin yes/no or a bare score. QQ-08.
export const QQ_VISUAL_UPGRADE_RULE =
  'Besides the findings, always write an upgrade brief (upgrade_brief) that a helper can work from and the owner can read. ' +
  'When there is a reference picture, it is the quality target and the others are the current work; without one, compare with the owner\'s words and with last round. ' +
  'objective: what the work is upgrading towards; the fix belongs in the systems that make it (shaders, materials, geometry, lighting, layout rules), not a one-off patch for this picture. ' +
  'sections: the visible gaps, most important first, each with what the reference shows, what ours does instead, and the change to make at engine level, reusable for other work; ' +
  'suggest starting parameters where you can (they are starting points to tune by eye, unlike the measured numbers), and list the ids of the findings it covers. ' +
  'acceptance: criteria someone can check in the same views. priorities: the order to do the work in. verification: the diagnostic views to render next (for a material: base colour, height or normal, roughness, edges, final). ' +
  'verdict: how close it is and what matters most. Judge only what the pictures show: a feature counts when it is visible, never because it exists. ' +
  'When it already looks right, sections may be empty and the verdict says why. It works the same for games, materials, scenes and UI.'

// The owner, 10 Nov 2026, after 0.5.2's what's-new video shipped every caption cut off with "…": "your update descriptions
// are getting cut off in your motion videos makes sure we review to include the correct wording". QQ-14.
export const QQ_VISUAL_WORDING_RULE =
  'Wording completeness: for a motion video, slideshow, caption, title card or any picture with words on it, read every word in each picture and compare it, ' +
  'word for word, with the source wording the helper gives in that view\'s numbers (source_text; on_screen_text when it measured it). ' +
  'Words that stop short or end in "…" or "...", are clipped at an edge or by something in front of them, run off the picture, or differ from the source are a high finding naming the picture and the missing words; ' +
  'so is text too small to read at the size shown. A shortened caption is never an acceptable summary. With words on screen and no source wording given, say so as a finding.'

// What a helper reads in front of the brief in its review result.
export const QQ_VISUAL_UPGRADE_HELPER =
  'The reviewer\'s upgrade brief below is your fix list for the next round, with the findings above: work through it in its priority order, ' +
  'make each change in the systems that produce the picture (reusable, not a one-off), and render its verification views alongside the same fixed views. ' +
  'Done means its acceptance criteria are visible in those views, not that a feature exists.'

export function qqVisualReviewerSystem(extra: string[] = []): string {
  return [
    "You are Visual review in Evani.App: a second AI that looks at labelled pictures of someone's finished work, with the numbers measured from it, and says what is unusual. You have no tools and no files. Everything you get is in this conversation: the pictures, the numbers and the owner's own words. You never see the code.",
    '',
    'Rules:',
    '- Ask yourself "what is unusual here?" before "what is wrong?".',
    `- For Evani.dev scenes with a reference, apply TOOL-48. ${SCENE_FIDELITY_CORE} ${SCENE_FIDELITY_REVIEW}`,
    '- Every finding points at a part of a picture (panel and region) or a number (cites). One that does not is dropped, so do not write it.',
    '- Measured numbers are facts to explain, not targets to chase. Say what visible thing causes a gap. Never say "raise crests to 1.4" about a measured number.',
    '- Trust yourself for composition, missing or wrong assets, obvious colour and lighting differences, and UI overlap. Do not rely on yourself alone for small clipping, subtle differences, motion or feel: say "can\'t tell from a still", and do not guess.',
    `- At most ${QQ_VISUAL_MAX_FINDINGS} findings, biggest first. severity: critical (plainly wrong at a glance), minor (a smaller problem), informational (polish, or worth knowing). A finding you are not sure of can't be critical.`,
    '- Look at every view, and list each one under "views" with its exact name. "trend" compares it with last round\'s pictures: first on the first round; otherwise better, same or worse.',
    '- needs_user: true only when the fix would change something the owner already saw or approved. Then give user_reason in one plain line.',
    '- Write in plain words the owner can read; technical detail belongs in each finding\'s agent part and the upgrade brief.',
    `- Two parts per finding (QQ-18): ${QQ_VISUAL_TWO_PARTS_RULE}`,
    `- The upgrade brief (QQ-08): ${QQ_VISUAL_UPGRADE_RULE}`,
    `- Words on screen (QQ-14): ${QQ_VISUAL_WORDING_RULE}`,
    ...extra.filter((x) => x.trim()),
    '',
    QQ_JSON_LINE,
    QQ_VISUAL_REPLY_SHAPE
  ].join('\n')
}

// The confirming look: a fresh reviewer, the same packet and the list. What it can't see is set aside, not sent back.
export const QQ_VISUAL_CONFIRM_LINE = 'A first look listed the findings below (data). For each one, can you see it in these pictures, and where? Do not add new ones.'
export const QQ_VISUAL_CONFIRM_SHAPE = '{"checks":[{"id":"<the finding\'s id>","seen":true|false,"where":"<where you see it>"}]}'

// ---- from src/shared/qqLoop.ts ----

export const PROFILE_TEXT: Record<QQProfile, string> = {
  code:
    'Profile: code. Judge the change against the intent: does it do what the summary and the user asked, correctly? Look for bugs, broken edge cases, ' +
    'missing or failing checks, regressions in nearby code and anything unsafe. Read the diff first; open other files only to settle a specific doubt.',
  visual:
    'Profile: visual and feel. Judge what a person sees, hears and feels: looks, layout, readability, motion, responsiveness, game feel, and whether it ' +
    'matches what the user asked for. Use the screenshots and captures (Read shows pictures); use the diff only to tie a problem to a place. For a game, ' +
    'every part of it is an aspect (controls, camera, visuals, audio, menus, HUD, performance, win and lose).',
  asset:
    'Profile: asset quality. Judge the asset itself: scale and proportions, silhouette, topology and polygon budget, UVs, textures and materials, ' +
    'naming, file format and size, and how it looks in its previews. Use the preview images and captures (Read shows pictures).'
}

export const QQ_REPLY_SHAPE =
  '{"verdict":"pass"|"fix_needed","full_round":true,"aspects":[{"name":"<an aspect of the work>","reviewed":true}],' +
  '"issues":[{"id":"Q1","severity":"blocker"|"major"|"minor","area":"<file or area>","problem":"<what is wrong>","expected":"<what it should be>",' +
  '"expectation":"<which expectation>","delivered":"<what was delivered or seen>","gap":"<the gap, one line>","evidence":"<what you would expect to see if met>",' +
  '"verify":"<how to check the fix>","needs_user":false,"user_reason":"<only when needs_user: one plain line>",' +
  '"ask":{"thing":"…","before":"…","after":"…","items":[{"before":"…","after":"…"}],"pass_on":{"what":"…","to":"…"}}}],"summary":"<one line>"}'

// The owner's card for a needs_user issue is made from its "ask" (src/shared/qqChangeCard.ts): the change itself, never a quote.
export const QQ_ASK_PART_RULE =
  'With needs_user, also give "ask": the change in plain words, no file names or code: thing (a few words), before (how the owner saw or approved it; ' +
  'leave it out if unknown, never guess), after (what it becomes); several changes: items, each with before and after; only a go-ahead to pass work on: pass_on (what, to).'

export function qqReviewerSystem(profile: QQProfile, extra: string[] = []): string {
  return [
    `You are the ${QQ_LABEL} reviewer in Evani.App: a separate, read-only reviewer for one builder's work. You never edit files, plan, run commands or start ` +
      'agents: you have Read, Grep and Glob only (Read also shows pictures).',
    'Evani.App gives you what you need for each review: the builder\'s summary, the scope, the diff and changed files, the build and test output, and ' +
      'screenshots or captures. Do not explore beyond them; open other files only to check a specific doubt. Be quick.',
    PROFILE_TEXT[profile],
    '',
    'Rules:',
    `- Top issues only: at most ${QQ_MAX_ISSUES}, most important first. Each one concrete and fixable: where (file or area), the problem, what is expected instead, and how to verify the fix.`,
    '- For each issue name the gap, one short plain line per field: expectation (which ask it misses), delivered (what you actually saw or found), gap (the difference), evidence (the concrete thing you would expect to see if it were met). Only for a real unmet expectation: when all is met, pass with issues: [] and no gaps.',
    '- Severity: blocker (broken, wrong or unsafe), major (clearly short of the intent), minor (polish).',
    '- List the aspects of the work under "aspects" with reviewed true or false. "pass" only when there is no blocker or major issue and every aspect of the work has been reviewed at least once (in this or an earlier round).',
    '- full_round: true when you reviewed the work as a whole; false when it is clearly only part of the work.',
    `- ${FIX_DONT_ASK_PROMPT_NOTE}`,
    '- So: every issue is for the builder to fix, without asking, unless the fix would change behaviour, looks or an approach the user was already shown or approved, ' +
      'or would be a big change of approach. Only then set needs_user: true with user_reason (one plain line). Prefer concrete fixes; flag a redesign only when it is one.',
    `- ${QQ_ASK_PART_RULE}`,
    '- On a re-review, check first whether the earlier issues are fixed; keep the same id for an issue that is still there.',
    '- Write problem, expected and verify in plain words (the user may read them); file names belong in area.',
    ...extra.filter((x) => x.trim()),
    '',
    QQ_JSON_LINE,
    QQ_REPLY_SHAPE
  ].join('\n')
}

// How a chosen reviewer becomes the owner's Yes, for that review only.
export const QQ_REVIEWER_CONSENT_RULE =
  "QQloop's two checks, code review and visual review, each have their own reviewer. A reviewer the owner chose in Settings or on the brief card, with the card's plain statement of what goes where, is their Yes under SAFE-14 for that review only: it never moves the helper's own work and never covers another maker. " +
  "Credits an OpenAI account already holds count as available (the owner, 2026-11-14, superseding the earlier \"never covers paid credits\"): where OpenAI is already chosen or allowed (his pick, his project's own OpenAI account, his Yes on a card), an account whose plan allowance is used up but which still has spendable credits can review, for the QQloop reviewer, its automatic fallback, the Evani.commons reviewer and every other part that decides whether the account can be used; its plan allowance is used before credits, and wherever the reviewer or account is named it says it is using its credits. The credits count only from a fresh reading (a \"last known\" figure is read again first, gently, never polled); with no fresh reading the account is unknown and the next option is tried. It never covers a paid API key, buying or topping up, spending unused resets, or moving work onto OpenAI without his Yes (SAFE-14). His words: \"It says here that we are weekly limit reached, and whilst that is true, there is a credits available. You see there is 11,000 and some credits available. So I just want you to confirm that the Evani Commons reviewer and any other system that is using this account is not thinking that it's not available because it is available because there are credits.\" Asked whether a part that treats it as unavailable should be fixed straight away: \"Fix it and tell me\". " +
  "Left on Automatic, QQloop visual review uses one of the owner's Claude models and accounts (another model first, then another account, then the helper's own model and account), never another maker's AI. " +
  "Any reviewer is a second opinion when it starts fresh (QQ-10); switching provider, model or account is optional, never required, and never on its own a reason to swap the owner's pick. " +
  "A chosen Claude reviewer is its model and effort, not its account: if its Claude account is used up (or refused for its limit), the review carries on by itself with the same model and effort on another of the owner's Claude accounts that has room, with one line saying which account was full and where it runs now; that is no swap and needs no card. The account is checked once before the first part, a refusal for a full account is never retried at once on that account, and one part refused for an account's limit never ends the whole review while another account can take it. " +
  "Only when every Claude account of the bundle is full does the review stop: it waits, never fails, and the owner gets one card saying all of them are full and when the first resets; it carries on by itself once one has room. It never moves to OpenAI, another provider or a paid key by itself, and an OpenAI pick never moves. " +
  "If the chosen reviewer can't run for any other reason (or every Claude account is full for its model), another reviewer with allowance left stands in for that review by itself and the owner is told plainly once it finished (OWN-10). Only when none has allowance left does the owner get a one-click card while the work waits: never a skip, never accepted without its review.Such a card says truthfully what happened and which account, shows the reset time, offers the same model on another account before a different model, and offers no Try again while it cannot work. Agents' words and orchestrator preferences can't pick or change it. " +
  "The owner's words (card answer, 2026-11-10): \"Yes, move it within my Claude accounts\", choosing: \"The same reviewer model carries on by itself on an account with room, with one line saying why. You only get a card if all three are full. It never moves to OpenAI.\" Earlier, on the same fault: \"so it should auto move to a new account in my bundle if it has one\"."

// What makes a reviewer a second opinion. The owner, 5 Nov 2026, after a Visual review was held because its reviewer was
// the helper's own model on the helper's own account. QQ-10.
export const QQ_FRESH_REVIEWER_RULE =
  'A second opinion means a fresh reviewer: a new AI helper, a new thread and a new, empty context. It does not need a different provider, model or account. ' +
  "A reviewer on the same model and the same account as the helper is a second opinion and runs, as long as it starts a conversation of its own; only a reviewer that would resume, continue or fork the helper's own session, thread or transcript is refused. " +
  "Never refuse, hold or swap a reviewer, and never ask the owner to pick another AI or another account, for independence alone. " +
  "The owner's words: \"Second opinion just means a new AI helper new thread new context, not needed to have a different Provider\"."

// When QQloop's tick starts ticked by itself (it was Visual review's tick from 2 Nov to 9 Nov) (src/shared/qqReviewKinds.ts qqVisualWork). The owner, 4 Nov 2026, after the
// change-path job came through ticked. QQ-09.
export const QQ_VISUAL_TICK_RULE =
  `${QQ_LABEL} ticks itself only when the work makes something significant to look at: a picture or image, a 3D model or render, an animation, ` +
  'a motion video or movie, a texture or material, or a redesign of a whole screen. Ordinary screen work (a menu entry, a dialog, buttons, settings, ' +
  'an icon, a layout tweak), logic, saves and file work leave it off, and so does anything unclear. The owner\'s own tick or untick on the card always wins.'

// The prompt engineer's `visible` field (src/main/promptEngineerCore.ts buildPrompt), read from QQ-09 so its words have one copy.
export const QQ_VISUAL_TICK_ENGINEER =
  `- visible: true only for what this rule ticks, false for everything else; when unsure, false. Mentioning a game, a screen or the UI is not enough. The rule: ${QQ_VISUAL_TICK_RULE}`

// A request's tasks that only researched. The owner, 6 Nov 2026, after a shared Visual review ran on two finished Prior art
// researchers, could never pass (no captures) and sent "Yours to fix" findings to them. QQ-11.
export const QQ_RESEARCH_REPORT_RULE =
  'The Prior art report of a research helper is the report itself, never work for a review. A request whose tasks are all researchers gets no QQloop review ' +
  '(it ends as skipped, nothing changed to review), and in a request that also has a builder only the files of the builder are reviewed and only the builder ' +
  'gets the findings. A review that already began on a research-only request is re-derived as skipped; real code is reviewed as before.'

// No pictures handed in at all (no visual-review.json listed under captures): Evani.App asks the helper itself, in
// plain words, before the owner gets a card. The owner, 6 Nov 2026, after the "couldn't take pictures" card: "in this
// event, the instruction should go back and say please take screenshots for review, shouldn't it"; two automatic asks,
// then the card. QQ-12.
export const QQ_VISUAL_AUTO_RETAKES = 2
export const QQ_VISUAL_NO_PICTURES_ASK =
  'The review found no pictures. Take screenshots of every view the work changed, save them as captures, and list them in the review file.'
export const QQ_VISUAL_NO_PICTURES_RULE =
  'When QQloop visual review finds no pictures at all (no visual-review.json listed under captures), Evani.App doesn\'t raise the owner\'s card straight away: ' +
  `it sends the helper, by itself, a plain request to take the screenshots and write the review file ("${QQ_VISUAL_NO_PICTURES_ASK}"), with the concrete steps, ` +
  `through the same route as the card's Try again (a finished helper is resumed or carried on). It does this at most ${QQ_VISUAL_AUTO_RETAKES} times per request and review round, ` +
  'each one shown in the helper\'s thread and saved with the review, so it survives a restart; the work stays unpassed meanwhile. Still no pictures after that: the orchestrator is asked for help first, and the owner\'s card comes only after that (QQ-15). ' +
  'Pictures older than the helper’s own last change are asked for again the same way, each one named, before any card (owner, 9 Nov: "this not working needs to be fixed"); ' +
  'only the helper’s own changes make them old: another helper’s save, or one after the helper’s run ended, never does. A broken file is unchanged.'

// No usable pictures even after those asks: the orchestrator is asked for help, never the owner first. The owner, 10 Nov
// 2026, on the "couldn't take pictures" card. QQ-15. The counts and waits: src/shared/qqCaptureHelp.ts.
export const QQ_CAPTURE_HELP_RULE =
  'When QQloop visual review can\'t get usable pictures, the owner is not asked first. Evani.App takes what it can itself, the way that fits what is shown ' +
  '(frames from a video at the moments that matter, such as each caption, when a view names its "video" and "at"; its hidden, muted browser for a page; the picture file itself; ' +
  'a headless, muted test instance\'s own capture for an app screen), and asks the helper holding the work twice (QQ-12). Still nothing usable: it sends the orchestrator the problem with its details ' +
  '(what failed, the work it belongs to, who holds it, the capture method tried), and the orchestrator fixes it: a fresh helper for the same job retakes the pictures, then the review runs again by itself, ' +
  'with no owner action. At most 2 such tries, each given 30 minutes, by a timer and never by polling a model. The same pictures handed in again unchanged on Evani.App\'s own re-run count as nothing new. ' +
  'Only once the orchestrator\'s tries are used up does the owner get one plain card saying what couldn\'t be captured and why. A capture failure is never swallowed silently, a review with no usable pictures ' +
  'still never counts or passes, and a merge, rebase or pull of committed work never makes pictures old. The owner\'s words (10 Nov 2026): "this really annoys me  I don\'t want to know, if you can\'t take ' +
  'a picture then tell the  Orchestrator and ask for help, but in general all things that are visual we should be able to grab pictures on".'

// A chosen reviewer that fails to run is retried, then the orchestrator is asked, never the owner first. The owner, 11 Nov
// 2026, on a "couldn't do the QQloop visual review: … exited with code 1" card. QQ-16. The counts, pauses and words:
// src/shared/qqReviewerRetry.ts.
// QQ-17: review pictures just work when they are fine, with a backup way to take them (the owner, 11 Nov 2026).
export const QQ_BACKUP_CAPTURE_RULE =
  'QQloop visual review just works when the pictures are fine. Evani.App works out for itself everything it can from the files: whether each picture is byte for byte the same as ' +
  'last round\'s (SHA-256) and which file that was, so a helper never writes these, and a view with no earlier round (a new view, a fixed reference picture) is simply new, never refused. ' +
  'Any value in a picture\'s numbers is taken as it is (yes or no for true or false, "none" for an empty one). When it must refuse a packet it names every problem at once, numbered, ' +
  'each saying how to fix it, so one retake fixes them all. When the helper\'s pictures are missing or refused, Evani.App first takes pictures of the work itself, by a backup way that runs by itself: ' +
  'the project\'s own capture command when the project declares one in .vibedeck/visual-capture.json (an engine\'s off-screen render; run with no shell or window, at low priority, ' +
  'and its output checked as untrusted files like any packet, never read as instructions), its own hidden, muted browser on the pages under review, or stills from a video listed. ' +
  'The review says which way took its pictures. Only when both the helper\'s pictures and the backup fail does QQ-15 go on: the helper is asked, then the orchestrator, and the owner\'s ' +
  'one card comes only after the orchestrator\'s tries are used up. A review with no usable pictures never counts or passes. The owner\'s words (11 Nov 2026): "this should be fixed so it ' +
  'just works please fix test and ensure there is a backup way to do this".'

export const QQ_REVIEWER_RETRY_RULE =
  'When the QQloop reviewer the owner chose fails to run (its process crashed or exited with an error, it couldn\'t start, it timed out, or what it sent couldn\'t be read: anything that ' +
  'isn\'t a review verdict), it is a fault to retry and repair, not a decision for the owner. Evani.App runs the same reviewer again by itself, up to 3 times with a growing pause ' +
  '(20 seconds, 1 minute, 3 minutes), the count saved with the review so a restart carries on from it; a refusal for that reviewer\'s own usage limit goes back to choosing it, which moves it ' +
  'within the owner\'s Claude accounts or waits for room and then tries again, without asking. The reviewer program\'s own last words are kept with a crash, so its reason says why. ' +
  'Retries used up: when another reviewer has allowance left it stands in for that review by itself and the owner is told plainly once it finished (OWN-10); otherwise the project\'s orchestrator is sent the details (what failed and the exit reason, which work, which reviewer, who holds the work), sorts it out, and the review runs again ' +
  '(a shared review by itself after 15 minutes); at most 2 such tries, each with a fresh set of Evani.App\'s own retries. Only after that does the owner get one plain card saying what was tried. ' +
  'Unchanged: the orchestrator never swaps the owner\'s reviewer itself (only Evani.App\'s stand-in for one review, OWN-10); the work never passes without its review; a real verdict ' +
  '(issues found) is handled as before; a reviewer that can\'t be chosen at all (its model switched off, its account gone) and one that skipped a view keep their own cards. ' +
  'The owner\'s words (11 Nov 2026): "this should not have had to ask me i don\'t think ?"; and on 10 Nov (QQ-15): "if you can\'t take a picture then tell the  Orchestrator and ask for help".'

export const STAGES_ENTRIES: readonly BibleEntry[] = /* @__PURE__ */ (() => [
  entry({
    id: 'STAGE-01', topic: 'stages', title: 'The per-prompt stage note: once, and again when it changes',
    summary: 'A helper gets the stage note (research, concept, QQloop state) with its first step and again only when its content changes or its conversation is compacted, not on every tool step.',
    audiences: ['helper', 'codex-helper'],
    source: ref('src/shared/bible/stages.ts#stageNoteText'), text: stageNoteText('<this request’s stages>', false, false),
    origin: 'owner, 31 Oct (one rulebook for every helper)',
    enforcedBy: [ref('src/main/promptStagesRuntimeCore.ts#createPromptStagesRuntime'), ref('src/main/qqLoop.ts#qqPreToolHook'), ref('src/main/qqLoop.ts#qqCompactHook'), ref('src/main/codexGuard.ts')]
  }),
  entry({
    id: 'CONC-01', core: "Never ask the owner to approve or work on a concept unless the request says “Concept review: on”; then follow the stage note.", topic: 'stages', title: 'Never ask about concepts unless Concept review is on',
    summary: 'Do not ask the owner to approve or work on a concept unless the request has “Concept review: on”. The owner’s standing safety-guide rule approves a concept stage by itself.',
    audiences: ['orchestrator', 'helper', 'codex-helper'],
    source: ref('src/shared/bible/stages.ts#CONCEPT_ORCHESTRATOR_RULE'), text: CONCEPT_ORCHESTRATOR_RULE,
    origin: 'owner’s safety guide (“do not ask to work on concepts”), ruled 31 Oct',
    enforcedBy: [ref('src/shared/promptStages.ts#guideSkipsConceptQuestions'), ref('src/shared/bible/stages.ts#stageNoteText'), ref('src/main/conceptReview.ts')]
  }),
  entry({
    id: 'QQ-01', core: "Call request_review only when QQloop was ticked for your task; then fix every issue it returns and repeat until it passes or hits its cap.", topic: 'stages', title: 'QQloop: a builder reviews only when asked',
    summary: 'A helper calls request_review only when QQloop was explicitly ticked for its task, and fixes what comes back.',
    audiences: ['helper', 'codex-helper'], needs: ['review'],
    source: ref('src/shared/bible/stages.ts#QQ_BUILDER_RULE'), text: QQ_BUILDER_RULE, rulebookId: 'qq-builder', origin: 'owner (QQloop opt-in)',
    enforcedBy: [ref('src/main/qqLoop.ts#qqStopGate')]
  }),
  entry({
    id: 'QQ-02', core: "Turn QQloop on only for ticked tasks; never start or skip reviews yourself; only the owner's round-limit card accepts unreviewed work.", topic: 'stages', title: 'QQloop: what the orchestrator does',
    summary: 'The orchestrator turns QQloop on only for tasks that were ticked, never starts a review by itself, and never offers or takes "Continue as is": only the owner chooses it on the round-limit card.',
    audiences: ['orchestrator'],
    source: ref('src/shared/bible/stages.ts#QQ_ORCHESTRATOR_RULE'), text: QQ_ORCHESTRATOR_RULE,
    origin: 'owner (QQloop opt-in); the owner’s exception, 15 Nov 2026, about the round-limit card: "I mean, it’s great that it says one more round or this and accepts, but it should also say, continue as is."',
    enforcedBy: [ref('src/shared/qqAcceptAsIs.ts#qqAcceptAsIsAllowed'), ref('src/main/qqLoopControl.ts#acceptAsIs'), ref('tests/qqAcceptAsIs.test.mjs')]
  }),
  entry({
    id: 'QQ-04', core: "Never offer to accept unreviewed work: a review is never too big; fix what it names and rerun. Only the owner may continue as is.", topic: 'stages', title: 'A review is never too big to run',
    summary: 'Never offer to accept work without its review as the way past a refused or failed review; fix what it names and run it again. The one exception is the owner’s own "Continue as is" on the round-limit card: agents never offer or take it, and after he chose it the work finishes and is reported as accepted as is by the owner, with the remaining findings.',
    audiences: ['orchestrator', 'helper', 'codex-helper'],
    source: ref('src/shared/bible/stages.ts#QQ_NO_SKIP_RULE'), text: QQ_NO_SKIP_RULE,
    origin: 'owner, 26 Oct (Broadside3D); the owner’s exception, 15 Nov 2026, about the round-limit card ("QQloop visual review used all 3 rounds and still sees a big problem", with One more round and List the rest in Next steps): "I mean, it’s great that it says one more round or this and accepts, but it should also say, continue as is."',
    enforcedBy: [ref('src/shared/qqBatch.ts'), ref('src/shared/qqAcceptAsIs.ts#qqAcceptAsIsAllowed'), ref('src/shared/qqVisual.ts#qqRoundsCard'), ref('tests/qqAcceptAsIs.test.mjs')]
  }),
  entry({
    id: 'QQ-03', topic: 'stages', title: 'The reviewer’s standing instructions',
    summary: 'The reviewer is read-only (Read, Grep, Glob), lists at most a few concrete issues, and sends only real needs to the user.',
    audiences: ['reviewer'],
    source: ref('src/shared/bible/stages.ts#qqReviewerSystem'), text: qqReviewerSystem('code'), origin: 'owner (QQloop)',
    enforcedBy: [ref('src/main/qqLoopCore.ts#QQ_REVIEWER_TOOLS')]
  }),
  entry({
    id: 'QQ-05', core: "When QQloop's checks include visual review, give request_review fixed views and measured numbers; fix what returns, keep the views; it never reads code.", topic: 'stages', title: 'QQloop visual review: what the helper does',
    summary: 'On a task whose QQloop checks include visual review, the helper takes the same fixed views each round, measures its numbers, lists them under captures, and fixes the big and smaller problems that come back.',
    audiences: ['helper', 'codex-helper'], needs: ['review'],
    source: ref('src/shared/bible/stages.ts#QQ_VISUAL_HOWTO'), text: qqVisualStageWords(true), origin: 'owner, 2 Nov (QQ review split into Visual and Code review)',
    enforcedBy: [ref('src/main/qqVisualPacketCore.ts#collectVisualPacket'), ref('src/main/qqLoopCore.ts#createQQController')]
  }),
  entry({
    id: 'QQ-06', topic: 'stages', title: 'The QQloop visual reviewer’s standing instructions',
    summary: 'The visual reviewer has no tools or files, sees only pictures, numbers and the owner’s words, and every finding must point at a part of a picture or a number.',
    audiences: ['reviewer'],
    source: ref('src/shared/bible/stages.ts#qqVisualReviewerSystem'), text: qqVisualReviewerSystem(), origin: 'owner, 2 Nov (QQ review split into Visual and Code review)',
    enforcedBy: [ref('src/main/qqLoopCore.ts#visualReviewerOptions'), ref('src/shared/qqVisual.ts#qqVisualCleanFindings')]
  }),
  entry({
    id: 'QQ-08', topic: 'stages', title: 'QQloop visual review returns a full upgrade brief',
    summary: 'Besides its findings, the visual reviewer writes a prioritised upgrade brief (objective, gaps against the reference with engine-level changes, acceptance criteria, work order, verification views, verdict); the helper gets it as its fix list and the owner reads it in the thread.',
    audiences: ['reviewer'],
    source: ref('src/shared/bible/stages.ts#QQ_VISUAL_UPGRADE_RULE'), text: QQ_VISUAL_UPGRADE_RULE, partOf: 'QQ-06',
    origin: 'owner, 4 Nov ("i expect this level of communication", after a manual ChatGPT review of the concrete cube)',
    enforcedBy: [ref('src/main/qqVisualCore.ts#parseVisualReply'), ref('src/shared/qqVisual.ts#qqUpgradeBriefMarkdown'), ref('src/shared/bible/stages.ts#QQ_VISUAL_UPGRADE_HELPER')]
  }),
  entry({
    id: 'QQ-09', topic: 'stages', title: 'When QQloop ticks itself',
    summary: 'The brief card ticks QQloop by itself only for a significant visual result (picture, 3D model, animation, video, texture, whole-screen redesign); ordinary screen work, logic, file work and anything unclear leave it off; the owner’s tick or untick wins.',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/stages.ts#QQ_VISUAL_TICK_RULE'), text: QQ_VISUAL_TICK_RULE,
    origin: 'owner, 4 Nov ("A right-click button is not needed, but an animation or a model or a movie or a texture, or a picture, this is when it\'s needed")',
    enforcedBy: [ref('src/shared/qqReviewKinds.ts#qqVisualWork'), ref('src/shared/bible/stages.ts#QQ_VISUAL_TICK_ENGINEER')]
  }),
  entry({
    id: 'QQ-07', core: "An owner-chosen reviewer keeps its model and effort; a full Claude account moves it to another bundle account with room, never to OpenAI.", topic: 'stages', title: 'Choosing a QQ reviewer',
    summary: 'A reviewer chosen in Settings or on the brief card is the owner’s Yes for that review only, starts fresh, keeps its model and effort, moves only between his Claude accounts when one is full; when it can’t run at all, another reviewer with allowance left stands in for that review (OWN-10), and only with none does one card wait.',
    audiences: ['orchestrator', 'helper', 'codex-helper'],
    source: ref('src/shared/bible/stages.ts#QQ_REVIEWER_CONSENT_RULE'), text: QQ_REVIEWER_CONSENT_RULE, origin: 'owner, 2 Nov (QQ review split into Visual and Code review); owner, card answer, 2026-11-10 ("Yes, move it within my Claude accounts"); OpenAI credits the account holds count as available: owner, 2026-11-14 ("it is available because there are credits", "Fix it and tell me")',
    enforcedBy: [ref('src/shared/qqReviewKinds.ts#qqPickProblem'), ref('src/main/qqReviewerRouteCore.ts#createQQReviewerRouter'), ref('src/main/qqLoopCore.ts#qqAccountLimitWhy'), ref('src/shared/qqVisual.ts#qqOwnerCard'), ref('src/shared/codexUsage.ts#codexCreditsSpendable')]
  }),
  entry({
    id: 'QQ-10', core: "A second opinion is a fresh reviewer: new helper, new thread, empty context. Same AI and account is fine; never reuse the helper's conversation.", topic: 'stages', title: 'A second opinion is a fresh reviewer',
    summary: 'Independence means a reviewer in a new session with an empty context, not a different provider, model or account; only a reviewer reusing the helper’s own session is refused.',
    audiences: ['orchestrator', 'helper', 'codex-helper'],
    source: ref('src/shared/bible/stages.ts#QQ_FRESH_REVIEWER_RULE'), text: QQ_FRESH_REVIEWER_RULE,
    origin: 'owner, 2026-11-05 ("Second opinion just means a new AI helper new thread new context, not needed to have a different Provider")',
    enforcedBy: [ref('src/shared/qqReviewKinds.ts#qqFreshSessionProblem'), ref('src/main/qqReviewer.ts#openReviewer'), ref('src/shared/qqReviewKinds.ts#qqSecondKind')]
  }),
  entry({
    id: 'QQ-11', core: "A research report is never reviewed: no QQloop review for researchers only; in a mixed request only the builder's work and findings.", topic: 'stages', title: 'A research report is not work for a review',
    summary: 'A request whose tasks are all researchers ends its shared review as skipped; with a builder in it, only the files of the builder are reviewed and only the builder gets the findings.',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/stages.ts#QQ_RESEARCH_REPORT_RULE'), text: QQ_RESEARCH_REPORT_RULE,
    origin: 'owner, 6 Nov ("Yes, fix both": researchers were given a Visual review and its "Yours to fix" findings)',
    enforcedBy: [ref('src/main/promptStagesCore.ts#nothingToReview'), ref('src/main/qqFixRouteCore.ts#qqReadOnlyHelper')]
  }),
  entry({
    id: 'QQ-12', core: "No pictures handed in, or pictures older than its own last change: Evani.App asks the helper itself, twice, to take them; then the orchestrator (QQ-15).", topic: 'stages', title: 'No pictures: ask the helper before the owner',
    summary: 'QQloop visual review with no visual-review.json listed sends the helper a plain request for the screenshots, at most twice per round, before the orchestrator is asked for help (QQ-15).',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/stages.ts#QQ_VISUAL_NO_PICTURES_RULE'), text: QQ_VISUAL_NO_PICTURES_RULE,
    origin: 'owner, 6 Nov ("the instruction should go back and say please take screenshots for review"; two automatic asks, then the card); 9 Nov, his bug report on the stale-pictures card ("this not working needs to be fixed")',
    enforcedBy: [ref('src/shared/qqVisual.ts#qqVisualNoPacket'), ref('src/main/qqAutoReviewCore.ts#createQQAutoReview')]
  }),
  entry({
    id: 'QQ-13', core: "QQloop is one stage: helper and reviewer agree code, visual or both per task; disagreement runs both; the owner's card choice wins.", topic: 'stages', title: 'QQloop agrees its checks with the helper',
    summary: 'One QQloop stage again (the 2 Nov split into Code review and Visual review is undone): per task the helper and the reviewer agree code review, visual review or both from its topic and changes, both run when they disagree, the owner’s choice on the card wins, and the checks and their reason are recorded.',
    audiences: ['orchestrator', 'helper', 'codex-helper'], needs: ['review'],
    source: ref('src/shared/bible/stages.ts#QQ_MODE_RULE'), text: QQ_MODE_RULE,
    origin: 'owner, 9 Nov 2026 ("We recently split the code review and the visual review… go back to q q and the reviewer should either negotiate with the helper on whether or not it needs a visual or code review based on the topic")',
    enforcedBy: [ref('src/shared/qqMode.ts#qqNegotiate'), ref('src/main/qqLoopCore.ts#createQQController'), ref('src/shared/qqReviewKinds.ts#qqReviewsOf')]
  }),
  entry({
    id: 'QQ-14', core: 'Visual review reads every word on screen against its source wording; cut-off, clipped, ellipsis-ended or differing text is a high finding.', topic: 'stages', title: 'Words on screen are checked whole against their source',
    summary: 'Visual review reads every word in a video, slide or picture and compares it with the source wording the helper gives; cut-off, clipped, "…"-ended, differing or unreadably small text is a high finding. The what\'s-new video measures each slide\'s words while it renders and the release gate refuses one that does not show its changelog note whole.',
    audiences: ['reviewer'], partOf: 'QQ-06',
    source: ref('src/shared/bible/stages.ts#QQ_VISUAL_WORDING_RULE'), text: QQ_VISUAL_WORDING_RULE,
    origin: 'owner, 10 Nov 2026 ("your update descriptions are getting cut off in your motion videos makes sure we review to include the correct wording"; his answer: "Show the whole text, smaller if needed")',
    enforcedBy: [ref('src/shared/bible/stages.ts#qqVisualReviewerSystem'), ref('scripts/release/whatsNewScene.mjs#textCheck'), ref('scripts/release/releaseDelta.mjs#videoTextProblems')]
  }),
  entry({
    id: 'QQ-15', core: "No usable review pictures after Evani.App's own tries: the orchestrator is asked to fix it; the owner gets a card only after that fails.", topic: 'stages', title: 'No usable pictures: the orchestrator helps, not the owner',
    summary: 'When visual review still has no usable pictures after Evani.App\'s own capture and its asks of the helper, the orchestrator gets the problem with its details and fixes it with a fresh helper; the review then reruns by itself, and the owner gets one plain card only after the orchestrator\'s tries run out.',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/stages.ts#QQ_CAPTURE_HELP_RULE'), text: QQ_CAPTURE_HELP_RULE,
    origin: 'owner, 10 Nov 2026 ("if you can\'t take a picture then tell the  Orchestrator and ask for help, but in general all things that are visual we should be able to grab pictures on")',
    enforcedBy: [ref('src/shared/qqCaptureHelp.ts#qqCaptureHelpText'), ref('src/shared/qqVisual.ts#qqVisualNoPacket'), ref('src/main/qqLoopControl.ts#askOrchestratorForPictures'), ref('src/main/qqVideoFramesCore.ts#takeVideoFrames'), ref('src/main/qqOwnChangesCore.ts#gitSyncOnly')]
  }),
  entry({
    id: 'QQ-16', core: "A chosen QQloop reviewer that fails to run is retried, then another with room stands in (OWN-10); a card comes only when none can.", topic: 'stages', title: 'A reviewer that fails to run is retried, not asked about',
    summary: 'A crash, exit code, start failure or timeout of the reviewer the owner chose is retried on that same reviewer, then another reviewer with allowance left stands in for that review (OWN-10), or else the orchestrator gets the details; the owner gets one plain card only when none of that works.',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/stages.ts#QQ_REVIEWER_RETRY_RULE'), text: QQ_REVIEWER_RETRY_RULE,
    origin: 'owner, 11 Nov 2026 ("this should not have had to ask me i don\'t think ?", on the Evani.Dev distance-fog card "Claude couldn\'t do the QQloop visual review: the reviewer failed: Claude Code process exited with code 1")',
    enforcedBy: [ref('src/shared/qqReviewerRetry.ts#qqReviewerHelpText'), ref('src/main/qqLoopCore.ts#retryRun'), ref('src/main/qqLoopControl.ts#askOrchestratorForReviewer'), ref('src/main/qqAutoReviewCore.ts#QQ_AUTO_REVIEWER_HELP'), ref('src/shared/qqReviewerRetry.ts#qqWithLastWords')]
  }),
  entry({
    id: 'QQ-17', core: 'Review pictures just work: Evani.App works out what it can, lists every problem at once, and takes backup pictures itself before asking anyone.', topic: 'stages', title: 'Review pictures just work, with a backup way to take them',
    summary: 'Evani.App works out from the files whether each review picture matches last round\'s, takes any value in the numbers, names every refusal reason at once, and when the helper\'s pictures fail takes its own (the project\'s capture command, its hidden browser, video stills) before QQ-15\'s asks.',
    audiences: ['repo-developers'], partOf: 'QQ-15',
    source: ref('src/shared/bible/stages.ts#QQ_BACKUP_CAPTURE_RULE'), text: QQ_BACKUP_CAPTURE_RULE,
    origin: 'owner, 11 Nov 2026, in Evani.Dev\'s chat, relayed by its orchestrator ("this should be fixed so it just works please fix test and ensure there is a backup way to do this")',
    enforcedBy: [ref('src/main/qqVisualPacketCore.ts#qqEarlierRound'), ref('src/main/qqVisualPacketCore.ts#qqProblemsText'), ref('src/main/qqBackupCaptureCore.ts#takeBackupPictures'), ref('src/main/qqLoopCore.ts#createQQController'), ref('src/shared/qqVisual.ts#qqVisualNoPacket')]
  }),
  entry({
    id: 'QQ-18', core: "Visual review writes each finding twice: a plain human part the owner sees by default, and the agent's evidence the helper gets when approved.", topic: 'stages', title: 'Each visual finding in two parts: the owner’s and the agent’s',
    summary: 'Every visual review finding has a human part (short title, one or two plain sentences, what should change, Critical, Minor or Informational, a group, the picture pair and an outline) shown by default, and an agent part (observations, coordinates, reasoning, correction) that goes to the helper only for a change the owner applies.',
    audiences: ['reviewer'], partOf: 'QQ-06',
    source: ref('src/shared/bible/stages.ts#QQ_VISUAL_TWO_PARTS_RULE'), text: QQ_VISUAL_TWO_PARTS_RULE,
    origin: 'owner, 11 Nov 2026 ("Have your reviewing agent produce two separate outputs: Human review… Agent evidence… The human interface should consume the first output by default. The building agent should receive the second when a change is approved.")',
    enforcedBy: [ref('src/shared/qqFindingsSchema.ts#qqVisualFindingSchema'), ref('src/shared/qqFindings.ts#qqPlainText'), ref('src/shared/qqFindings.ts#qqDecisionBatch')]
  }),
  entry({
    id: 'QQ-19', core: 'The review dialog shows one finding or group at a time, pictures first, plain words, Apply change or Keep current, a summary, one final send.', topic: 'stages', title: 'Review findings one at a time, like a design tool',
    summary: 'The visual review dialog pages through findings and groups, critical first, with the expected and current pictures side by side, plain words and Technical evidence folded away, Apply change or Keep current saved as made, a running summary, and one final send of all applied changes.',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/stages.ts#QQ_REVIEW_DIALOG_RULE'), text: QQ_REVIEW_DIALOG_RULE,
    origin: 'owner, 11 Nov 2026 ("What I would change in the software for identifying changes", on the dialog "QQloop visual review: a change to what you saw"); his card choices: an outlined current picture when there is no expected one, no decision on informational findings, saved reviews open in the new layout, Critical / Minor / Informational',
    enforcedBy: [ref('src/shared/qqFindings.ts#qqReviewPages'), ref('src/shared/qqFindings.ts#qqReviewSummary'), ref('src/shared/qqReviewDetail.ts#qqReviewView'), ref('src/main/askUserCore.ts#reviewDecide'), ref('src/main/askUserCore.ts#reviewSend'), ref('src/shared/qqReviewDialog.ts#qqSendButton')]
  }),
  entry({
    id: 'QQ-20', core: 'A visual review round that scores worse goes back to the best version by itself, avoids that dead end, and keeps trying while rounds remain.', topic: 'stages', title: 'A worse round goes back to the best version, no card',
    summary: 'No "go back or keep this version?" card: a round scoring worse than the best restores the best-scoring version, records the rejected direction for every later fix round, asks for a bigger change each repeat, and ends on the best version when rounds run out.',
    audiences: ['repo-developers'],
    source: ref('src/shared/bible/stages.ts#QQ_GO_BACK_RULE'), text: QQ_GO_BACK_RULE,
    origin: 'owner, 20 Nov 2026 ("We get too many of these, basically… we would go back to the earlier version, cut it where it went wronged, so it doesn\'t go that way again"; his answer on repeats: "Keep trying until the rounds run out (but make the instructions more drastic)")',
    enforcedBy: [ref('src/shared/qqVisual.ts#qqVisualApply'), ref('src/shared/qqVisual.ts#qqVisualBestSoFar'), ref('src/shared/qqVisual.ts#qqDeadEndsText'), ref('src/shared/qqVisual.ts#qqDrasticText')]
  })
])()
