// What the AI Capacity panel's and dashboard's account cards can do (Capacity.tsx CapacityActions):
// open the account's own provider website in its own signed-in window (main/accountWebWindow.ts),
// sign that window out and forget it, and the existing sign-in warning with its Reconnect button.
// Each only on the user's click; none of it touches routing, usage or the account itself.

import { api } from '../util'
import { onPhone } from '../onPhone'
import type { CapacityActions } from './Capacity'
import { SignInCard } from './SignInBar'

const actions: CapacityActions = {
  openWeb: (a) => void api.openAccountWeb(a.id).catch(() => {}),
  forgetWeb: (a, alsoVault) => void api.forgetAccountWeb(a.id, alsoVault).catch(() => {}),
  signIn: (a) => (a.signIn ? <SignInCard compact alert={a.signIn} /> : null)
}

// On the phone (Evani Remote) the account windows don't exist: no ↗ there, the sign-in card stays.
const phone: CapacityActions = { signIn: actions.signIn }

export function useCapacityActions(): CapacityActions {
  return typeof window !== 'undefined' && onPhone() ? phone : actions
}
