"use strict";
/* This install's own settings for Evani.commons. The shipped tab has none: every value below is optional, and the
   owner's settings in the tab (the gear) win over them. A PC that wants defaults of its own puts them here, e.g.
     projectRoot: "D:\\Games\\MyEngine"        the project folder's full path (else briefs say "the project folder")
     worktreeRoot: "D:\\worktrees"             where column worktrees go (else <project>/.evani/worktrees)
     baseBranch: "main"                        the branch columns start from (else the branch the project folder is on)
     runLow: "C:/Users/me/AppData/Roaming/Evani.App/tools/run-low.mjs"   Evani.App's low-priority runner (else "from your rules")
     revAcc: "My OpenAI", revAgent: "gpt-6.1-sol|high"                   the reviewer picked first (else the first OpenAI account)
     accounts: { "My OpenAI": ["gpt-6.1 sol high"] }                     account names when the bridge can't list them
     safetyGuide: "..."                        the owner's own safety guide, quoted in briefs (Evani.App gives helpers it anyway)
   Never put a key, token or password here. */
const LOCAL = Object.freeze({});
