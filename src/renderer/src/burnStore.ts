// Burn mode's runs (src/main/burn.ts), kept live for the Next steps tab and the
// sidebar: one subscription shared by every component that shows them.

import { useEffect, useState } from 'react'
import type { BurnView } from '../../shared/burn'
import { api } from './util'

let views: BurnView[] = []
let listening = false
const subscribers = new Set<(views: BurnView[]) => void>()

function set(next: BurnView[]): void {
  views = next
  for (const s of subscribers) s(next)
}

function listen(): void {
  if (listening) return
  listening = true
  api.onBurn(set)
  api
    .burnList()
    .then(set)
    .catch(() => {})
}

export function useBurns(): BurnView[] {
  const [current, setCurrent] = useState(views)
  useEffect(() => {
    listen()
    subscribers.add(setCurrent)
    setCurrent(views)
    return () => {
      subscribers.delete(setCurrent)
    }
  }, [])
  return current
}

export const burnOf = (all: BurnView[], projectId: string | null | undefined): BurnView | undefined => all.find((v) => v.projectId === projectId)

// After a start, stop or dismiss: show the answer straight away (the push follows).
export function noteBurn(view: BurnView | null | undefined): void {
  if (!view) return
  set([...views.filter((v) => v.projectId !== view.projectId), view])
}

export const setBurns = set
