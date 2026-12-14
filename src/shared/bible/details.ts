// The Evani Bible's details, just in time (piece 5 of the one-rulebook work). Every prompt carries each rule's core line
// (bible/render.ts); a rule's full words reach an agent the first time one of its steps needs them: a merge brings the merge
// rule, a key tool the key rules, an edit to a screen file the screen-width rule. The step hooks that already watch every
// step add them (src/main/bibleDetails.ts, through workHabitsHook.ts), once per rule and session. Pure: no Electron, no node.

export type DetailRole = 'helper' | 'orchestrator'

export interface DetailTrigger {
  ids: readonly string[]
  role?: DetailRole // only for this role (both when left out)
  tool?: RegExp // the step's tool name
  command?: RegExp // a shell step's command
  path?: RegExp // an edit's file path
  when?: (input: Record<string, unknown>) => boolean // anything else about the step's input
}

const SHELL = /^(Bash|PowerShell|Monitor)$/
const EDIT = /^(Edit|Write|MultiEdit|NotebookEdit)$/
const VIRUS_SCAN = /\b(MpCmdRun|Start-MpScan|AmsiScan\w*|Add-MpPreference|Set-MpPreference)\b/i
const GPU_OFF = /--disable-gpu(?![-\w])|swiftshader|disableHardwareAcceleration/i
const LIVE_PROBE = /_debugProcess|\binspector\.open\b|webSocketDebuggerUrl|\bDebugger\.(enable|setBreakpoint\w*|evaluateOnCallFrame)\b|\bProfiler\.start\b|127\.0\.0\.1:9229\b/

export const DETAIL_TRIGGERS: readonly DetailTrigger[] = [
  // Merging and checks.
  { ids: ['MERGE-01', 'MERGE-03'], role: 'helper', tool: SHELL, command: /\bgit\s+(-C\s+\S+\s+)?(merge|rebase)\b/ },
  { ids: ['TEST-01', 'WORK-02'], role: 'helper', tool: SHELL, command: /\b(test:quick|(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test|check|typecheck)|node\s+--test|vitest|pytest|cargo\s+(?:test|check|xtask\s+check)|go\s+test|dotnet\s+test)\b/i },
  // The merge line (MERGE-04): at a helper's gate, before it would rebase, and at the hand-in itself.
  { ids: ['MERGE-04'], role: 'helper', tool: SHELL, command: /\b(test:quick|merge:hand-in)\b|merge-line\.mjs/ },
  { ids: ['MERGE-02'], role: 'orchestrator', tool: /(^|__)(get_thread|thread_repair|thread_restart)$/ },
  // The computer, the screen and the speakers.
  { ids: ['SAFE-03', 'SAFE-04', 'SAFE-17', 'SAFE-12'], tool: SHELL, command: /\b(npm\s+run\s+build|cargo\s+build|python3?|ffmpeg|blender|ollama|comfyui|torch|onnx|whisper)\b/i },
  { ids: ['SAFE-12', 'SAFE-03'], tool: SHELL, command: /\b(taskkill|Stop-Process|pkill|killall)\b/i },
  { ids: ['SAFE-22'], tool: SHELL, command: VIRUS_SCAN },
  { ids: ['SAFE-22'], tool: EDIT, when: (i) => VIRUS_SCAN.test(`${i.content ?? ''} ${i.new_string ?? ''}`) },
  { ids: ['SAFE-15'], tool: SHELL, command: /\b(npm\s+run\s+(dev|start|serve|preview|watch)|vite|http-server|live-server|python3?\s+-m\s+http\.server)\b/i },
  { ids: ['SAFE-02', 'SAFE-11', 'SAFE-17'], tool: SHELL, command: /\b(playwright|puppeteer|chrome(\.exe)?|msedge|electron|--headless)\b/i },
  // Graphics forced off (a test browser on the CPU), in a command or in code being written (owner, 2026-11-03).
  { ids: ['SAFE-17'], tool: SHELL, command: GPU_OFF },
  { ids: ['SAFE-17'], tool: EDIT, when: (i) => GPU_OFF.test(`${i.content ?? ''} ${i.new_string ?? ''}`) },
  { ids: ['SAFE-05', 'SAFE-13'], tool: SHELL, command: /(screenshot|capture|\.png\b|progress-shot)/i },
  // A debugger or evaluated code aimed at a running program (16 Nov 2026: a probe threw inside the owner's running app).
  { ids: ['REPO-27', 'REPO-03'], tool: SHELL, command: LIVE_PROBE },
  { ids: ['REPO-27', 'REPO-03'], tool: EDIT, when: (i) => LIVE_PROBE.test(`${i.content ?? ''} ${i.new_string ?? ''}`) },
  { ids: ['ASK-25', 'TOOL-14', 'TOOL-05'], tool: SHELL, command: /\b(git\s+push|npm\s+publish|wrangler|deploy)\b/i },
  { ids: ['OWN-06'], tool: EDIT, path: /(\.(tsx|jsx|css|scss|less|html|vue|svelte)$|[\\/](renderer|components|pages|ui)[\\/])/i },
  // Asking.
  { ids: ['ASK-01', 'ASK-03', 'ASK-25'], role: 'helper', tool: /(^|__)ask_user$/ },
  { ids: ['ASK-02', 'DEL-01', 'ASK-03', 'ASK-17', 'ASK-25'], role: 'orchestrator', tool: /(^|__)ask_user$/ },
  { ids: ['ASK-06', 'ASK-08'], role: 'helper', tool: /(^|__)ask_orchestrator$/ },
  { ids: ['ASK-07', 'ASK-13', 'ASK-17'], role: 'orchestrator', tool: /(^|__)(answer_worker|ask_orchestrator)$/ },
  { ids: ['ASK-09', 'ASK-10', 'SAFE-09'], tool: /(^|__)key_(get|list)$/ },
  { ids: ['ASK-11'], tool: /(^|__)request_tab$/ },
  // Plans, reports and reviews.
  { ids: ['WORK-04', 'WORK-14'], role: 'helper', tool: /(^|__)submit_plan$/ },
  { ids: ['REP-01', 'ASK-04'], role: 'helper', tool: /(^|__)plan_update$/, when: (i) => i.state === 'done' },
  { ids: ['REP-04', 'REP-01'], role: 'helper', tool: /(^|__)submit_report$/ },
  { ids: ['QQ-01', 'QQ-04', 'QQ-05'], role: 'helper', tool: /(^|__)request_review$/ },
  { ids: ['WORK-19'], role: 'helper', tool: /(^|__)share_root_cause$/ },
  // Evani Workflow (WORK-22): the rule in full at a helper's or the orchestrator's first workflow step (both rule lists are at their word budgets).
  { ids: ['WORK-22', 'WORK-24'], role: 'helper', tool: /(^|__)workflow_/ },
  { ids: ['WORK-22', 'WORK-24'], role: 'orchestrator', tool: /(^|__)workflow_/ },
  // Tools.
  { ids: ['ASK-25', 'TOOL-05', 'TOOL-14'], tool: /(^|__)evani_publish/ },
  { ids: ['TOOL-06'], tool: /(^|__)evani_(search|download|fork)$/ },
  { ids: ['TOOL-07', 'TOOL-31', 'TOOL-48'], tool: /(^|__)evani_dev_show_game$/ },
  { ids: ['TOOL-48'], tool: SHELL, command: /\b(?:cargo\s+xtask\s+(?:scene|build|capture)|evani\.toml)\b/i },
  { ids: ['TOOL-48'], tool: EDIT, path: /(?:^|[\\/])evani\.toml$/i },
  // Making game objects (TOOL-31): a Blender or model-file step, or an edit to a model file or a models folder.
  { ids: ['TOOL-31'], tool: SHELL, command: /\bblender\b|\.(glb|gltf|blend|fbx|vox)\b/i },
  // Detailed object building (TOOL-32): the TMS skill being loaded, or a Blender step (Blender is never the route by itself).
  { ids: ['TOOL-32', 'TOOL-33'], tool: /^Skill$/, when: (i) => /-tms$/.test(String(i.skill ?? '')) },
  { ids: ['TOOL-32'], tool: SHELL, command: /\bblender\b|\.blend\b/i },
  // E.Mesh (TOOL-46, TOOL-47): a step that starts, sets up or calls it, or reads its folder.
  { ids: ['TOOL-46', 'TOOL-47'], tool: SHELL, command: /\bemesh(?:\s|$|\.exe\b)|EVANI\.Mesh|\b(?:127\.0\.0\.1|localhost):8931\b/i },
  { ids: ['TOOL-46', 'TOOL-47'], tool: /^Read$/, when: (i) => /EVANI\.Mesh/i.test(String(i.file_path ?? '')) },
  { ids: ['TOOL-31'], tool: EDIT, path: /\.(glb|gltf|blend|fbx|obj|vox)$|[\\/](models?|meshes|props|weapons|characters|vehicles)[\\/]/i },
  { ids: ['TOOL-04'], tool: /(^|__)mail_add_/ },
  { ids: ['TOOL-16'], role: 'orchestrator', tool: /(^|__)mail_(list|read|search|flag|move|archive|trash|send|delete_permanently)$/ },
  { ids: ['TOOL-08', 'TOOL-09'], tool: /(^|__)custom_tab_/ },
  { ids: ['TOOL-10'], tool: /(^|__)video_clip_start$/ },
  { ids: ['TOOL-11'], tool: /(^|__)(cloud_media_start|request_model_use)$/ },
  { ids: ['TOOL-24'], tool: /(^|__)(generate_image|cloud_media_models|key_list)$/ },
  // A picture made in an Evani style (TOOL-38): the style's own picture goes in as an image input; a review of styled work scores style fidelity.
  { ids: ['TOOL-38'], tool: /(^|__)(generate_image|browser_make_image|cloud_media_start)$/ },
  { ids: ['TOOL-38'], role: 'helper', tool: /(^|__)request_review$/ },
  { ids: ['TOOL-12'], tool: /(^|__)(request_device|release_device)$/ },
  { ids: ['TOOL-21'], tool: /(^|__)(request|cancel)_phone_approval$/ },
  { ids: ['TOOL-22'], tool: /(^|__)collab_(status|list_files|read_file)$/ },
  { ids: ['TOOL-25'], tool: /(^|__)collab_read_file$/ },
  { ids: ['TOOL-17'], role: 'orchestrator', tool: /(^|__)motion_create_job$/ },
  { ids: ['TOOL-27', 'TOOL-37', 'ASK-09'], tool: /(^|__)mcp_add$/ },
  { ids: ['SAFE-06'], tool: /^mcp__claude-in-chrome__/ },
  { ids: ['SAFE-07'], tool: /^mcp__desktop__/ },
  // Running the helpers.
  { ids: ['ORCH-12', 'ORCH-20', 'WORK-08'], role: 'orchestrator', tool: /^(Agent|Task)$|(^|__)(run_worker|run_worker_on_account)$/ },
  { ids: ['ORCH-16', 'ORCH-21', 'ORCH-22'], role: 'orchestrator', tool: /(^|__)(thread_(edit|repair|restart|archive|restore)|job_resume)$/ },
  { ids: ['ORCH-18'], role: 'orchestrator', tool: /(^|__)job_plan$/ },
  { ids: ['ORCH-07', 'ORCH-37'], role: 'orchestrator', tool: /(^|__)pause_jobs$/ },
  { ids: ['ORCH-36', 'ORCH-37'], role: 'orchestrator', tool: /(^|__)thread_(pause|resume|archive)$/ },
  { ids: ['ORCH-15'], role: 'orchestrator', tool: /(^|__)research_resolve$/ },
  // Starting the researcher (ORCH-34: say the research's purpose in its brief); the researcher saving its report.
  { ids: ['ORCH-34'], role: 'orchestrator', tool: /^(Agent|Task)$/, when: (i) => i.subagent_type === 'researcher' },
  { ids: ['ORCH-34'], role: 'helper', tool: /(^|__)research_save$/ },
  { ids: ['ORCH-24'], role: 'orchestrator', tool: /(^|__)studio_review$/ },
  { ids: ['ORCH-35'], role: 'orchestrator', tool: /(^|__)show_in_chat$/ },
  { ids: ['ORCH-25'], role: 'orchestrator', tool: /(^|__)next_steps_(list|update)$/ },
  { ids: ['ORCH-27'], role: 'orchestrator', tool: /^mcp__vibedeck__collab_/ }
]

/** The rules whose detail a step needs, in trigger order, each once. */
export function detailIds(tool: string, input: unknown, role: DetailRole): string[] {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const command = typeof i.command === 'string' ? i.command : ''
  const file = String(i.file_path ?? i.notebook_path ?? i.path ?? '')
  const out: string[] = []
  for (const t of DETAIL_TRIGGERS) {
    if (t.role && t.role !== role) continue
    if (t.tool && !t.tool.test(tool)) continue
    if (t.command && !t.command.test(command)) continue
    if (t.path && !t.path.test(file)) continue
    if (t.when && !t.when(i)) continue
    for (const id of t.ids) if (!out.includes(id)) out.push(id)
  }
  return out
}

export const DETAIL_LEAD = 'The full words of the rules this step touches (the Evani Bible; each comes once):'

/** The note a step gets: each rule's id, title and full words. Rules with no words for this session are left out. */
export function detailNote(ids: readonly string[], words: Readonly<Record<string, string | undefined>>, titles: Readonly<Record<string, string>>): string {
  const parts = ids.map((id) => ({ id, w: words[id]?.trim() })).filter((p) => p.w)
  if (!parts.length) return ''
  return [DETAIL_LEAD, ...parts.map((p) => `${p.id} (${titles[p.id] ?? ''}): ${p.w}`)].join('\n')
}
