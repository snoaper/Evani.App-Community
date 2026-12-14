// Is a message only an approval ("looks good", "perfect, thanks", "lgtm 👍")?
// Used when you answer a "ready to check" card: "Needs changes" with words that
// only approve is recorded as Looks good, so Evani.App marks the thread verified
// and sends nothing (resuming a finished worker just to hear it reloads its
// whole memory; docs/deterministic-audit.md). Anything else (a request, a
// question, "looks good, now ship it") is real feedback and is relayed.

const APPROVAL_WORDS = new Set(
  (
    'looks lookin looking good great fine perfect excellent nice lovely brilliant awesome amazing fantastic cool ' +
    'ok okay yes yep yeah yup sure all alright right correct lgtm approved thanks thank you thx ty cheers ' +
    'well done job work works working exactly what i wanted that it this is the very really much so super spot on ' +
    'love sorted happy seems to me mate'
  ).split(' ')
)

export function isApprovalOnly(text: string | undefined | null): boolean {
  const t = (text ?? '').toLowerCase().trim()
  if (!t || t.length > 80 || t.includes('?')) return false
  const words = t
    .replace(/[\p{Extended_Pictographic}‍️]/gu, ' ')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
  if (!words.length) return /\p{Extended_Pictographic}/u.test(t) // only an emoji (👍)
  return words.every((w) => APPROVAL_WORDS.has(w.replace(/'/g, '')))
}
