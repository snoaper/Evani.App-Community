---
name: evani-look-match
description: "Optional. Use when a game's 3D models, props or scenes must match a target look (reference images, a mood board, an art-direction sheet or a named style), or when the owner says something looks off-style. Sets up a style sheet and checks each asset against it. Skip it for pure gameplay or code work, one-off throwaway props, or when there is no target look."
---

# Evani look-match: make game art match its target look

Evani look-match keeps the 3D models, props and scenes of an Evani.dev game on one target look. It does two things: write the game's **style sheet** once, then run a short **check loop** on each asset that measures the render against the reference and names the dimension that is failing.

**Optional.** You decide whether it fits. It helps when there is a target to match (reference images, a mood board, an art-direction sheet, a named style such as "chunky low-poly cartoon") or when the owner says something looks off-style. Skip it for pure gameplay or code work, a throwaway prop nobody will look at, or a game with no target look. Nothing in Evani.App or Evani.dev requires it, and you can use only the parts that help (for example just the palette check).

**The owner's review is the final gate.** The numbers find what to fix. A score never passes an asset on its own, and a good score is not a finished asset.

## How it fits with the rest
- **Evani.dev** is the game engine. Check an asset the way the game shows it (its camera, its lighting), not only in Blender.
- **Evani.TMS** (the hero-modelling skill) owns the build steps for a hero vehicle or prop. Look-match does not repeat them. TMS's review steps (silhouette compare, side-by-side, beauty close-ups) can call the check loop below for the measured part, and its reference-sheet folder (`work/<asset>-build/ref/`) is the reference folder here too.
- Look-match also works alone, for props, environments and characters that are not TMS builds.
- Texture and UV linking is a separate, later skill. Here, only note the material style and texel density the textures will need to follow (step 1).

## Step 1. Style sheet (once per game)
Check whether the game already has one (`art/style-sheet.md`, or a similar file in the project's docs or art folder). If so, read it and use it. If not, write it with the owner's references. Copy the layout from [references/style-sheet.md](references/style-sheet.md). It holds:

1. **Reference images**: the owner's pictures, mood board or named style. Keep them in the project (`art/style/ref/`) with a one-line note on what each is for. Ask for them if there are none; do not invent a target.
2. **Palette**: 5–8 colours as `#rrggbb`, each with a role (ground, main hero colour, accent, danger, sky ...).
3. **Shape language**: round or hard-edged, chunky or slender, bevel size, how detailed surfaces are, silhouette rules.
4. **Texel density**: pixels per metre as a project setting, with a number for hero parts if they differ. Mark every number as a setting the owner can change, not a rule.
5. **Material style**: painted, flat or realistic, and what that means here (roughness range, gloss, whether textures carry baked light).
6. **Never do**: a short list of banned things (pure black, noisy photo textures, real brand marks ...).
7. **Check limits**: the pass limits for the numbers in step 2. Start with the defaults in `scripts/lookmatch.py`, then calibrate once on an asset the owner already likes.

Show the owner the style sheet and get a yes before checking assets against it. Save it in the game project, not in Evani.App.

## Step 2. Check loop (per asset)
Full recipe, with the Blender snippet and how to read each number: [references/check-loop.md](references/check-loop.md).

1. **Pick the matching views.** The same views as the reference: same direction, same framing, same size. A side reference means a side render.
2. **Render** each view in Blender through the Blender tools (`execute_blender_code`), at about 512 px on the long side, a flat or neutral studio, a transparent or plain background. Headless, or in the owner's open Blender, always muted. Never use the owner's real mouse or keyboard.
3. **Measure and make the contact sheet** with the helper:
   `python -I scripts/lookmatch.py compare <reference.png> <render.png> --sheet <sheet.png> --palette "<style palette>"`
   It reports silhouette overlap (IoU) and bounding-box drift, SSIM, palette distance, an off-palette share, and brightness and saturation histogram distances. The contact sheet shows reference, render, difference and outline overlap side by side. (If there is no Python on the PATH, use the one Blender ships with.)
4. **Freeze, find the failing dimension, fix, re-check.** Keep the current version as it is (save a copy or note the numbers). Take the failing dimension the report names. Work out one cause, change only what addresses it, and re-run. Do not change shape, colour and lighting at once, or you cannot tell what helped. Stop after a few rounds if a number stops moving and tell the owner why.
5. **Look yourself.** Open the contact sheet and the render in the game's own view. A score cannot see a wrong mood, a clumsy detail or a texture that fights the shape. Write down any off-style item the numbers missed.
6. **Show the owner**: the contact sheet, the numbers, what you changed and what is still off. Their yes is the only pass. Log the round in `<asset>-look-log.md` next to the style sheet (date, numbers, change, owner's answer).

If the numbers and the owner disagree, the owner is right: record the case and consider changing the limits in the style sheet, with their say-so.

## Rules
- Original art only; use references as a target for shape, colour and mood, never copy a brand's marks or ripped models.
- New objects in a category the game already has (more guns, enemies, props): match the style sheet, never an existing object of that category as the reference, or a near-copy scores as a pass. Each must look original next to the others, unless the owner asked for a copy or variant (Evani.App's rule TOOL-31: rules_read gives it, with its side-by-side check).
- Check the asset in the engine's own lighting and camera before calling it matched.
- Starting from Evani.dev or other Evani assets: keep a stock part only where it holds up close, and before calling an asset matched or handing it in, compare 3 to 5 close-up crops of the render with the reference and keep improving until they agree, or list what still differs (Evani.App's rule TOOL-45: rules_read gives it in full).
- Measure fixed things: same size, same background handling, same views each round, so numbers compare.
- Keep helper files in the game project's art folder, not inside Evani.App. The helper has no dependencies beyond Python's standard library and never writes anywhere you did not name.
- Do not rebuild what TMS already does (parts plan, quadrant review, fairness checks). Call it, or leave it.
