import type { ComponentProps } from 'react'
import { onDemand } from '../onDemand'
import ErrorGuard from './ErrorGuard'
import LoadingDialog from './LoadingDialog'
export type { Reading, ReaderTarget } from './MarkdownReader'

// The reader can open local artifacts from its own document. A lazy boundary
// keeps the link renderer independent of the full reader during startup.
const MarkdownReader = onDemand(() => import('./MarkdownReader'), p => <LoadingDialog title="document" close={p.onClose} />)

export default function ReaderDialog(props: ComponentProps<typeof MarkdownReader>) {
  return (
    <ErrorGuard area="dialog" name="document" onClose={props.onClose}>
      <MarkdownReader {...props} />
    </ErrorGuard>
  )
}
