// Who started it: Evani Remote's phone (remote.ts runs a phone's Restart & update answers inside fromPhone), so the
// confirm window can say "Started from your phone." even when the restart card's own path starts the pause
// (askUserCore.answer -> attention.ts -> restartConfirm -> pauseControl.beginUpdate). It follows the async steps of
// that one answer only: a click on the PC is never in it. No imports beyond Node's own, so anything can use it.

import { AsyncLocalStorage } from 'node:async_hooks'

const origin = new AsyncLocalStorage<'phone'>()

export const fromPhone = <T>(fn: () => T): T => origin.run('phone', fn)
export const startedFromPhone = (): boolean => origin.getStore() === 'phone'
