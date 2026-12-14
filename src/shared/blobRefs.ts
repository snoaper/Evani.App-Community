// Big pictures kept beside a JSON store instead of inside it. A picture is an
// object with a `mediaType` and its base64 `data`; one of BLOB_MIN or more is
// written once to its own file and the store keeps a short reference to it
// ("evani-blob:<id>", which base64 can never contain). The prompt engineer's
// store held 31 MB of pasted pictures in a 40 MB file that was rewritten after
// every worker start and end, holding up the app (lag fix, 2026-10-22).
// Pure: the caller reads and writes the files (promptEngineer.ts).

export const BLOB_PREFIX = 'evani-blob:'
export const BLOB_MIN = 64 * 1024

const isPicture = (holder: unknown): boolean =>
  !!holder && typeof holder === 'object' && typeof (holder as { mediaType?: unknown }).mediaType === 'string'

// JSON for `value` with each big picture's data swapped for a reference;
// `put(data)` stores the data and returns its id.
export function stringifyWithBlobs(value: unknown, put: (data: string) => string): string {
  return JSON.stringify(value, function (this: unknown, key: string, v: unknown) {
    if (key === 'data' && typeof v === 'string' && v.length >= BLOB_MIN && isPicture(this)) return BLOB_PREFIX + put(v)
    return v
  })
}

export const blobIdOf = (v: unknown): string | null =>
  typeof v === 'string' && v.startsWith(BLOB_PREFIX) && /^[a-f0-9]{16,128}$/.test(v.slice(BLOB_PREFIX.length)) ? v.slice(BLOB_PREFIX.length) : null

// Put the pictures back (in place) after JSON.parse: `get(id)` reads one, or
// undefined when it's gone (its data is then left empty). Returns the ids used.
export function restoreBlobs(value: unknown, get: (id: string) => string | undefined): Set<string> {
  const used = new Set<string>()
  const stack: unknown[] = [value]
  while (stack.length) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    if (Array.isArray(node)) { for (const x of node) if (x && typeof x === 'object') stack.push(x); continue }
    const o = node as Record<string, unknown>
    const id = isPicture(o) ? blobIdOf(o.data) : null
    if (id) { used.add(id); o.data = get(id) ?? '' }
    for (const k in o) { const x = o[k]; if (x && typeof x === 'object') stack.push(x) }
  }
  return used
}
