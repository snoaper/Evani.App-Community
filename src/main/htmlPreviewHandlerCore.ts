// The html_preview tool's body, with its desk, its camera and the Browser-tab switch handed in (Electron-free, so
// tests/qqCaptureEndToEnd.test.mjs runs the same route a helper's call takes, with a stand-in camera): open or capture
// a preview, and with `save` write the PNG and visual-review.json a helper lists under captures (htmlPreviewSaveCore.ts).
import { savePreviewShot, type PreviewShotInput, type SavedShot } from './htmlPreviewSaveCore'
import type { createHtmlPreviews } from './htmlPreviewCore'
import { measureScreen, measureSummary, type MeasureInput, type MeasureResult } from './previewMeasureCore'

export interface PreviewArgs { action: 'open' | 'capture' | 'close' | 'measure'; path?: string; assets?: string[]; handle?: string; save?: string; view?: string; width?: number; height?: number; waitMs?: number; device?: string; orientation?: 'portrait' | 'landscape'; seconds?: number; script?: string }
export interface PreviewCapture { png: string; width: number; height: number; loadMs?: number }
export interface PreviewHandlerDeps {
  previews: ReturnType<typeof createHtmlPreviews>
  capture(url: string, signal?: AbortSignal, size?: { width: number; height: number }, o?: { waitMs?: number }): Promise<PreviewCapture>
  // action "measure": the page in Evani.App's own headless, muted browser at full frame rate (previewMeasureCore.ts).
  measure?(i: MeasureInput, signal: AbortSignal | undefined, validate: () => Promise<void>): Promise<MeasureResult>
  saveShot?(input: PreviewShotInput, validate: () => Promise<void>): Promise<SavedShot>
  browserShown(projectId: string): boolean // the Browser tab isn't hidden for the project
}

export function createHtmlPreviewHandler(d: PreviewHandlerDeps) {
  const save = d.saveShot ?? (async (input: PreviewShotInput) => savePreviewShot({ ...input, png: Buffer.from(input.png, 'base64') }))
  return async (project: { id: string }, args: PreviewArgs, signal?: AbortSignal) => {
    if (!d.browserShown(project.id)) throw Error('The Browser tab is hidden. Use request_tab before previewing.')
    if (args.action === 'close') { await d.previews.close(project.id, args.handle ?? ''); return { content: [{ type: 'text', text: 'Preview closed; URL revoked.' }] } }
    // measure with a path opens the page first (a handle reuses an open one).
    const opening = args.action === 'open' || (args.action === 'measure' && !args.handle && !!args.path)
    const opened = opening ? await d.previews.open(project.id, args.path ?? '', args.assets) : undefined
    const handle = opened?.handle ?? args.handle ?? ''
    const preview = d.previews.get(project.id, handle)
    const validate = async () => {
      signal?.throwIfAborted()
      if (!d.browserShown(project.id)) throw Error('Preview stopped or Browser access changed.')
      await d.previews.validate(project.id, handle)
      signal?.throwIfAborted()
      if (!d.browserShown(project.id)) throw Error('Preview stopped or Browser access changed.')
    }
    if (args.action === 'measure') return measureCall(d, project.id, handle, preview, opened, args, validate, save, signal)
    try {
      await validate()
      const size = args.width || args.height ? { width: args.width ?? 1280, height: args.height ?? 800 } : undefined
      const capture = await d.capture(preview.url, signal, size, args.waitMs ? { waitMs: args.waitMs } : undefined)
      await validate()
      // save: the same picture, written to a file the helper can list under captures, with the visual-review.json beside it.
      let saved: ReturnType<typeof savePreviewShot> | undefined, saveError: string | undefined
      if (args.save) {
        try { saved = await save({ home: preview.home, name: args.save, page: preview.page, png: capture.png, width: capture.width, height: capture.height, loadMs: capture.loadMs, view: args.view }, validate) }
        catch (e) { saveError = e instanceof Error ? e.message : 'The picture could not be saved.' }
      }
      return {
        ...(saveError ? { isError: true } : {}),
        content: [
          { type: 'text', text: JSON.stringify({ ...opened, handle, url: preview.url, width: capture.width, height: capture.height, visualCapture: true, ...(saved ? { saved: { picture: saved.picture, visualReviewJson: saved.manifest, view: saved.view, listUnderCaptures: saved.captures, ...(saved.warnings.length ? { warnings: saved.warnings } : {}) } } : {}), ...(saveError ? { saveError } : {}) }) },
          { type: 'image', mimeType: 'image/png', data: capture.png }
        ]
      }
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ...opened, url: preview.url, visualCapture: false, error: e instanceof Error ? e.message : 'Capture unavailable.' }) }] }
    }
  }
}

type Preview = ReturnType<ReturnType<typeof createHtmlPreviews>['get']>

// action "measure": frames counted in the app's own headless browser, its picture saved like a capture's when asked.
async function measureCall(d: PreviewHandlerDeps, projectId: string, handle: string, preview: Preview, opened: object | undefined, args: PreviewArgs, validate: () => Promise<void>, save: NonNullable<PreviewHandlerDeps['saveShot']>, signal?: AbortSignal) {
  const fail = (error: string) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ ...opened, handle, url: preview.url, measured: false, error }) }] })
  if (!d.measure) return fail('Measuring is not available in this copy of Evani.App. Use action "capture" for a picture.')
  const screen = measureScreen({ device: args.device, width: args.width, height: args.height, orientation: args.orientation })
  if ('error' in screen) return fail(screen.error)
  try {
    await validate()
    const allowPrefix = preview.url.slice(0, preview.url.lastIndexOf('/') + 1)
    const r = await d.measure({ url: preview.url, allowPrefix, screen, waitMs: args.waitMs ?? 3000, seconds: args.seconds ?? 5, script: args.script }, signal, validate)
    await validate()
    let saved: ReturnType<typeof savePreviewShot> | undefined, saveError: string | undefined
    if (args.save && r.png) {
      try { saved = await save({ home: preview.home, name: args.save, page: preview.page, png: r.png, width: Math.round(screen.width * screen.dpr), height: Math.round(screen.height * screen.dpr), loadMs: r.loadMs, view: args.view }, validate) }
      catch (e) { saveError = e instanceof Error ? e.message : 'The picture could not be saved.' }
    }
    const { png, ...numbers } = r
    return {
      ...(saveError ? { isError: true } : {}),
      content: [
        { type: 'text', text: measureSummary(r) },
        { type: 'text', text: JSON.stringify({ ...opened, handle, url: preview.url, measured: true, ...numbers, ...(saved ? { saved: { picture: saved.picture, visualReviewJson: saved.manifest, view: saved.view, listUnderCaptures: saved.captures } } : {}), ...(saveError ? { saveError } : {}) }) },
        ...(png ? [{ type: 'image', mimeType: 'image/png', data: png }] : [])
      ]
    }
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'The measure failed.')
  }
}
