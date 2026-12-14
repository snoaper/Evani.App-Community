// Finding a Cloudflare key that is already saved on this computer, so Evani.App doesn't
// ask for one you have already given. No Electron: mail.ts supplies how to read the
// Windows registry; tests give it fake answers.
//
// Where it looks (and only here):
//   1. the CLOUDFLARE_API_TOKEN this program was started with,
//   2. the same setting in the user-level environment (Windows registry,
//      HKCU\Environment): a running program doesn't see settings added after it started,
//   3. the same two places for CF_API_TOKEN.
// Never a key file, never another project's .env, never the API-keys folder.
//
// The key is never logged, never sent to the window, never in an agent's tool result or in
// an error message. Callers only ever say "connected using the saved Cloudflare key".

export const SAVED_KEY_NAMES = ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'] as const

// A Cloudflare API token is a long run of letters, digits, "-" and "_".
export const looksLikeToken = (t: string): boolean => /^[A-Za-z0-9_-]{20,200}$/.test(t)

// The value out of `reg query HKCU\Environment /v NAME` output, or null.
export function parseRegValue(output: string, name: string): string | null {
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const m = /^\s*(\S+)\s+REG_(?:SZ|EXPAND_SZ)\s+(.*?)\s*$/.exec(line)
    if (m && m[1].toLowerCase() === name.toLowerCase()) return m[2] || null
  }
  return null
}

export interface SavedKeySources {
  env: Record<string, string | undefined> // process.env
  userEnv: (name: string) => Promise<string | null> | string | null // the user-level setting (Windows registry), or null
}

// Every different key found, in order (the first is tried first). Values that don't look
// like a token are ignored.
export async function savedKeyCandidates(src: SavedKeySources): Promise<string[]> {
  const out: string[] = []
  const add = (v: string | null | undefined) => {
    const t = String(v ?? '').trim()
    if (looksLikeToken(t) && !out.includes(t)) out.push(t)
  }
  for (const name of SAVED_KEY_NAMES) {
    add(src.env[name])
    try {
      add(await src.userEnv(name))
    } catch {
      // can't read it: carry on without
    }
  }
  return out
}
