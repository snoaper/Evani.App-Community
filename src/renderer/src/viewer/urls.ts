// Asset protocol URLs (see src/main/assetProtocol.ts). The base, with its
// per-launch token, comes from the main process once.

import { encodeRelPath } from '../../../shared/viewer'
import { api } from '../util'

let base: Promise<string> | null = null

export function assetBase(): Promise<string> {
  base ??= api.viewerInfo().then((info) => info.base)
  return base
}

export const fileUrl = (base: string, projectId: string, rel: string) => `${base}/p/${projectId}/${encodeRelPath(rel)}`
// An asset's own file: its project path, or (listed on request from the chat's kept copy, src/main/viewerPinsCore.ts)
// the address it is read from instead.
export const assetFileUrl = (base: string, projectId: string, asset: { path: string; pinned?: { src?: string } }) =>
  asset.pinned?.src ? `${base}/${asset.pinned.src}` : fileUrl(base, projectId, asset.path)
// The version in the last commit (read-only, through git).
export const headUrl = (base: string, projectId: string, rel: string) => `${base}/p/${projectId}/:head/${encodeRelPath(rel)}`
export const thumbUrl = (base: string, key: string) => `${base}/thumbs/${key}`
export const shotUrl = (base: string, projectId: string, name: string) => `${base}/shots/${projectId}/${name}`
