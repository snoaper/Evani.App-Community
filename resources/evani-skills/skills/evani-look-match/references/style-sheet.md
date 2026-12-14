# Style sheet template

Save as `art/style-sheet.md` in the game project (or beside its other art docs). Keep it short: one screen per section. Every number is a **project setting** the owner can change; none of them is a rule from Evani.

```markdown
# <Game name>: style sheet
Owner approved: <date, yes/no>   Last changed: <date>

## 1. Reference images
Folder: art/style/ref/
| File | What it shows | Use it for |
|------|---------------|------------|
| ref-hero-side.png | the hero car from the side | proportions, outline |
| moodboard-1.png | overall world mood | palette, lighting |
Named style (if any): <e.g. "chunky low-poly cartoon, soft top light">

## 2. Palette (5-8)
| Role | Colour |
|------|--------|
| ground | #5b7a3a |
| hero main | #d8402c |
| accent | #f2c14e |
| shadow tint | #2b2f4a |
Palette list for the helper (copy into --palette): #5b7a3a,#d8402c,#f2c14e,#2b2f4a

## 3. Shape language
- Round or hard-edged: <e.g. rounded, bevel about 2 cm on props>
- Proportion: <chunky / slender; wheels oversized ...>
- Detail level: <large readable shapes, no tiny greebles>
- Silhouette rule: <readable from the game camera at 50 m>

## 4. Texel density (setting)
- Props and environment: <e.g. 256 px per metre>
- Hero parts: <e.g. 512 px per metre>
- Texture sizes allowed: <e.g. 512 / 1024 / 2048>

## 5. Material style
- Style: <painted | flat | realistic>
- Roughness range: <e.g. 0.5-0.9>   Metal use: <only on trim>
- Baked light in colour maps: <no>

## 6. Never do
- <no pure black or pure white fills>
- <no photographic noise textures>
- <no real brand marks>

## 7. Check limits (calibrate once)
| Dimension | Default | This game |
|-----------|---------|-----------|
| Silhouette IoU at least | 0.90 | |
| SSIM at least | 0.60 | |
| Palette distance (dE) at most | 15 | |
| Off-palette share at most | 0.25 | |
| Brightness / saturation histogram distance at most | 0.20 | |
| Bounding-box centre drift at most | 0.03 | |

## 8. Engine view
Camera and lighting Evani.dev uses for these assets: <e.g. chase cam, 40 deg FOV, one sun + sky fill>
```

## How to fill it in
- **References**: ask the owner for them. If they only name a style, find a few pictures that show it, say where each came from and let the owner pick. A style sheet with no reference is a guess; say so.
- **Palette**: take it from the references with `python -I scripts/lookmatch.py palette art/style/ref/moodboard-1.png --k 8`, then let the owner trim it to 5-8 colours with roles.
- **Shape language** is words the next agent can act on ("bevel about 2 cm", not "nice and soft").
- **Texel density**: one pixel-per-metre number per asset class, so the later texture-link step and the checks use the same value. The owner may change it.
- **Calibrate the limits**: run the check loop on one asset the owner already approved. If it fails a default limit, the limit is too tight for this game: relax it to just beyond that asset's number and record why.
- Change the style sheet only with the owner's say-so, and note the date. Assets approved under an older sheet stay approved.
