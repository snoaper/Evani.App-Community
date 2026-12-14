# Evani.TMS reference sheet template

Every Evani.TMS reference sheet uses this one layout, whoever makes it (a picture maker such as ChatGPT or Google, or renders from a 3D model). TMS rebuilds an object part by part, like a jigsaw, so the sheet must show the whole object **and** each of its parts on its own. The owner's words (2026-11-15): "It's very important that we get piece parts because things get in TMS ... get put back together as a jigsaw."

The template picture is `reference-sheet-template.png` (in this folder): the same layout with empty, labelled frames and no subject. Give it to the picture maker as the example layout.

## The layout

1. **Title header.** The object's name, large, at top left, with "ORTHOGRAPHIC VIEWS" (or a short subtitle) under it. At top right, small tags: "DETAILED VIEWS | MAJOR COMPONENTS | REFERENCE LAYOUT".
2. **Whole-object views.** A top row of three orthographic views of the whole object on plain white, labelled FRONT VIEW, SIDE VIEW and TOP VIEW, in that order. The side view is the largest. Frame widths may follow the object's shape (a long, thin object gets a narrow front view); the order and the labels stay.
3. **Catalogue heading.** Under a thin rule: "MAJOR COMPONENTS CATALOG", with the tags "SAME OBJECT | INDIVIDUAL PART VIEWS | NOT TO SCALE".
4. **The catalogue.** A grid of boxed panels, one per part, in two rows (8 parts: two rows of four; 6: two of three; 10: two of five). Each panel is numbered and named ("1. RECEIVER", "2. FEED COVER & TOP RAIL" …). Inside it, that one part on its own, as separate small renders labelled TOP, SIDE and BOTTOM. Add a view (FRONT, INNER …) only when a part needs it.
5. **One object throughout.** The same object, materials and colours in every view and every panel; a clean 3D-render look, soft even light, no scenery.
6. **The parts are a jigsaw.** Use the object's natural major parts, roughly 6 to 10. Everything visible in the whole views belongs to exactly one panel; together the panels make the whole object; no panel shows anything the whole views don't.

## Asking a picture maker: always in this order

1. **The style first.** State the artistic style on its own (for example: "a clean product-style 3D render reference sheet, plain white background, soft even studio light, crisp orthographic views, the same object and materials in every view"). Where the tool keeps a conversation, send it as its own message and ask it not to draw yet.
2. **Then the template.** Attach `reference-sheet-template.png` and say it is the layout to follow, not a subject. If the tool can't take a picture, describe the layout in the words of "The layout" above, exactly, and note that you did.
3. **Then the request.** Name the object and its numbered part list, and say: "Replace the placeholders OBJECT NAME and PART NAME with the real names. In every part panel, TOP looks straight down on the part, SIDE straight at its side, BOTTOM straight up from below. Every view and every part panel must show the same object and the same parts; the parts together make the whole object."

Where the tool takes one prompt only, write the three as three paragraphs in this order: STYLE, TEMPLATE, REQUEST.

## What counts as a TMS reference sheet

A sheet is accepted only when it has all of:
- FRONT, SIDE and TOP views of the whole object;
- the numbered major-components catalogue, each part isolated in its own labelled views;
- parts that match the whole views and together cover the object;
- no template placeholder left: read the sheet back, and refuse it if it still says OBJECT NAME or PART NAME, or if TOP, SIDE and BOTTOM in a panel are the same view.

A sheet missing any of these is not a TMS reference sheet: ask again (one retry), or build it from a 3D model. Rendering the whole views and each part from one model is the most reliable route, because every view then agrees.

## Known limits

- ChatGPT's picture tool (signed-in subscription) drew a fictional game weapon on its own but declined its parts breakdown twice (2026-11-15); a harmless object's breakdown (a teapot) worked. For weapons, use another picture maker or the 3D-model route, and show the owner ChatGPT's own words.

The presentation sheet (section 4e of SKILL.md) uses this same layout, rebuilt from the finished model.
