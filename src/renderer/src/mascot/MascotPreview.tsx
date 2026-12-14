// The EVANI AI mascot's four faces side by side (Settings › Voice), so you can
// see how it looks when it's ready, listening, thinking and speaking.

import { MASCOT_STATES, MASCOT_WORDS } from '../../../shared/mascot'
import EvaniMascot from './EvaniMascot'

const NOTES = {
  idle: 'Waiting for you',
  listening: 'Hearing you',
  thinking: 'Working on it',
  speaking: 'Talking back'
} as const

export default function MascotPreview({ size = 56 }: { size?: number }) {
  return (
    <div className="evm-preview" role="group" aria-label="EVANI AI's faces" data-test="mascot-preview">
      {MASCOT_STATES.map((s) => (
        <div key={s} className="evm-preview-cell" data-state={s}>
          <EvaniMascot state={s} size={size} level={s === 'listening' ? 0.6 : undefined} />
          <strong>{MASCOT_WORDS[s]}</strong>
          <span>{NOTES[s]}</span>
        </div>
      ))}
    </div>
  )
}
