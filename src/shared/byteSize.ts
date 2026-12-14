// "4.0 GB", "812 KB": a file's size in the words people see (binary units, as Windows shows them). On its own, with no
// imports, so Evani.Collaborate's sharing code can use it without reaching anything else (tests/collabPrivacy.test.mjs).
// attachRule.ts passes it on to everyone else.

export function formatBytes(bytes: number): string {
  if (!(bytes >= 0)) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let n = bytes
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return i === 0 ? `${Math.round(n)} B` : `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`
}
