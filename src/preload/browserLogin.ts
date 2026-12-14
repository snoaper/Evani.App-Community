// Noticing a login you submit on a Browser-tab page (browserGuest.ts), so the
// main process can offer to save it (src/main/passwordVault.ts). It runs in the
// guest preload's isolated world: the page can't see or call it. It only reads
// the form you just submitted (a submit, a click on a sign-in button or Enter in
// a password box) and sends the username and password once; it never fills
// anything in and keeps nothing.
//
// pickLogin is pure (tests run it in Node): which password and username a form
// holds. No imports, so it can't pull code from Evani.App's own preload.

export interface LoginField {
  type: string // input type, lower case
  autocomplete: string // lower case
  value: string
}

const TEXTISH = new Set(['text', 'email', 'tel', ''])

// The login in these fields (in page order), or null when there's no password.
//  - The password: one password box: its value. Two or more (sign-up: new +
//    confirm; change: old + new + confirm): the value typed twice, else the
//    "new-password" box, else the last one.
//  - The username: a box marked autocomplete="username" or "email", else the
//    last text, email or phone box with something in it before the password.
export function pickLogin(fields: readonly LoginField[]): { username: string; password: string } | null {
  const passwords = fields.map((f, i) => ({ f, i })).filter(({ f }) => f.type === 'password' && f.value)
  if (!passwords.length) return null
  let chosen = passwords[passwords.length - 1]
  if (passwords.length >= 2) {
    const repeated = passwords.find(({ f }, n) => passwords.some((o, m) => m !== n && o.f.value === f.value))
    const fresh = passwords.find(({ f }) => f.autocomplete.split(/\s+/).includes('new-password'))
    chosen = repeated ?? fresh ?? chosen
  }
  const password = chosen.f.value
  if (password.length > 1000) return null
  const marked = fields.find((f) => f.value.trim() && f.type !== 'password' && /(^|\s)(username|email)(\s|$)/.test(f.autocomplete))
  let username = marked?.value.trim() ?? ''
  if (!username) {
    const firstPassword = passwords[0].i
    for (let i = firstPassword - 1; i >= 0; i--) {
      const f = fields[i]
      if (TEXTISH.has(f.type) && f.value.trim()) {
        username = f.value.trim()
        break
      }
    }
  }
  return { username: username.slice(0, 500), password }
}

// Is this a control that sends a form? A submit button, or a button whose words say sign in.
const SIGN_IN_WORDS = /\b(log ?in|sign ?in|sign ?up|register|create account|submit|continue|next)\b/i

export function watchLogins(send: (event: { type: 'login'; username: string; password: string }) => void): void {
  if (typeof document === 'undefined') return
  let last: { key: string; at: number } | null = null

  const fieldsIn = (scope: ParentNode): LoginField[] =>
    Array.from(scope.querySelectorAll('input')).map((input) => ({
      type: (input.getAttribute('type') ?? '').toLowerCase(),
      autocomplete: (input.getAttribute('autocomplete') ?? '').toLowerCase(),
      value: input.type === 'hidden' ? '' : input.value ?? ''
    }))

  const report = (scope: ParentNode | null) => {
    if (!scope) return
    const login = pickLogin(fieldsIn(scope))
    if (!login) return
    // The same login sent again within 3 seconds (a click then a submit) is sent once.
    const key = `${login.username}\n${login.password}`
    const now = Date.now()
    if (last && last.key === key && now - last.at < 3000) return
    last = { key, at: now }
    send({ type: 'login', username: login.username, password: login.password })
  }

  // The form a control belongs to, or the page when the login isn't in a form.
  const scopeOf = (el: Element): ParentNode => (el as HTMLInputElement).form ?? el.closest('form') ?? document

  document.addEventListener('submit', (e) => report(e.target instanceof HTMLFormElement ? e.target : null), true)
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target instanceof Element ? e.target.closest('button, input[type="submit"], input[type="image"], [role="button"]') : null
      if (!target) return
      const type = (target.getAttribute('type') ?? '').toLowerCase()
      const isSubmit = type === 'submit' || type === 'image' || (target.tagName === 'BUTTON' && !type && !!(target as HTMLButtonElement).form)
      const words = `${target.textContent ?? ''} ${target.getAttribute('aria-label') ?? ''} ${(target as HTMLInputElement).value ?? ''}`
      if (isSubmit || SIGN_IN_WORDS.test(words)) report(scopeOf(target))
    },
    true
  )
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement) || e.target.type !== 'password') return
      report(scopeOf(e.target))
    },
    true
  )
}
