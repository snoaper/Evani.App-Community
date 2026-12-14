# Check loop: recipe and how to read the numbers

Ideas for this loop come from roble3's cc-blender-skill (MIT, https://github.com/roble3/cc-blender-skill): its reference-analysis-validator, multiview-fit-loop, reference-look-calibration and quality-refinement-autoloop skills. Nothing was copied; the helper and text here are Evani's own.

## 1. Set up the views
- Reference folder: reuse Evani.TMS's `work/<asset>-build/ref/` when the asset is a TMS build; otherwise `art/style/ref/` or `work/<asset>-build/ref/`.
- Name the views the same on both sides: `ref/front.png`, `ref/side.png`, `ref/three-quarter.png` and `render/front.png`, ... The helper compares two folders by file name.
- Note which way the reference faces (front left or right), its framing and its rough scale. An orthographic reference needs an orthographic camera; a perspective picture needs a matching lens and angle, and the silhouette numbers are then approximate.
- Reference crops should show one subject on a plain background (or transparent). A busy photo background is read as part of the silhouette; crop or mask it first.

## 2. Render from Blender
Use the Blender tools (`execute_blender_code`) in the open Blender, or a background Blender run. Nothing here needs the owner's mouse or keyboard, and Blender renders make no sound. Example (adjust names and numbers; EEVEE or Workbench both work):

```python
import bpy, math
scn = bpy.context.scene
scn.render.resolution_x, scn.render.resolution_y = 512, 341   # same aspect as the reference
scn.render.resolution_percentage = 100
scn.render.film_transparent = True            # transparent background = clean silhouette
scn.render.image_settings.file_format = 'PNG'
scn.render.image_settings.color_mode = 'RGBA'
cam = scn.camera                              # place it to match the reference view
cam.data.type = 'ORTHO'                       # or PERSP with the reference's lens
cam.data.ortho_scale = 6.0
scn.render.filepath = r'C:/path/to/render/side.png'
bpy.ops.render.render(write_still=True)
```
- Light it the way the game does (or a plain neutral studio), the same for every round.
- Render at about 512 px on the long side. The helper shrinks to 256 anyway, and bigger PNGs only make it slower.
- For the in-engine check, capture the Evani.dev view in a headless, muted browser, not the owner's open window.

## 3. Run the helper
`scripts/lookmatch.py` sits next to SKILL.md. Python standard library only, no install. Use Python 3 on the PATH, or the Python Blender ships with. It reads and writes PNG only.

```
python -I scripts/lookmatch.py compare ref/side.png render/side.png --sheet out/side_sheet.png --palette "#5b7a3a,#d8402c,#f2c14e,#2b2f4a"
python -I scripts/lookmatch.py compare ref/ render/ --sheet out/        # every same-named PNG in the two folders
python -I scripts/lookmatch.py palette ref/moodboard-1.png --k 8        # dominant colours of one picture
python -I scripts/lookmatch.py selftest                                  # tiny built-in example, prints the numbers
```
Useful options: `--bg #rrggbb` when the background is not auto-detected (default: transparency, else the border colour), `--size 256`, `--json` for machine-readable output, `--strict` to exit 1 when a dimension fails, and the limits `--min-iou 0.90 --min-ssim 0.60 --max-palette-de 15 --max-hist 0.20 --max-bbox-offset 0.03 --max-off-palette 0.25`. Put the style sheet's calibrated limits here.

## 4. Read the numbers
| Number | Means | If it fails |
|--------|-------|-------------|
| Silhouette IoU | shared outline area / combined area (1 = identical outline) | Fix camera framing first. If framing is right, fix proportions or shape. The outline panel of the contact sheet shows red where the render is missing area and cyan where it has extra. |
| Bounding-box centre drift, size ratio | where and how big the model is in the frame | Almost always camera or model origin. A width or height ratio away from 1 is a real proportion error. |
| SSIM | structure and shading similarity, on brightness, with the backdrop neutralised | The difference panel shows where. Large flat areas push SSIM up, so a pass is weak evidence; use it to catch form and contrast problems. |
| Palette distance (dE) | how far the dominant colours are from the reference's (CIE Lab, smaller is closer) | Recolour base materials toward the reference palette. About 5 is hard to see, 15 is a clear colour difference. |
| Off-palette share | share of the render's dominant colours further than dE 20 from every style-sheet colour | Recolour the offending materials, or ask the owner to add the colour to the style sheet. |
| Brightness / saturation histogram distance, drift | spread of light/dark and of colour intensity (0 = same, 1 = opposite ends) | Lighting or material value range for brightness; material saturation or a grade for saturation. The signed drift says which way. |

All limits are starting points. Calibrate on an asset the owner already likes.

## 5. Freeze, diagnose, fix, re-check
1. **Freeze**: save the current `.blend` as a copy or write down the numbers. Do not edit until you have a cause.
2. **Diagnose**: take the worst failing dimension, look at the contact sheet and say in one sentence what is wrong and why.
3. **Fix** that one thing. A shape fix changes IoU and bounding-box numbers; a colour fix changes palette and histograms. If an unrelated number gets worse, undo.
4. **Re-check** with the same views, size and lighting, and log both numbers.
5. Stop and ask the owner when two rounds in a row do not move the failing number, when the reference itself is unclear, or when fixing one dimension keeps breaking another.

## 6. Optional extra: a style-feel score
If a local image-embedding model (CLIP or DINOv2) is already installed on this machine, a cosine similarity between the reference and the render can add a "same feel" signal. Compare scores between two versions of the same asset, not against a fixed number, and use the same crop and size every time. Never install models just for this; the plain checks above are enough. The score never passes an asset.

## 7. What the owner sees each round
The contact sheet, the numbers in a few lines, what you changed and what is still off, plus the render in the game's own view. Their answer is the pass; log it in `<asset>-look-log.md`.
