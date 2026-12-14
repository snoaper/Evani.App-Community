// The two kinds of chat, by icon: a local chat (a project's orchestrator, only
// ever in Evani.App) and a web chat (also on claude.ai and the Claude phone app).

interface IconProps {
  title?: string
  className?: string
}

export function LocalIcon({ title = 'Local chat: the orchestrator, only in Evani.App', className = '' }: IconProps) {
  return (
    <svg className={`chat-kind local ${className}`} viewBox="0 0 16 16" width="13" height="13" aria-label={title} role="img">
      <title>{title}</title>
      <rect x="1.5" y="2.5" width="13" height="8.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.5 13.5h5M8 11v2.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

export function WebIcon({ title = 'Web chat: also on claude.ai and the Claude phone app', className = '' }: IconProps) {
  return (
    <svg className={`chat-kind web ${className}`} viewBox="0 0 16 16" width="13" height="13" aria-label={title} role="img">
      <title>{title}</title>
      <circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <ellipse cx="8" cy="8" rx="2.6" ry="6.3" fill="none" stroke="currentColor" strokeWidth="1.1" />
      <path d="M1.9 8h12.2M2.8 4.8h10.4M2.8 11.2h10.4" fill="none" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  )
}

// Move a running job to the owner's other PC (JobHandoff.tsx, docs/job-handoff.md): the same computer as LocalIcon, with
// a small arrow facing up on its screen.
export function MoveToPcIcon({ title = 'Move this job to your other PC', className = '' }: IconProps) {
  return (
    <svg className={`move-to-pc ${className}`} viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false">
      <title>{title}</title>
      <rect x="1.5" y="2.5" width="13" height="8.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.5 13.5h5M8 11v2.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M8 9V4.6M6 6.4 8 4.4l2 2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
