// The two composer send symbols (owner's pick, 20 Nov 2026): the paper plane (concept 1) on the pink "Send straight" button
// and the AI sparkles on the blue "Prompt engineer" button. Glyphs copied exactly from the approved mock
// (.evani/tmp/composer-icons/mock.html); both draw in currentColor (dark, set in look.css / sticker.css).

/** A soft 4-point sparkle, filled. */
function star(cx: number, cy: number, r: number): string {
  const k = r * 0.2
  return `M${cx} ${cy - r}Q${cx + k} ${cy - k} ${cx + r} ${cy}Q${cx + k} ${cy + k} ${cx} ${cy + r}Q${cx - k} ${cy + k} ${cx - r} ${cy}Q${cx - k} ${cy - k} ${cx} ${cy - r}Z`
}

const STROKE = { stroke: 'currentColor', strokeWidth: 1.9, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' } as const

export function SendPlaneIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <path d="M14.2 1.8 1.9 6.9 7 9l2.1 5.1z" {...STROKE} />
      <path d="M14.2 1.8 7 9" {...STROKE} />
    </svg>
  )
}

export function SparklesIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <path d={star(6.4, 9.4, 5.6)} fill="currentColor" />
      <path d={star(12.6, 3.6, 2.9)} fill="currentColor" />
      <path d={star(13.2, 12.6, 1.7)} fill="currentColor" />
    </svg>
  )
}
