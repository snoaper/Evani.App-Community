"use strict";
/* v1.5.36: the author model choices of a column. Pure: no tab globals, no bridge calls (tests/commonsModelChoices.test.mjs loads this file alone).
   The list is built from what Evani.App's accounts ability hands the tab (evani.accounts.list()): `workers` (the project's Claude helper types,
   already limited to the models switched on in Settings) and, per OpenAI account, `choices` ([{ id, name, efforts }]: the Auto-mode models that
   are on, each with the efforts that are on). Nothing here is a second fixed list: `fallback` is used only when the bridge gave no workers.
   An entry is one pick: { value, label, group, short, kind, worker | account+model+effort }.
   A column stores the entry's value ("opus-xhigh", or "openai:<account>|<model id>|<effort>") in k.agent, or "default". */
const MODELS = (() => {
  const EFF = ["ultra", "max", "xhigh", "high", "medium", "low", "minimal"]; // strongest first, as the Threads menu
  const rank = e => { const i = EFF.indexOf(e); return i < 0 ? EFF.length : i; };
  const byStrength = (a, b) => rank(a) - rank(b);
  const WORKER_RE = /^[a-z][a-z0-9]*-(minimal|low|medium|high|xhigh|max|ultra)$/; // a helper type's roster name: model-effort
  const OPENAI = "openai:";
  const str = (v, n) => (typeof v === "string" ? v.slice(0, n || 80) : "");

  const openaiValue = (account, model, effort) => OPENAI + account + "|" + model + "|" + (effort || "");
  // "openai:<account>|<model>|<effort>" -> its parts (the account name may hold anything but the last two bars); null when it isn't one.
  function parseOpenai(v) {
    const s = String(v || "");
    if (!s.startsWith(OPENAI)) return null;
    const p = s.slice(OPENAI.length).split("|");
    if (p.length < 3) return null;
    const effort = p.pop(), model = p.pop(), account = p.join("|");
    return account && model ? { account, model, effort } : null;
  }
  const isWellFormed = v => WORKER_RE.test(String(v || "")) || !!parseOpenai(v); // a value a later Settings change may bring back: kept as saved

  function claudeEntries(workers) {
    const seen = new Set(), out = [];
    (workers || []).forEach(w => {
      const name = str(w && w.name, 40);
      if (!name || seen.has(name)) return; seen.add(name);
      const model = str(w.model, 60) || name, effort = str(w.effort, 20);
      out.push({ value: name, kind: "claude", worker: name, group: model, effort, short: effort || model, label: effort ? model + " " + effort : model });
    });
    // grouped by model in the roster's order, the strongest effort first inside a group
    const groups = [];
    out.forEach(e => { let g = groups.find(x => x.name === e.group); if (!g) groups.push(g = { name: e.group, list: [] }); g.list.push(e); });
    return groups.flatMap(g => g.list.map((e, i) => [e, i]).sort((a, b) => byStrength(a[0].effort, b[0].effort) || a[1] - b[1]).map(x => x[0]));
  }

  function openaiEntries(accounts) {
    const out = [];
    (accounts || []).forEach(a => {
      if (!a || a.kind !== "openai" || a.signedIn === false || !Array.isArray(a.choices) || typeof a.name !== "string" || !a.name) return;
      a.choices.forEach(c => {
        const id = str(c && c.id, 60); if (!id) return;
        const name = str(c.name, 60) || id, efforts = (Array.isArray(c.efforts) ? c.efforts.map(e => str(e, 20)).filter(Boolean) : []).sort(byStrength);
        (efforts.length ? efforts : [""]).forEach(e => out.push({ value: openaiValue(a.name, id, e), kind: "openai", account: a.name, model: id, effort: e, group: name + " · " + a.name, short: e || "default effort", label: name + (e ? " " + e : "") + " · " + a.name }));
      });
    });
    return out;
  }

  /* build(accts, fallback): accts = { accounts, workers } as the tab keeps it (null: the bridge isn't there); fallback = [[name, label]] (the old fixed four).
     known: the list really came from Settings, so a saved choice that is not on it has been switched off. */
  function build(accts, fallback) {
    const claude = accts ? claudeEntries(accts.workers) : [];
    if (!claude.length) {
      const old = (fallback || []).map(w => ({ value: w[0], kind: "claude", worker: w[0], effort: "", group: "Models", short: w[1], label: w[1] }));
      return { entries: old, known: false };
    }
    return { entries: claude.concat(openaiEntries(accts.accounts)), known: true };
  }
  const entryFor = (built, value) => built.entries.find(e => e.value === value) || null;

  // A saved value in the words of a person, also one the list no longer has.
  function labelOf(built, value, workerLabels) {
    const e = entryFor(built, value); if (e) return e.label;
    const o = parseOpenai(value); if (o) return o.model + (o.effort ? " " + o.effort : "") + " · " + o.account;
    return (workerLabels && workerLabels[value]) || String(value || "");
  }

  /* resolve(built, defAgent, saved): what a column really runs on.
     { value, entry, note }: value is the entry's value to start on; note says in plain words (and only then) that the saved pick is gone. */
  function resolve(built, defAgent, saved, workerLabels) {
    const pick = v => entryFor(built, v);
    // the Default: the header's pick; when that one is gone too, the first entry on the list
    let def = defAgent, defNote = "";
    if (built.known && !entryFor(built, defAgent)) {
      const first = built.entries[0];
      def = first ? first.value : defAgent;
      defNote = labelOf(built, defAgent, workerLabels) + " (the Default) is switched off in Settings, so this uses " + (first ? first.label : "the next model") + ".";
    }
    if (!saved || saved === "default") return { value: def, entry: pick(def), note: defNote };
    // no list from Settings (the bridge gave no helper types): a Claude pick runs as saved; an OpenAI pick needs its account and model, so it uses the Default
    if (!built.known && !parseOpenai(saved)) return { value: saved, entry: pick(saved), note: "" };
    if (!built.known) return { value: def, entry: pick(def), note: labelOf(built, saved, workerLabels) + " can't be offered right now, so this column uses Default (" + labelOf(built, def, workerLabels) + ")." };
    if (entryFor(built, saved)) return { value: saved, entry: pick(saved), note: "" };
    const defLabel = labelOf(built, def, workerLabels);
    return { value: def, entry: pick(def), note: labelOf(built, saved, workerLabels) + " is switched off in Settings, so this column uses Default (" + defLabel + ")." + (defNote ? " " + defNote : "") };
  }

  /* specOf(entry): the part of evani.agents.start that names the model. A Claude helper is its roster name; an OpenAI one is its account, model and
     effort (the host takes model and effort for an OpenAI account only, and refuses a model that is off or Manual in Settings). */
  function specOf(entry) {
    if (!entry) return null;
    if (entry.kind === "openai") return Object.assign({ account: entry.account, model: entry.model }, entry.effort ? { effort: entry.effort } : {});
    return { worker: entry.worker };
  }

  /* groups(built): [{ label, entries }] in list order, for <optgroup>s. */
  function groups(built) {
    const out = [];
    built.entries.forEach(e => { let g = out.find(x => x.label === e.group); if (!g) out.push(g = { label: e.group, entries: [] }); g.entries.push(e); });
    return out;
  }

  /* reviewers(accts, fallback): the reviewer choices for a Claude account, as [value, label] pairs. Today's choices first, unchanged
     (the host's helper types that are in `fallback`, in the host's order, each with fallback's label; fallback alone when the host
     lists none of them), then the host's Fable helper type at the default reviewer's effort (the first choice's), after them
     (owner, 2026-11-11). No Fable while Settings has every Fable off: the host doesn't list one then. */
  function reviewers(accts, fallback) {
    const fb = fallback || [], label = Object.fromEntries(fb);
    const workers = accts && Array.isArray(accts.workers) ? accts.workers.filter(w => w && typeof w.name === "string" && w.name) : [];
    const today = workers.filter(w => w.name in label).map(w => [w.name, label[w.name]]);
    if (!today.length) return fb.slice();
    const first = workers.find(w => w.name === today[0][0]), eff = str(first && first.effort, 20) || "xhigh";
    const fable = workers.find(w => w.name === "fable-" + eff) || workers.find(w => /^fable-/.test(w.name) && w.effort === eff);
    if (!fable) return today;
    return today.concat([[fable.name, (str(fable.model, 60) || "Fable") + " " + (str(fable.effort, 20) || eff)]]);
  }
  return { build, entryFor, labelOf, resolve, specOf, groups, parseOpenai, openaiValue, isWellFormed, reviewers };
})();
