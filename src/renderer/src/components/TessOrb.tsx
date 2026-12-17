// The sidebar and chat use the assistant's face independently of her full
// conversation. Importing it must not load a second copy of the chat view.
import EvaniMascot from '../mascot/EvaniMascot'
import { useMascotState } from '../mascot/mascotStore'
import '../tess.css'

export function TessOrb({ busy = false, size = 'large' }: { busy?: boolean; size?: 'small' | 'large' | number }) {
  const state = useMascotState(busy)
  return <EvaniMascot state={state} size={typeof size === 'number' ? size : size === 'small' ? 22 : 30} className="tess-face" />
}
