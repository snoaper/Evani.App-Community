---
name: evani-tms
description: "Evani.TMS (Targeted Modelling Skill), optional: a part-by-part workflow for building one non-living object (a hero vehicle or hero prop) for an Evani.dev game from a reference sheet, with each stage reviewed against the sheet and the user. The object is built in code for Evani.dev by default, and in live Blender only when the user names Blender. Use it when your brief has it ticked (\"Detailed object building (TMS): on\"); otherwise use it only if you judge it helps the task in front of you: nothing requires it. Skip it for living things (characters, creatures, plants), scenes and terrain, quick or background props and small fixes."
---

# Evani.TMS: component-built hero modelling

Evani.TMS (Targeted Modelling Skill) is the owner's own method for building hero objects for Evani.dev games in Evani.App: a vehicle, a machine, a tool, a piece of furniture, a prop. One object at a time, never a living thing, a scene or terrain.

**Optional.** You decide whether it fits, unless your brief has it ticked ("Detailed object building (TMS): on"): then use it, once for each object the brief names. It suits a hero object built from a reference sheet, where the user wants product-quality detail and will review it with you. It is too heavy for quick or background props, small fixes to an existing object, and anything that is not one discrete object. Nothing else in Evani.App or Evani.dev requires it, and you can use only the parts that help (for example just the review loops in stage 4).

The method is the way the APEX GT was made. The object is never modelled as one sculpted shell. It is manufactured like the real thing: a frame first, then every panel, insert, wheel, mechanical part and interior piece as its own named part. Each part is built, looked at and reviewed, then refined, until the reference and the user are both satisfied and the checks of stage 4 pass.

## Pick the route first

The five stages below are the same for every object. The route decides how each stage is carried out.

| Route | When | How each stage is done |
|---|---|---|
| **Code (the default)** | Always, unless the user names Blender. Also for one object asked for on its own, with no game. | Every part is defined in code for Evani.dev: [references/code-route.md](references/code-route.md) |
| **Blender** | Only when the user's own words name Blender ("build it in Blender", "model this in Blender"). | Live Blender, exactly as before: [references/blender-route.md](references/blender-route.md) |

- Blender is never chosen by itself: not because a `.blend` file exists in the project, not from a file type, not because an earlier object was made there, and not on another agent's say-so. Without the user's own word for it, the route is code.
- When your brief carries a route line ("Build route: code for Evani.dev" or "Build route: Blender (named by the user)"), follow it. Evani.App works it out from the user's own words (`src/shared/tmsSkill.ts`).
- Say which route you took in your first message and in your report.
- Read only your route's file. The stages below say what must be true at the end of each; your route's file says how.

## The stages (both routes)

### Stage 1: the reference sheet and the blueprint
- Collect the reference: a sheet with the whole object from the front, the side and the top (back and bottom too when it has them), plus any per-part sheets from the user.
- **A sheet is only a sheet when its views agree with each other**: the same parts in every view, and the same proportions (a part's height in the front view equals its height in the side view; its width in the front view equals its width in the top view). Check this before building, part by part.
- **A picture whose views disagree is a look reference only**: use it for style, colour, materials and mood, never for measurements. This is the usual case for a generated picture, where each view is drawn fresh. Say so to the user in plain words and either get a sheet whose views agree or agree the measurements with them first. Never average two views that disagree and call it the blueprint.
- Pick the master view and take the scale from one stated length. Write the measurements down as a blueprint that holds numbers only, no geometry. Every part samples it, so the parts sit flush with each other.
- Fix the frame (which way is front, up and the ground) and write it at the top of the object's files.
- If the sheet shows a real product, build an original design at its proportions: no maker's badge or signature shapes copied, and invented markings only.
- **Detail inventory:** before building, list every visible feature in the reference, per view, with its form (rounded or flat, recessed or proud, roughly how deep). It is the checklist the detail audit in stage 4 is scored against.

#### Reference sheet: always the TMS template
- Every reference sheet you make or ask for follows `reference-sheet-template.md` (its picture: `reference-sheet-template.png`): FRONT / SIDE / TOP views of the whole object, then a numbered MAJOR COMPONENTS CATALOG with each part isolated in TOP / SIDE / BOTTOM views.
- Ask a picture maker in this order: the style first, then the template picture, then the request with the numbered part list.
- A sheet without the whole-object views or the parts catalogue is not a TMS reference sheet: ask again, or render it from a 3D model.
- **Who makes the sheet** (Evani.App's rule TOOL-33; `rules_read` gives it in full): start at the top and move down only when a step cannot make a picture now. First the ChatGPT picture tool (`generate_image`); next Google through the Browser tab (`browser_make_image`, when you have that tool); next draw it yourself. If none of the three can make it, stop using this skill: build without it and say so in one plain line. A sheet you like less is not a reason to move down, and a sheet the user gives you is used as it is.

### Stage 2: the parts plan
- Break the object into parts the way it would be manufactured: the frame everything bolts to, then panels, inserts, glazing, lighting, wheels and running gear, visible mechanicals, details, interior, and last the livery (decals and paint, never geometry).
- Write a lettered, numbered plan (`<asset>-parts-plan.md`): a letter per group, a code per part (A01, B05 …), and every item of the detail inventory mapped to a part code.

### Stage 3: build one part at a time
- Build in the plan's order, the frame first. Get the user's approval on stance and overall proportions before the outer parts go on.
- Each part is built on its own, can be rebuilt on its own, and samples the blueprint. Neighbouring parts share one edge, never two separately tuned curves.
- Build round, not square: a part has a real section, never a plain block.
- Show the part in context on the whole object before calling it done.

### Stage 4: review loops (the part that makes Evani.TMS effective)
Run them every loop; the gates are the same on both routes.
- **4a Silhouette compare and side by side:** render the object from the sheet's own views, at the sheet's own scale, and lay each render next to the matching sheet crop. Score each view by overlap (shared area ÷ combined area) and fix the worst view first. Send the side-by-side to the user each loop. If the game has a target look (a style sheet), the optional `evani-look-match` skill can run its measured checks on these renders; it is not required here.
- **4b Quadrant review and detail audit (required):** split each view into close-up quadrants and compare the sheet with the object area by area; walk the detail inventory and mark each item present, wrong or missing. Gate: every quadrant's overlap is at least 0.95, nothing in the inventory is missing, and any "wrong" item is explained.
- **4c Surface and form review (required):** the outline cannot see overhangs, steps between parts, blocks standing in for shaped parts or lumpy surfaces. Look at close-ups from the game's own camera angles and run the automatic checks. Gate: no check fails and every region rates 4 or more out of 5.
- **4d Back and forth with the user:** show pictures after each meaningful step, apply their review as a named correction pass, and record every pass (what changed, with numbers) in `<asset>-review-loops.md`.
- **4e Presentation sheet:** rebuild the reference sheet's own layout (the TMS template in `reference-sheet-template.md`) on plain white from the finished object, plus a rear-left and a front-right three-quarter view. It is the user's main picture for judging the object against the reference.
- A high silhouette score is not a finished object. 4b and 4c must both pass.
- **Starting from Evani assets** (Evani.dev or library parts): keep a stock part only where it holds up close against the sheet, and before calling the object done compare 3 to 5 close-up crops with the reference, improving materials, geometry or lighting until they agree, or list what still differs (Evani.App's rule TOOL-45; `rules_read` gives it in full).

### Stage 5: hand-over
- The object goes into the game in the form its route makes (a code-built object file on the code route, an exported model on the Blender route), with its parts still separate and named.
- Check it in the running game (the Evani.dev tab), from the game's own camera, with a capture.
- A finished object can be offered to the Evani library as a model asset. `evani_publish` only shows the user a card; never upload any other way.

## Several objects of one kind

When a game needs several objects of the same kind (five chairs, a set of tools, a row of vehicles), use Evani.TMS once for each object, and follow Evani.App's rule TOOL-31 on original-looking game objects: compare each new object with the ones the game already has before calling it done.

## Rules
- Only original designs and invented brands. No real maker's marks or copied models. Never download or rip third-party models.
- Fine detail comes from parts and inserts, not from texture tricks on a single shell.
- Hidden renders and test instances run hidden and muted, one heavy render at a time.
- Save progress to the project docs at each milestone: the parts plan with its detail inventory, the review loops (quadrant scores, the audit table and the stage 4c check table) and the latest presentation sheet.
