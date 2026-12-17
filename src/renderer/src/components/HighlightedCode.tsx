import { useMemo, type ReactElement } from 'react'
import type { CodePiece } from '../../../shared/richBlocks'
import { highlightCode } from '../highlight'

// Keep the highlighter's output as text and known span classes.
function Pieces({ pieces }: { pieces: CodePiece[] }): ReactElement {
  return <>{pieces.map((p, i) => typeof p === 'string' ? p : (
    <span key={i} className={p.cls}><Pieces pieces={p.kids} /></span>
  ))}</>
}

export default function HighlightedCode({ code, lang }: { code: string; lang: string }) {
  const pieces = useMemo(() => highlightCode(code, lang), [code, lang])
  return pieces ? <Pieces pieces={pieces} /> : <>{code}</>
}
