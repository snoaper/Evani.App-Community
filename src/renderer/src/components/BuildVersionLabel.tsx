// The build id in the sidebar's footer (the last line of the buttons, Sidebar.tsx): the app's version, always; on a dev
// install (built from the source folder) a small "dev" tag and the build: "0.5.3 · build 5231 · a1b2c3d" (a "+" after
// the id: built with unsaved changes). Click copies it, so the owner can paste it and compare this PC with his other one;
// the tooltip has the full commit, build time and the program and app-file fingerprints. When the two-PC check is on
// (Settings › Updates) a small tick says this build matches the other PC's, or a warning says it differs.
// Everything comes from src/shared/buildLabel.ts (the one place that composes it) and the build's own stamp: nothing
// is typed here. At narrow widths the label shortens in the order "build", the count, the id (buildVersion.css).
// A test (tests/buildLabel.test.mjs) fails if the sidebar stops mounting this.

import { useEffect, useRef, useState } from 'react'
import { buildLabelTitle, composeBuildLabel, sameAsOther, type BuildLabel } from '../../../shared/buildLabel'
import { api } from '../util'
import '../buildVersion.css'

const COPIED_MS = 1500

export default function BuildVersionLabel() {
  const [label, setLabel] = useState<BuildLabel | null>(null)
  const [copied, setCopied] = useState(false)
  const [other, setOther] = useState<ReturnType<typeof sameAsOther>>({ mark: '', line: '' })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    let gone = false
    const read = () =>
      api
        .getBuildLabel()
        .then((l) => !gone && setLabel(l))
        // Reading it failed: say so, never a blank or an old value.
        .catch(() => !gone && setLabel(composeBuildLabel(null, null)))
    // The other PC's side, from the two-PC check that already runs (nothing new goes over the network).
    const readOther = () =>
      api
        .getPcSync()
        .then((v) => !gone && setOther(sameAsOther(v)))
        .catch(() => !gone && setOther({ mark: '', line: '' }))
    read()
    readOther()
    const every = setInterval(readOther, 5 * 60_000)
    // A window update (no restart) can change the stamp under a running window: read it again when the window is used.
    const onFocus = () => {
      read()
      readOther()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      gone = true
      clearInterval(every)
      window.removeEventListener('focus', onFocus)
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])

  if (!label) return <div className="build-version" aria-hidden="true" />

  const copy = () => {
    navigator.clipboard.writeText(label.text).then(
      () => {
        setCopied(true)
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), COPIED_MS)
      },
      () => {}
    )
  }
  const title = buildLabelTitle(label, copied, other.line)
  return (
    <div className="build-version">
      <button type="button" className={copied ? 'build-version-text copied' : 'build-version-text'} data-test="build-version" title={title} aria-label={title} onClick={copy}>
        {label.dev && <span className="bv-dev">dev</span>}
        <span className="bv-version">{label.version}</span>
        {label.revision === 'unknown' && <span className="bv-unknown"> · build unknown</span>}
        {label.revision === 'known' && (
          <>
            <span className="bv-count"> · <span className="bv-word">build </span>{label.count ?? '?'}</span>
            <span className="bv-id"> · {label.id}{label.changed ? '+' : ''}</span>
          </>
        )}
        {copied && <span className="bv-copied" role="status"> · Copied</span>}
        {other.mark && (
          <span className={`bv-other bv-${other.mark}`} data-test="build-version-other" data-same={other.mark === 'same' ? 'true' : 'false'}>
            {other.mark === 'same' ? ' ✓' : ' ≠'}
          </span>
        )}
      </button>
    </div>
  )
}
