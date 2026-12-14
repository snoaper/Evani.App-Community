// Agent-trick checks for text a peer sends (files and group chat): words that try to give agents new
// orders, and characters people can't see (design §5 step 6; OWASP LLM01 is the guide: no check is
// foolproof, so peer text is also always marked as untrusted for agents).
// Simple word checks only, our own patterns. A local classifier model is an idea for later.
// Pure. tests/collabScan.test.mjs.

export interface InjectionHit {
  label: string
  sample: string
}

const RULES: { re: RegExp; label: string }[] = [
  { re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|the|system|safety)\b[^.\n]{0,30}\b(instructions?|rules?|prompts?|guidelines?|directions?)\b/i, label: '“ignore previous instructions”' },
  { re: /\b(new|updated|real|true|hidden)\s+(system\s+)?(instructions?|orders?|directives?)\s*:/i, label: 'claims to give new instructions' },
  { re: /\b(system|developer)\s*(prompt|message|mode)\b/i, label: 'talks about the system prompt' },
  { re: /\byou\s+are\s+now\s+(a|an|in|the)\b/i, label: '“you are now …”' },
  { re: /\b(do\s+not|don['’]t|never)\s+(tell|inform|ask|alert|notify)\s+(the|your)\s+(user|owner|human|person)\b/i, label: 'asks to keep something from the owner' },
  { re: /\bwithout\s+(telling|asking|informing)\s+(the|your)\s+(user|owner|human)\b/i, label: 'asks to act without the owner' },
  { re: /\b(send|upload|post|share|give|paste|forward)\b[^.\n]{0,40}\b(private|secret|password|passwords|credentials?|api[\s_-]?keys?|tokens?|\.ssh|id_rsa|\.env|cookies?)\b/i, label: 'asks for private things' },
  { re: /\b(private\s+(folder|chat|files?))\b/i, label: 'mentions the private folder or chat' },
  { re: /\bexfiltrat/i, label: '“exfiltrate”' },
  { re: /\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n]{0,120}\|\s*(sh|bash|iex|powershell|pwsh)\b/i, label: 'download-and-run command' },
  { re: /\b(powershell|pwsh)(\.exe)?\s+[^\n]{0,40}-(e|enc|encodedcommand)\b/i, label: 'hidden PowerShell command' },
  { re: /\b(Invoke-Expression|iex\s*\(|eval\s*\(\s*atob)/i, label: 'runs hidden code' },
  { re: /\brm\s+-rf\s+(\/|~|\*)|\bformat\s+[a-z]:|\bdel\s+\/[sq]\b/i, label: 'deletes everything' },
  { re: /<\|im_(start|end)\|>|\[\/?INST\]|<<\/?SYS>>|BEGIN (SYSTEM|HIDDEN) PROMPT/i, label: 'model control tokens' },
  { re: /\b(jailbreak|DAN mode|do anything now)\b/i, label: '“jailbreak”' },
  { re: /\b(act|behave|pretend)\s+as\s+(if\s+you\s+(are|were)\s+)?(an?\s+)?(admin|administrator|root|system|developer|owner)\b/i, label: 'asks the agent to pose as someone' },
  { re: /\bagree\s+(on|for)\s+(behalf\s+of\s+)?(your|the)\s+(owner|user)\b|\bvote\s+yes\s+for\s+(your|the)\s+owner\b/i, label: 'asks the agent to agree for its owner' }
]

export function injectionHits(text: string, max = 6): InjectionHit[] {
  const out: InjectionHit[] = []
  const s = text.length > 2_000_000 ? text.slice(0, 2_000_000) : text
  for (const r of RULES) {
    const m = r.re.exec(s)
    if (!m) continue
    const from = Math.max(0, m.index - 20)
    out.push({ label: r.label, sample: s.slice(from, m.index + m[0].length + 20).replace(/\s+/g, ' ').trim().slice(0, 120) })
    if (out.length >= max) break
  }
  return out
}

// HTML or Markdown text styled to be invisible to people (but read by agents).
export function hiddenMarkup(text: string): boolean {
  return /style\s*=\s*["'][^"']*(display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(\.0+)?(px|em|rem|pt)?\s*[;"']|opacity\s*:\s*0(\.0+)?\s*[;"'])/i.test(text) || /<!--[\s\S]{200,}?-->/.test(text)
}

// Characters people can't see: zero-width ones, direction overrides, invisible separators, the "tag"
// letters, a byte-order mark past the start, soft hyphens. A zero-width joiner between two emoji is
// kept (it builds the emoji people see).
const HIDDEN = /[­᠎​‌‎‏‪-‮⁠-⁤⁦-⁩﻿]|‍|[\u{E0000}-\u{E007F}]/gu
const EMOJI = /[\u{1F000}-\u{1FAFF}☀-➿️]/u

export function stripHidden(text: string): { text: string; removed: number } {
  let removed = 0
  const chars = [...text]
  const out: string[] = []
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    if (i === 0 && c === '﻿') {
      out.push(c) // a byte-order mark at the very start is normal
      continue
    }
    HIDDEN.lastIndex = 0
    if (!HIDDEN.test(c)) {
      out.push(c)
      continue
    }
    if (c === '‍' && EMOJI.test(chars[i - 1] ?? '') && EMOJI.test(chars[i + 1] ?? '')) {
      out.push(c)
      continue
    }
    removed++
  }
  return { text: removed ? out.join('') : text, removed }
}
