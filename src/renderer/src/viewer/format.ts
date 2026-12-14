// Small formatting helpers for the Viewer.

import type { AssetEntry, ReviewState } from '../../../shared/viewer'

export const fmtNum = (n: number) => Math.round(n).toLocaleString('en-GB')

export function fmtBytes(n: number | undefined): string {
  if (n === undefined) return '?'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export function fmtMetres(n: number): string {
  if (!Number.isFinite(n)) return '?'
  if (n >= 1000) return `${(n / 1000).toFixed(2)} km`
  if (n >= 1) return `${n.toFixed(2)} m`
  if (n >= 0.01) return `${(n * 100).toFixed(1)} cm`
  return `${(n * 1000).toFixed(1)} mm`
}

export function ago(time: number): string {
  const s = Math.max(0, (Date.now() - time) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

export const fileName = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1)
export const folderOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')

// The short status shown on cards and rows.
export function statusText(review: ReviewState): string {
  if (review.changedSinceReview) return 'Changed since review'
  return { pending: 'Pending', approved: 'Approved', changes: 'Changes requested', rejected: 'Rejected' }[review.status]
}

export function statusClass(review: ReviewState): string {
  return review.changedSinceReview ? 'vstatus changed' : `vstatus ${review.status}`
}

// "New" / "Changed": uncommitted in git, or changed on disk while Evani.App was watching.
export function flagOf(asset: AssetEntry, session: Set<string>): 'new' | 'changed' | undefined {
  return asset.git ?? (session.has(asset.path) ? 'changed' : undefined)
}
