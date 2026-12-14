# Squire in Evani.Mail

Squire, the Fastmail email composer, https://github.com/fastmail/Squire, MIT licence.
Copyright © 2011–2023 by Neil Jenkins. The licence is in `LICENSE` beside this note and the
credit line is in the project's `THIRD_PARTY_NOTICES.md`.

Taken from `source/` at commit a2dee68fdf1a37893a1420488adaaa4304fc3b8f (9 Nov 2026) and adapted
for Evani.Mail's composer (`src/renderer/src/components/MailRichEditor.tsx`):

- `Legacy.ts` (which put `Squire` on `window`) is left out; `Squire.ts` also exports `Squire` by name.
- `Editor.ts` imports the project's own DOMPurify package instead of expecting a global, and its
  default paste sanitiser no longer allows unknown link protocols. Evani.Mail passes its own
  sanitiser too (`src/shared/mailCompose.ts` rules: no scripts, no remote pictures, only
  `https:`, `http:` and `mailto:` links).

- `Editor.ts`, `splitBlock` (21 Nov 2026): Enter after switching Bold, Italic or Underline off no longer
  makes the next line bold, italic or underlined. Cause: switching a format off at the end of formatted
  text leaves the caret just outside the `<b>`, held only by an invisible zero-width space. `splitBlock`
  removes that marker and then, to remember where to linkify, called `moveRangeBoundariesDownTree(range)`
  on the caret's own range, which moved the caret back inside the end of the bold text; the line was split
  there and the new line started inside a copy of `<b>`. It now looks down the tree with
  `range.cloneRange()`, so the caret stays where the person left it. Covered by
  `tests/mail-composer-rich.test.mjs` (a real hidden browser, `tests/mailRichRig.mjs`). Worth offering
  upstream.

Everything else is Squire's own code as published.
