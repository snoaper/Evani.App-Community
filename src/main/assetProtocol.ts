// The Viewer's asset protocol: how the renderer gets project files, without
// file:// access or any network. URLs look like
//
//   vibedeck-asset://<token>/p/<project id>/<path>         a file in the project
//   vibedeck-asset://<token>/p/<project id>/:head/<path>   its last committed version (git, read-only)
//   vibedeck-asset://<token>/m/<project id>/<path>         audio / video in the project (card players; byte ranges)
//   vibedeck-asset://<token>/xd/<project id>/<post id>/<n> an X draft's attached video (byte ranges)
//   vibedeck-asset://<token>/thumbs/<key>.webp             a cached thumbnail
//   vibedeck-asset://<token>/shots/<project id>/<name>.png a review screenshot
//   vibedeck-asset://<token>/decoders/<draco|basis>/<file> the bundled DRACO / KTX2 decoders
//   vibedeck-asset://<token>/ce/<project id>/<embed id>/<key>/<path> something shown in the orchestrator's chat (chatEmbedsCore.ts)
//
// <token> is random per launch, so only Evani.App's own window (which asks for
// it over IPC) can build these URLs: a page in the Live scene frame can't.
// Every project path goes through assetGuard: inside the folder, no "..",
// no symlink escapes, asset (or, under /m/, media) file types only. Only GET and HEAD are answered
// (see assetServe.ts).

import { protocol } from 'electron'
import crypto from 'node:crypto'
import { ARTIFACT_SCHEME } from '../shared/artifactViewer'
import { ASSET_SCHEME } from '../shared/viewer'
import { serveAssetRequest, type AssetSources } from './assetServe'
import { MAILIMG_PRIVILEGES } from './mailImage' // mail safety

export const assetToken = crypto.randomBytes(16).toString('hex')
export const assetBase = `${ASSET_SCHEME}://${assetToken}`

// Must run before the app is ready (Electron only allows it then, and only once).
export function registerAssetScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: ASSET_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
    // The artifact viewer's own origin (artifactViewer.ts): standard and secure, nothing more (no fetch, no CORS).
    { scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true } },
    // The Mail tab's picture address (mailImage.ts), answered by the main process.
    { scheme: MAILIMG_PRIVILEGES.scheme, privileges: { ...MAILIMG_PRIVILEGES.privileges } }
  ])
}

// Other hosts on this scheme answer for themselves, e.g. the Design tab's
// previews (vibedeck-asset://ds-<key>/..., see designServe.ts). A handler
// returns null for requests that aren't its own.
type HostHandler = (request: Request) => Promise<Response> | null
const hostHandlers: HostHandler[] = []
export function addAssetHostHandler(handler: HostHandler): void {
  hostHandlers.push(handler)
}

// The X tab's Drafts player (xWeb.ts) says which files each draft has attached.
let draftMedia: AssetSources['draftMedia']
export function setDraftMediaSource(source: NonNullable<AssetSources['draftMedia']>): void {
  draftMedia = source
}

// What the orchestrator showed in its chat (chatEmbeds.ts): the /ce/ route's files.
let chatEmbedFile: AssetSources['chatEmbedFile']
export function setChatEmbedSource(source: NonNullable<AssetSources['chatEmbedFile']>): void {
  chatEmbedFile = source
}

// Once the app is ready.
export function handleAssetProtocol(sources: AssetSources): void {
  const all: AssetSources = {
    ...sources,
    draftMedia: (projectId, postId, index) => draftMedia?.(projectId, postId, index) ?? null,
    chatEmbedFile: (projectId, embedId, key, segments) => chatEmbedFile?.(projectId, embedId, key, segments) ?? null
  }
  protocol.handle(ASSET_SCHEME, (request) => {
    for (const handler of hostHandlers) {
      const answer = handler(request)
      if (answer) return answer
    }
    return serveAssetRequest(request, assetToken, all)
  })
}
