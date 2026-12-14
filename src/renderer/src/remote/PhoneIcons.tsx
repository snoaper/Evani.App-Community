// The phone's small icons, drawn inline (never a symbol character: a phone without that glyph in its fonts shows an
// empty box, as "Pause all and quit"'s ⏻ did on the owner's phone, 2026-11-17). They take the text's colour and
// size (1em). tests/phoneIcons.test.mjs refuses font-dependent icon characters on the phone's screens.

type IconProps = { className?: string }

const Svg = ({ className, children }: IconProps & { children: React.ReactNode }) => (
  <svg className={`phone-icon${className ? ` ${className}` : ''}`} viewBox="0 0 16 16" width="1em" height="1em" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
)

// Update / restarting: a circular arrow.
export const IconUpdate = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13.2 8.6A5.3 5.3 0 1 1 11.6 4" />
    <path d="M12.6 1.6v3h-3" />
  </Svg>
)

// Pause all and quit: the power sign.
export const IconPower = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 1.8v6" />
    <path d="M4.6 4.2a5.2 5.2 0 1 0 6.8 0" />
  </Svg>
)

// On hold, or something hasn't stopped: a warning triangle.
export const IconWarn = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 1.9 15 14H1z" />
    <path d="M8 6.2v3.6" />
    <path d="M8 12h.01" />
  </Svg>
)

// Waiting: an hourglass.
export const IconWait = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 1.8h8M4 14.2h8" />
    <path d="M5 1.8c0 3.2 6 3.2 6 6.2s-6 3-6 6.2M11 1.8c0 3.2-6 3.2-6 6.2s6 3 6 6.2" />
  </Svg>
)

// A PC (the top-left PC button, PcSwitch.tsx): a monitor on its stand; the PC's number sits in the screen.
export const IconMonitor = (p: IconProps) => (
  <Svg {...p}>
    <rect x="1.3" y="1.8" width="13.4" height="9.4" rx="1.6" />
    <path d="M8 11.2v2.6M5 14.2h6" />
  </Svg>
)

// Forks of a library item.
export const IconFork = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="4.5" cy="3" r="1.6" />
    <circle cx="11.5" cy="3" r="1.6" />
    <circle cx="8" cy="13" r="1.6" />
    <path d="M4.5 4.6v1.6c0 1.6 3.5 2.3 3.5 4.4M11.5 4.6v1.6c0 1.6-3.5 2.3-3.5 4.4" />
  </Svg>
)
