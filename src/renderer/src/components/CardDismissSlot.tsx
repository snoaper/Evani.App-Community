// Where a card's Dismiss sits: inside the card's own box, at the right of its head line (the owner, 2026-11-18: "the
// dismiss needs to be inside the box"). DismissableCard (CardDismiss.tsx) hands the button down; a card puts
// <CardDismissSlot /> in its head line, so the head's words and buttons make room for it and nothing overlaps. Only the
// first slot that mounts shows it. Outside a dismissable card (the Needs you list, tests) a slot renders nothing.
// Kept free of the app's API, so cards that tests render on their own (SettledCard, ClosedResearchCard) can use it.

import { createContext, useContext, useId, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'

interface SlotApi {
  claim(id: string): void
  release(id: string): void
}
const SlotApiContext = createContext<SlotApi | null>(null)
const SlotOwnerContext = createContext<string | null>(null)
const SlotButtonContext = createContext<ReactNode>(null)

// `float`: in a block of text with no head line (a guide, a reminder): it floats right and the words wrap around it.
export function CardDismissSlot({ float = false }: { float?: boolean }) {
  const slots = useContext(SlotApiContext)
  const owner = useContext(SlotOwnerContext)
  const button = useContext(SlotButtonContext)
  const id = useId()
  useLayoutEffect(() => {
    if (slots && owner === null) slots.claim(id)
  }, [slots, owner, id])
  useLayoutEffect(() => () => slots?.release(id), [slots, id])
  if (!slots || owner !== id) return null
  return (
    <span className={float ? 'card-dismiss-slot float' : 'card-dismiss-slot'} data-test="card-dismiss-slot">
      {button}
    </span>
  )
}

// A card's body shown under its own folded line (SettledCard): its Dismiss is on the line, not again in the body.
export function NoCardDismiss({ children }: { children: ReactNode }) {
  return <SlotApiContext.Provider value={null}>{children}</SlotApiContext.Provider>
}

// The provider DismissableCard puts around a card: `taken` says whether a head line took the button (else the card's
// top-right corner shows it).
export function CardDismissSlots({ button, children }: { button: ReactNode; children: (taken: boolean) => ReactNode }) {
  const [owner, setOwner] = useState<string | null>(null)
  const slots = useMemo<SlotApi>(
    () => ({
      claim: (id) => setOwner((o) => o ?? id),
      release: (id) => setOwner((o) => (o === id ? null : o))
    }),
    []
  )
  return (
    <SlotApiContext.Provider value={slots}>
      <SlotOwnerContext.Provider value={owner}>
        <SlotButtonContext.Provider value={button}>{children(owner !== null)}</SlotButtonContext.Provider>
      </SlotOwnerContext.Provider>
    </SlotApiContext.Provider>
  )
}
