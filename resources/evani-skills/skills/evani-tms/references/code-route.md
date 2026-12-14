# Evani.TMS: the code route (the default)

Every part of the object is defined in code for Evani.dev. Nothing is modelled in another program and nothing is imported: the hand-over is one **code-built object file** in the game, which the Evani.dev tab loads with the game and shows on its own in its Assets list. Use this route unless the user's own words name Blender ("Pick the route first" in [SKILL.md](../SKILL.md)).

Where the game lives: an Evani.dev game is an `apps/<game>` folder with its kit beside it (`kits/evani-kit-<game>`). A game outside the engine folder is made with `cargo xtask new-game <game> --app-dir <folder>` and every command then takes `--app-dir <folder>/apps/<game>`. An object asked for on its own, with no game, gets a small game of its own to stand in (the same command), so it can be loaded, looked at and checked. The engine's own guide in the game folder (AGENTS.md) names the commands.

## 1. Reference and blueprint

- Keep the sheet in `work/<asset>-build/ref/`, with a small `views.json` beside it: the sheet's scale (pixels per metre) and, for each whole-object view of the sheet, its name, the direction it is seen from, the pixel on the sheet where its centre point sits (`center_px`) and the box that holds only that view's drawing (`frame_px`: no label, no frame line). The top of `scripts/sheet-views.mjs` shows the file's shape. The review pictures and the comparison are both made from this file, so the sheet and the pictures can never drift apart.
- The frame is Evani.dev's: metres, y up, the ground at y = 0, the object's front facing +Z. Write it at the top of the object file.
- The blueprint is a `blueprint` module at the top of the object file: constants only (lengths, radii, profile tables, centre lines, the point the sheet's views are centred on and the object's bounding radius). No geometry. List the intended creases there too.
- Take the scale from one stated length on the master view (for a vehicle the tyre's width or the wheelbase, never the tyre's height).

## 2. Parts plan

- The same lettered plan as SKILL.md stage 2, saved as `<asset>-parts-plan.md`.
- In the object file the plan is a table: one row per part with its code, its plain name and its **build stage** (1 = the frame, the last stage = the whole object).

## 3. Build one part at a time, in code

- **One file per object:** `kits/evani-kit-<game>/src/objects/<asset>.rs`. It holds the blueprint, the parts table, one function per part code, the object's own paint keys and its asset-view entry.
- **A part is a function** that returns its pieces in the object's own frame. A piece is one of the engine's built-in shapes placed and scaled (cylinder, sphere, cone, dome, bevelled cube), or a shaped mesh the file builds itself and adds to the game's mesh library once at start.
- **A small form kit lives in the file** (or in a shared `objects/kit.rs` once two objects need it): `revolve` (a profile turned round an axis: tanks, globes, caps, wheels, rims), `tube` (a round section along a path: handles, rails, cage rings, pipes), `loft` and `sweep` (seats, housings, mouldings), a rounded box and a recessed tray. A plain block is only for tiny parts. Triangles wind counter-clockwise seen from outside.
- **Build stages are a live setting.** Register one whole-number setting, `kit.<game>.<asset>_stage`, that shows the parts built up to that stage. The pictures of any stage are then taken from the finished file with no code change, and the user can step through the build.
- **The asset-view entry** (dev builds only, the kit's `live` feature): list the object in the kit's `focus_assets` with its id, plain name, kind `prop` or `vehicle`, the object file's path and its bounding radius, and draw only the object while it is focused (the kart-racer kit's `focus.rs` is the worked example). The Evani.dev tab's Assets button then lists it and shows it alone on a turntable, and feedback sent from there names this file.
- Build order as SKILL.md stage 3: the frame first and the user's approval on stance before the outer parts.
- Neighbouring parts read the same blueprint numbers on both sides of a joint. Rolls and lips have real width. No part is a bare block: give inserts, lamps and grilles a real section (a surround, a recess, a face that follows the surface it sits in).
- Give every object its own paint keys, so one object never inherits another's colours.
- Keep the object's own tests beside it (`cargo test -p evani-kit-<game> objects::`): every part of the plan draws something, shaped meshes face outward and stay inside the blueprint's bounds, and the key lengths equal the blueprint.

## 4. Review loops

Pictures come from the game itself, hidden and muted, never from the user's screen: `scripts/sheet-views.mjs` (in this skill's folder) opens the game's live page in a hidden, muted browser with its own profile, shows the object alone in the asset view and takes one picture per view of `views.json`, from the sheet's own direction and at the sheet's own scale (a 5 degree lens from far away, which is orthographic to within about 2%). One render run at a time.

- **One run takes every stage's pictures:** `node scripts/sheet-views.mjs render … --stages 1,3,5` sets the stage setting and takes each view at each stage (`<view>-stage<N>.png`; the last stage keeps the plain name `<view>.png`). Take them in one run rather than starting the hidden browser again for each stage.
- **The picture's own size sets the scale.** A game can draw smaller than its window (a 600 px window gave 480 px pictures in the first object built this way). The comparison reads the scale from the picture it is given, so nothing needs adjusting; quote scores at that size.
- **4a Silhouette compare and side by side:** `node scripts/sheet-views.mjs compare --views views.json --sheet <sheet.png> --renders <folder> --out <folder>` writes one `<view>-compare.png` per view: the sheet's view, the object's picture, and the two outlines laid over each other (sheet only red, object only cyan, both dark), and prints each view's overlap and the worst view. Log the scores per pass and fix the worst view first. Send the compare pictures to the user each loop.
- **4b Quadrant review and detail audit:** the same compare prints the overlap of the four quadrants of each view (upper-left, upper-right, lower-left, lower-right of the two outlines' joint box). Walk the detail inventory on 3× crops and mark each item present, wrong or missing. Gate as SKILL.md: every quadrant at least 0.95, nothing missing.
  - Thin parts (a handle, cage bars) lose a quadrant's score to a one-pixel shift, and the lens draws parts far from the centre point up to about 2% small (a tall object's base in its top view). When a quadrant sits just under the gate for one of those reasons, take the pictures again larger (`size`) or with a narrower lens (`"lens_deg": 2` in `views.json`) before changing the object, and say which it was.
- **4c Surface and form review:** take close-ups from the game's own cameras (front three-quarter low and high, rear three-quarter, side at wheel height, a tight close-up of each lamp, grille and corner). Then the automatic checks, which here read the part meshes directly:
  - flush and step: sample each joint and measure the offset between the two parts; fail over 3 mm;
  - overhang: every part stays inside the blueprint's outline in plan and in section;
  - blockiness: for every insert, trim and interior part, the share of edges sharper than 65 degrees; over 0.3 means rebuild it with the form kit;
  - stray geometry: nothing pokes outside the body by more than a few millimetres;
  - inside-out faces: no triangle faces inward (the object's own test);
  - the engine's geometry check (`cargo xtask geocheck`) for overlapping, floating and flickering surfaces.
  Rate each close-up region 1 to 5 against the sheet (shape, part fit, surface smoothness, detail depth). Gate as SKILL.md.
- **4d Back and forth with the user:** as SKILL.md. When the user sends a screenshot from the Evani.dev tab, reproduce that angle as a view and keep it in `views.json`.
- **4e Presentation sheet:** the same views and three-quarter renders, laid out like the reference sheet on plain white, with the parts catalogue rendered a part at a time (the stage setting, or a `kit.<game>.<asset>_part` setting that shows one part code alone).

## 5. Hand-over

- **The object file is the hand-over.** It is in the game's kit, listed in the asset view, with its parts separate and named, its tests passing and its stage setting left at the last stage.
- Check triangles per part; a hero object should stay within the game's budget for its tier. Shaped meshes use as many sides as the silhouette needs and no more.
- Run the game's own check (`cargo xtask check --app-dir <app>`), then load the game in the Evani.dev tab (`evani_dev_show_game`), open Assets, pick the object and take a capture of it there. Keep a new object behind a dev setting until the user approves it; then make it the default.
- Report the object file's path, the views compared with their scores, the checks run and the pictures.
