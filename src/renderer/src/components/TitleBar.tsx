// The window's top bar on Windows: the small icon and "Evani.App" at the left;
// Windows draws minimise, maximise and close at the right, on top of this bar
// (src/main/index.ts: titleBarOverlay). The whole bar drags the window and a double
// click maximises it, like a normal title bar. Sticker Shop paints it in neon
// (sticker.css); dark and light draw it in the page's own colour (titlebar.css).
// Nothing here is a button, so nothing needs to opt out of dragging.

import { api } from '../util'
import { headerSocialLinks } from '../../../shared/headerSocialLinks'

// Simple brand shapes (inline, no dependency): the YouTube play button and the Discord face.
function SocialIcon({ id }: { id: 'youtube' | 'discord' }) {
  if (id === 'youtube') {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <rect x="1" y="4.5" width="22" height="15" rx="4.5" fill="#ff0000" />
        <path d="M9.8 8.7 16 12l-6.2 3.3Z" fill="#ffffff" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path
        fill="#5865f2"
        d="M19.6 5.3A17 17 0 0 0 15.4 4l-.5 1a15.800 15.800 0 0 0-5.800 0l-.5-1a17 17 0 0 0-4.200 1.300C1.700 9.300 1 13.200 1.300 17a17.200 17.200 0 0 0 5.200 2.600l1.100-1.800a11 11 0 0 1-1.700-.8l.4-.3a12.200 12.200 0 0 0 10.400 0l.4.300c-.5.300-1.100.600-1.700.8l1.100 1.800a17.200 17.200 0 0 0 5.200-2.600c.4-4.400-.7-8.300-3.100-11.700ZM8.700 14.700c-1 0-1.800-.9-1.800-2s.8-2 1.800-2 1.800.9 1.800 2-.8 2-1.800 2Zm6.600 0c-1 0-1.800-.9-1.800-2s.8-2 1.800-2 1.800.9 1.800 2-.8 2-1.800 2Z"
      />
    </svg>
  )
}

export default function TitleBar() {
  if (!api.customTitleBar) return null
  const links = headerSocialLinks()
  return (
    <div className="titlebar" role="presentation">
      <span className="titlebar-title">
        <svg className="titlebar-icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
          <rect x="0.5" y="0.5" width="19" height="19" rx="4" fill="#fff4d6" stroke="#111111" />
          <path d="M6 4H13V7H9V8H12V10H9V11H13V14H6Z" transform="translate(1 1)" fill="#111111" stroke="#111111" strokeWidth="2" />
          <path d="M6 4H13V7H9V8H12V10H9V11H13V14H6Z" fill="#ff4fa3" stroke="#111111" strokeWidth="2" paintOrder="stroke" />
        </svg>
        <span className="titlebar-text">Evani.App</span>
      </span>
      {links.length > 0 && (
        <span className="titlebar-social">
          {links.map((l) => (
            <button
              key={l.id}
              type="button"
              className={`titlebar-social-btn titlebar-social-${l.id}`}
              title={l.label}
              aria-label={l.label}
              data-test={`titlebar-${l.id}`}
              onClick={() => void api.browserOpenExternal(l.url)}
            >
              <SocialIcon id={l.id} />
            </button>
          ))}
        </span>
      )}
    </div>
  )
}
