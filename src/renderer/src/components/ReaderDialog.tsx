import { lazy, Suspense, type ComponentProps } from 'react'
import ErrorGuard from './ErrorGuard'
import LoadingDialog from './LoadingDialog'
export type { Reading, ReaderTarget } from './MarkdownReader'

// The reader can open local artifacts from its own document. A lazy boundary
// keeps the link renderer independent of the full reader during startup.
const MarkdownReader = lazy(() => import('./MarkdownReader'))

export default function ReaderDialog(props: ComponentProps<typeof MarkdownReader>) {
  return (
    <ErrorGuard area="dialog" name="document" onClose={props.onClose}>
      <Suspense fallback={<LoadingDialog title="document" close={props.onClose} />}>
        <MarkdownReader {...props} />
      </Suspense>
    </ErrorGuard>
  )
}
