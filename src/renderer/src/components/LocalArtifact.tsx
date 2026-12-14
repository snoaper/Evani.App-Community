import { createContext, useContext, useEffect, useRef, useState, type ImgHTMLAttributes, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { defaultUrlTransform } from 'react-markdown'
import { isLocalArtifactMarker, localArtifactMarker, localArtifactPath, LOCAL_ARTIFACT_UNAVAILABLE, type LocalArtifactResult } from '../../../shared/localArtifactUrl'
import { api } from '../util'
import { openInBrowserTab } from '../browserStore'
import ArtifactViewer from './ArtifactViewer'
import MarkdownReader from './MarkdownReader'
import ClearedPicture from './ClearedPicture'

export const LocalArtifactScope = createContext<{ projectId?: string; projectPath?: string }>({})
// Preserve react-markdown's sanitizer. Only local artifact paths get a private
// marker; components consume that marker without putting it in src/href.
export function artifactUrlTransform(url: string): string {
  const local = localArtifactPath(url)
  return local ? localArtifactMarker(local) : defaultUrlTransform(url)
}
function useArtifact(given: string, automatic: boolean) {
  const scope = useContext(LocalArtifactScope), file = isLocalArtifactMarker(given) ? localArtifactPath(given) : null
  const key = JSON.stringify([scope.projectId, scope.projectPath, file])
  const currentKey = useRef(key), mounted = useRef(true)
  currentKey.current = key
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [resolved, setResolved] = useState<{ key: string; value: LocalArtifactResult } | null>(null)
  const [opened, setOpened] = useState<{ key: string; value: LocalArtifactResult } | null>(null)
  useEffect(() => {
    if (!automatic || !file || !scope.projectId) return
    let active = true
    void api.localArtifactResolve(scope.projectId, file, 'image').then(value => { if (active) setResolved({ key, value }) }, () => { if (active) setResolved({ key, value: { action: 'error', message: LOCAL_ARTIFACT_UNAVAILABLE } }) })
    return () => { active = false }
  }, [key, automatic])
  const value = resolved?.key === key ? resolved.value : null
  const viewing = opened?.key === key ? opened.value : null
  const open = async () => {
    if (!file || !scope.projectId) return
    try {
      const result = automatic && value?.action === 'image' ? value : await api.localArtifactResolve(scope.projectId, file, 'open')
      if (!mounted.current || currentKey.current !== key) return
      if (result.action === 'browser') openInBrowserTab(result.url, scope.projectId)
      else setOpened({ key, value: result })
    } catch { if (mounted.current && currentKey.current === key) setOpened({ key, value: { action: 'error', message: LOCAL_ARTIFACT_UNAVAILABLE } }) }
  }
  const close = () => setOpened(null)
  const overlay = viewing?.action === 'image' || viewing?.action === 'video' || viewing?.action === 'audio'
    ? <ArtifactViewer viewing={{ kind: viewing.action, src: viewing.src, name: viewing.name }} onClose={close} />
    : viewing?.action === 'markdown' ? <MarkdownReader reading={{ name: viewing.name, text: viewing.text, clipped: viewing.clipped, ...(file ? { path: file } : {}) }} target={scope.projectId ? { projectId: scope.projectId } : undefined} onClose={close} /> : null
  return { local: !!file, value, open, error: viewing?.action === 'error' ? viewing.message : null, overlay: overlay && typeof document !== 'undefined' ? createPortal(overlay, document.body) : null, available: !!scope.projectId }
}
export function LocalArtifactPicture({ src, alt, ...rest }: ImgHTMLAttributes<HTMLImageElement>) {
  const artifact = useArtifact(typeof src === 'string' ? src : '', true)
  if (!artifact.local) return <ClearedPicture {...rest} src={src || undefined} alt={alt} />
  if (artifact.value?.action === 'error' && artifact.value.missing) return <ClearedPicture {...rest} missing alt={alt} />
  if (artifact.value?.action !== 'image') return <span role="status">{artifact.value?.action === 'error' || !artifact.available ? LOCAL_ARTIFACT_UNAVAILABLE : `Loading ${alt || 'image'}…`}</span>
  return <>
    <ClearedPicture {...rest} src={artifact.value.src} alt={alt} role="button" tabIndex={0} aria-label={`Open ${alt || artifact.value.name}`} onClick={event => { event.preventDefault(); event.stopPropagation(); void artifact.open() }} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void artifact.open() } }} />
    {artifact.overlay}
  </>
}
export function LocalArtifactLink({ href, children }: { href: string; children?: ReactNode }) {
  const artifact = useArtifact(href, false)
  return <>
    <a href="#" onClick={event => { event.preventDefault(); event.stopPropagation(); void artifact.open() }}>{children}</a>
    {artifact.error && <span role="status"> {artifact.error}</span>}
    {artifact.overlay}
  </>
}
