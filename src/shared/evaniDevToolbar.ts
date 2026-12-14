// The Evani.dev tab's top toolbar (components/EvaniDevPanel.tsx): its groups, and when the
// Kill Dev-server and Load buttons can be pressed. Electron-free, so tests can read it.
import type { DevState } from './evaniDev'

export const KILL_LABEL = 'Kill Dev-server'
export const LOAD_LABEL = 'Load'
export const LOADING_LABEL = 'Loading…'
// What the preview says after Kill (instead of a frozen frame).
export const STOPPED_TEXT = 'Dev-server stopped — press Load to start it'
export const STOPPED_HINT = 'Nothing is lost: your project, saves and environments are untouched, and Load starts the engine again.'

// Left to right: the view controls, the environment group (where the drop-down always was), then
// Ship, AI and the settings gear.
export const TOOLBAR_GROUPS = ['view', 'environment', 'ship', 'ai', 'settings'] as const
export type ToolbarGroup = (typeof TOOLBAR_GROUPS)[number]

export interface ToolbarFacts {
  state: DevState
  started: boolean // Evani.App started the dev-server (it can stop it)
}

const STARTING: readonly DevState[] = ['checking', 'starting', 'loading']
export const isStarting = (state: DevState): boolean => STARTING.includes(state)

export interface EnvControls {
  kill: { disabled: boolean; title: string }
  load: { disabled: boolean; label: string; title: string }
}

// busy: the toolbar's own running action ('kill', 'load', ...). picked: the environment in the drop-down ('' when the engine lists none).
export function envControls(v: ToolbarFacts, o: { busy: string; picked: string }): EnvControls {
  const loading = o.busy === 'load' || isStarting(v.state)
  const kill = v.started
    ? { disabled: o.busy === 'kill', title: 'Stop the dev-server behind this preview, with everything it started. Nothing is lost; Load starts it again.' }
    : {
        disabled: true,
        title: v.state === 'idle' ? 'The dev-server is already stopped.' : 'Evani.App didn’t start this dev-server, so it can’t stop it.'
      }
  const load = {
    disabled: loading || o.busy === 'kill',
    label: loading ? LOADING_LABEL : LOAD_LABEL,
    title: o.picked
      ? `Load ${o.picked} into the preview${v.started || v.state === 'up' ? '' : ' (starts the dev-server first)'}. Picking one in the list loads nothing until you press this.`
      : 'Start the dev-server and load the game into the preview.'
  }
  return { kill, load }
}
