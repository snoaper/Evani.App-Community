// The safety net's screen checks (src/main/safetyGate.ts), answered by the window itself: asked
// only in the hidden smoke test (a throwaway profile, never on screen), it looks for what the
// owner would see and says what it found. Nothing here runs in normal use: without a request it
// does nothing.
//
//   chat     the selected project's chat is on screen with its message box (the engine has just
//            selected one of the sample projects); `name` is the project it should show
//   threads  the Threads tab opens (a click inside the page on its tab button, never the real
//            mouse) and shows its panel; then the first tab is opened again

type Probe = { id: string; step: 'chat' | 'threads'; name?: string }

const visible = (el: Element | null): el is HTMLElement => !!el && el instanceof HTMLElement && !el.closest('[hidden]') && el.getClientRects().length > 0

async function waitFor<T>(find: () => T | null | undefined | false, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const hit = find()
    if (hit) return hit
    if (Date.now() > end) throw new Error(`${what} didn't show within ${Math.round(ms / 1000)} s`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

async function chat(name: string | undefined): Promise<string> {
  const box = await waitFor(() => [...document.querySelectorAll('.chat textarea')].find(visible), 8000, 'the chat and its message box')
  if (name) await waitFor(() => document.body.innerText.includes(name), 8000, `the project "${name}"`)
  return `the chat of "${name ?? 'the project'}" is on screen with its message box${(box as HTMLTextAreaElement).disabled ? ' (waiting for an AI account, as a fresh profile does)' : ''}`
}

async function threads(): Promise<string> {
  const tab = await waitFor(() => document.querySelector<HTMLElement>('[data-tab-id="threads"]'), 8000, 'the Threads tab button')
  const first = document.querySelector<HTMLElement>('.tab.active[data-tab-id]')
  tab.click()
  const panel = await waitFor(() => [...document.querySelectorAll('.threads')].find(visible), 8000, 'the Threads tab')
  const title = panel.querySelector('.threads-title-row')?.textContent?.trim().slice(0, 60) ?? ''
  if (first && first !== tab) first.click()
  return `the Threads tab shows${title ? ` ("${title}")` : ''}`
}

export function installSmokeProbe(): void {
  const api = (window as unknown as { api?: { onSmokeProbe?: (cb: (p: Probe) => void) => void; smokeProbeResult?: (r: { id: string; ok: boolean; detail: string }) => void } }).api
  if (!api?.onSmokeProbe || !api.smokeProbeResult) return
  const reply = api.smokeProbeResult
  api.onSmokeProbe((p) => {
    void (p.step === 'chat' ? chat(p.name) : threads()).then(
      (detail) => reply({ id: p.id, ok: true, detail }),
      (e: unknown) => reply({ id: p.id, ok: false, detail: String((e as Error)?.message ?? e) })
    )
  })
}
