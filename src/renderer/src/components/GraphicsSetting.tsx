// Settings › Computer & browser › Speed › Graphics card (src/main/gpuGuard.ts,
// choices in src/shared/gpuPick.ts): Automatic, all graphics cards, one card
// only (one choice per card this PC has), or never. Saved at once: helpers that
// start from now follow it in every project; the window's own drawing changes
// the next time Evani.App starts. "Automatic" switches the window to drawing
// without the card after its driver keeps failing, and tries it again later.

import { useEffect, useState } from 'react'
import { api, errorText } from '../util'
import { SettingRow, controlId } from './SettingRow'

type Status = Awaited<ReturnType<typeof api.gpuStatus>>

const FALLBACK: { value: string; label: string }[] = [
  { value: 'auto', label: 'Automatic (recommended)' },
  { value: 'all', label: 'Always use the graphics card' },
  { value: 'software', label: 'Never use the graphics card' }
]

const day = (t: number) => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' })

export default function GraphicsSetting() {
  const [status, setStatus] = useState<Status | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    // Last start's list at once, then this start's look at the cards.
    api.gpuStatus().then(
      (s) => {
        if (!live) return
        setStatus(s)
        if (!s.cardsLooked) void api.gpuStatus(true).then((f) => live && setStatus(f), () => {})
      },
      (e) => live && setError(errorText(e))
    )
    return () => void (live = false)
  }, [])
  const choose = async (choice: string) => {
    setError('')
    try {
      setStatus(await api.gpuSet(choice))
    } catch (e) {
      setError(errorText(e))
    }
  }
  const options = status?.options?.length ? status.options : FALLBACK
  const choice = status?.choice ?? 'auto'
  const picked = options.find((o) => o.value === choice)?.label ?? ''
  const now = status ? (status.softwareNow ? 'Drawing without the graphics card now.' : 'Using the graphics card now.') : ''
  const next =
    status && status.softwareNext !== status.softwareNow ? (status.softwareNext ? ' From the next start: without it.' : ' From the next start: with it.') : ''
  const retry = status?.choice === 'auto' && status.softwareNext && status.retryAt ? ` It tries the graphics card again on ${day(status.retryAt)}.` : ''
  const card = status?.cardName
    ? status.cardMissing
      ? ` ${status.cardName} isn't found now, so helpers choose for themselves.`
      : ` Helpers use only the ${status.cardName}.`
    : ''
  const cardCount = status?.cards?.length ?? 0
  return (
    <SettingRow
      id="graphics"
      description={status ? `${now}${next}${retry}${card}` : undefined}
      more={
        <>
          <p>
            This decides which graphics card Evani.App and its helpers use, in every project.{' '}
            {cardCount > 1
              ? `This PC has ${cardCount} graphics cards: ${status!.cards.map((c) => c.name).join(', ')}.`
              : cardCount === 1
                ? `This PC has one graphics card: ${status!.cards[0].name}.`
                : status?.cardsLooked
                  ? 'Evani.App found no graphics card it can list on this PC.'
                  : ''}
          </p>
          <p>
            <b>One card only:</b> every helper is told to do its graphics card work (AI models, video, 3D, rendering) on that card only, and the
            programs Evani.App starts are set up to see only that card. Helpers that start from now follow it; ones already running finish as they
            are. Evani.App's own window keeps Automatic's behaviour, because Windows chooses the card it is drawn on; to change that too, pick
            Evani.App's card in Windows Settings › System › Display › Graphics.
          </p>
          <p>
            <b>All graphics cards</b> lets helpers use any card, and the window always uses the graphics card. <b>Never</b> draws the window
            without the graphics card (a little slower) and tells helpers to work without it.
          </p>
          <p>
            <b>Automatic</b> uses the graphics card, and if its driver misbehaves so the window's drawing stops twice within 15 minutes, it draws
            without the card for 3 days (a little slower, but it doesn't depend on the driver), tells you, then tries the card again.
          </p>
          {!!status?.keptEnv?.length && (
            <p className="muted small">This PC already sets {status.keptEnv.join(' and ')} itself, so Evani.App keeps that value for the programs it starts.</p>
          )}
          {status && <p className="muted small">Now: {status.why}</p>}
        </>
      }
    >
      <select
        id={controlId('graphics')}
        className="set-select-fit"
        value={choice}
        title={picked}
        disabled={!status}
        onChange={(e) => void choose(e.target.value)}
      >
        {options.map((c) => (
          <option key={c.value} value={c.value} title={c.label}>
            {c.label}
          </option>
        ))}
      </select>
      {error && <span className="error-line">{error}</span>}
    </SettingRow>
  )
}
