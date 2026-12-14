// Evani Remote's phone page, drawn (loaded by main.tsx once window.api is the
// remote adapter). Styles in the desktop's order (main.tsx there): its colours
// (dark and light) and styles, the views, the near-black look, Sticker Shop,
// then the phone's layout on top.
import { createRoot } from 'react-dom/client'
import '../themeColors.css'
import '../styles.css'
import RemoteApp, { startRemoteLook } from './RemoteApp'
import '../look.css'
import '../sticker.css'
import './phone.css'
import { watchKeyboard } from './keyboard'
import ErrorGuard from '../components/ErrorGuard'

// Light or dark before anything is drawn: the phone's own setting, or its saved choice.
startRemoteLook()
watchKeyboard()

// A guard at the root: a drawing error shows a plain card with Try again, never an empty page.
createRoot(document.getElementById('root')!).render(
  <ErrorGuard area="root" noSupport>
    <RemoteApp />
  </ErrorGuard>
)
