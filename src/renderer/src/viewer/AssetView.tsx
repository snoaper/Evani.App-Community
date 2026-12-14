// One asset open for review: the right view for its kind (3D model, flat
// texture, HDRI as texture or as lighting, or a Blender file's details), the
// review bar underneath, and ←/→ to move through the list it was opened from.
// Above the picture or model: "What you're reviewing" (BriefPanel), in plain words.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import type { BeforeAfter } from '../../../shared/assetBrief'
import type { AssetEntry, ReviewRecord, ReviewResult, ViewerThresholds } from '../../../shared/viewer'
import BriefPanel from './BriefPanel'
import { briefEntry, pictureFromPng, quickPicture, type BriefPicture } from './briefs'
import { ago, fileName, fmtBytes, statusClass, statusText } from './format'
import ModelView from './ModelView'
import ReviewBar from './ReviewBar'
import TextureView, { type TextureSource } from './TextureView'
import { assetFileUrl, headUrl } from './urls'

interface Props {
  project: Project
  base: string
  asset: AssetEntry
  flag?: 'new' | 'changed'
  record?: ReviewRecord
  environments: AssetEntry[]
  thresholds: ViewerThresholds
  position: { index: number; total: number }
  visible: boolean
  expanded: boolean
  findAsset: (path: string) => AssetEntry | undefined
  pairOf?: (path: string) => BeforeAfter | null // its before/after partner, if it has one
  onToggleExpand: () => void
  onBack: () => void
  onPrev: () => void
  onNext: () => void
  onOpen: (path: string) => void
  onReviewed: (result: ReviewResult, fromKey: boolean) => void
  onThumb: (asset: AssetEntry, key: string) => void
  onEditBudgets: () => void
}

const isTyping = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
}

// Exports of a Blender file: same name next to it, or in an export(s) folder beside it.
function exportsOf(asset: AssetEntry, find: (path: string) => AssetEntry | undefined): AssetEntry[] {
  const dir = asset.path.includes('/') ? asset.path.slice(0, asset.path.lastIndexOf('/') + 1) : ''
  const stem = fileName(asset.path).replace(/\.blend$/i, '')
  const out: AssetEntry[] = []
  for (const folder of [dir, `${dir}export/`, `${dir}exports/`]) {
    for (const ext of ['glb', 'gltf', 'fbx', 'obj']) {
      const found = find(`${folder}${stem}.${ext}`)
      if (found) out.push(found)
    }
  }
  return out
}

export default function AssetView(props: Props) {
  const { project, base, asset, flag, record, environments, thresholds, position, visible, expanded } = props
  const capture = useRef<(() => Promise<string | null>) | null>(null)
  const summary = useRef('')
  const [flying, setFlying] = useState(false)
  const [envMode, setEnvMode] = useState<'flat' | 'lighting'>('lighting')
  const [pairCompare, setPairCompare] = useState(false)
  const openPath = useRef(asset.path)
  openPath.current = asset.path

  useEffect(() => {
    summary.current = ''
    capture.current = null
    setPairCompare(false)
  }, [asset.path])

  const canCompare = flag === 'changed' && asset.git === 'changed'

  // A before/after partner beside it: compare the two side by side.
  const pair = useMemo(() => props.pairOf?.(asset.path) ?? null, [asset.path, props.pairOf])
  const partner = pair ? props.findAsset(pair.side === 'after' ? pair.before : pair.after) : undefined
  const comparing = pairCompare && !!partner && !!pair
  const pairLabels: [string, string] = pair?.side === 'before' ? ['After', 'Before'] : ['Before', 'After']

  // A small picture for the note: the image itself, else the view on screen
  // once it has loaded (models, and images the browser can't open), else a thumbnail.
  const picture = async (): Promise<BriefPicture | null> => {
    const forPath = asset.path
    if (asset.kind === 'texture') {
      const quick = await quickPicture(base, project.id, asset)
      if (quick && quick.width) return quick
    }
    for (let i = 0; i < 48 && !summary.current && openPath.current === forPath; i++) await new Promise((r) => setTimeout(r, 250))
    const png = openPath.current === forPath && capture.current ? await capture.current().catch(() => null) : null
    if (png && openPath.current === forPath) return pictureFromPng(png)
    return quickPicture(base, project.id, asset)
  }

  // ←/→ through the list; Esc leaves full screen, then goes back to the list.
  const keys = useRef(props)
  keys.current = props
  useEffect(() => {
    if (!visible || flying) return
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e) || document.querySelector('.modal-backdrop')) return
      const p = keys.current
      if (e.key === 'ArrowLeft') p.onPrev()
      else if (e.key === 'ArrowRight') p.onNext()
      else if (e.key === 'Escape') {
        if (p.expanded) p.onToggleExpand()
        else p.onBack()
      } else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, flying])

  const textureSource = useMemo<TextureSource>(
    () => ({
      kind: 'file',
      url: assetFileUrl(base, project.id, asset),
      ext: asset.ext,
      size: asset.size,
      name: fileName(asset.path),
      ...(comparing
        ? { compareUrl: assetFileUrl(base, project.id, partner!), compareExt: partner!.ext, compareLabels: pairLabels, compareOnRight: pair!.side === 'before', side: true }
        : canCompare
          ? { compareUrl: headUrl(base, project.id, asset.path) }
          : {})
    }),
    [base, project.id, asset.path, asset.mtimeMs, canCompare, comparing, partner?.path, partner?.mtimeMs]
  )

  // The chat's kept copy of a model the project doesn't hold (viewerPinsCore.ts): no project file or work to write a
  // note from, so no note.
  const banner = asset.pinned?.src ? null : (
    <BriefPanel
      project={project}
      asset={asset}
      picture={picture}
      pair={partner ? pair : null}
      comparing={comparing}
      onCompare={() => setPairCompare(!pairCompare)}
    />
  )

  const modelProps = {
    base,
    projectId: project.id,
    asset,
    environments,
    thresholds,
    canCompare: canCompare || comparing,
    compareWith: comparing ? { url: assetFileUrl(base, project.id, partner!), ext: partner!.ext, labels: pairLabels } : undefined,
    banner,
    keysActive: visible && !flying,
    captureRef: capture,
    onSummary: (text: string) => (summary.current = text),
    onThumb: props.onThumb,
    onEditBudgets: props.onEditBudgets,
    onFlyChange: setFlying
  }

  let body: React.ReactNode
  // One 3D view (one WebGL context) while you step through models.
  if (asset.kind === 'model') body = <ModelView key="model" {...modelProps} />
  else if (asset.kind === 'environment' && envMode === 'lighting') body = <ModelView key={`${asset.path}:env`} {...modelProps} envPreview />
  else if (asset.kind === 'texture' || asset.kind === 'environment') {
    body = (
      <TextureView
        key={asset.path}
        base={base}
        source={textureSource}
        thresholds={thresholds}
        captureRef={capture}
        banner={banner}
        onProblems={(problems, line) => {
          const issues = problems.filter((p) => p.level !== 'info')
          summary.current = [line, ...(issues.length ? ['Over budget / problems:', ...issues.map((p) => `- ${p.text}`)] : [])].join('\n')
        }}
      />
    )
  } else {
    const exports = exportsOf(asset, props.findAsset)
    body = (
      <>
        {banner}
        <div className="source-card">
          <h3>{fileName(asset.path)}</h3>
          <p className="muted">Blender files can't be shown here. Review the exported model, or approve the source file itself (its content hash is recorded).</p>
          <p className="small">
            {fmtBytes(asset.size)} · modified {ago(asset.mtimeMs)}
          </p>
          {exports.length > 0 && (
            <div className="row wrap">
              <span className="muted small">Exports:</span>
              {exports.map((e) => (
                <button key={e.path} onClick={() => props.onOpen(e.path)}>
                  {fileName(e.path)}
                </button>
              ))}
            </div>
          )}
        </div>
      </>
    )
    capture.current = null
  }

  return (
    <div className="asset-view">
      <div className="asset-head">
        <button className="text-button" onClick={props.onBack} title="Back to the list (Esc)">
          ← Back
        </button>
        <span className="ellipsis asset-title" title={asset.path}>
          {asset.path}
        </span>
        {flag && <span className={`vflag ${flag}`}>{flag === 'new' ? 'New' : 'Changed'}</span>}
        <span className={statusClass(asset.review) + ' label'}>{statusText(asset.review)}</span>
        <span className="spacer" />
        {asset.kind === 'environment' && (
          <span className="row">
            <button className={envMode === 'lighting' ? 'seg active' : 'seg'} onClick={() => setEnvMode('lighting')}>
              Lighting
            </button>
            <button className={envMode === 'flat' ? 'seg active' : 'seg'} onClick={() => setEnvMode('flat')}>
              Flat
            </button>
          </span>
        )}
        <button className="icon-button" disabled={position.index <= 0} onClick={props.onPrev} title="Previous (←)">
          ‹
        </button>
        <span className="muted small">
          {position.index + 1}/{position.total}
        </span>
        <button className="icon-button" disabled={position.index >= position.total - 1} onClick={props.onNext} title="Next (→)">
          ›
        </button>
        <button className="icon-button" onClick={props.onToggleExpand} title={expanded ? 'Back to the side panel (Esc)' : 'Fill the window'}>
          {expanded ? '⤡' : '⤢'}
        </button>
      </div>
      <div className="asset-body">{body}</div>
      <ReviewBar
        projectId={project.id}
        base={base}
        reviewKey={asset.path}
        title={fileName(asset.path)}
        review={asset.review}
        record={record}
        capture={async () => (capture.current ? capture.current() : null)}
        about={() => briefEntry(project.id, asset)?.brief?.what}
        context={() => [summary.current, flag ? `Git: ${flag === 'new' ? 'new, not committed yet' : 'changed since the last commit'}` : ''].filter(Boolean).join('\n')}
        keysActive={visible && !flying}
        onReviewed={props.onReviewed}
      />
    </div>
  )
}

