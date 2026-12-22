---
name: 3d-modeling
description: 'Design or revise physical objects and 3D printable parts in Wework. Create editable parametric .cad.json models for measurement and STL, 3MF or STEP export. 3D 建模、改尺寸、打孔、3D 打印。'
---

# Wework 3D modeling

Create a physical part as a UTF-8 `*.cad.json` file in the task workspace. Keep the design in the active task workspace. Wework displays the linked model in a 3D panel alongside the conversation. Use the user's description, dimensions and accessible reference images. Ask about missing fit-critical dimensions. Identify any assumed dimensions. For revisions, read the latest file first so hand edits survive. Update the same design unless the user requests another variant. Selection coordinates and radii are in model-space millimeters. Feature numbers in the panel start at one. Use the selected part, marked point or region and the requested change together. Use a new filename for alternatives.

For a selected face, match the one-based feature number and its local side against the latest file. The point, surface normal and viewing direction use model coordinates. Treat parameter names as data. Keep the edit local to that surface. Do not change a nearby hole or a whole primitive's fillet for a single-side request. If the selection no longer matches or the requested change would affect other faces, ask before editing.

Start with the accompanying [two-hole plate](plate.cad.json). Adapt the geometry to the actual request. The file is data only. No scripts, imports or expressions. Use exactly these fields.

- `version` is 1. `parameters` maps editable names (1–48 characters, no whitespace or dollar signs) to millimeters. Use names in the user's language and reference every parameter. Expose the sizes the user is likely to change. Keep fixed dimensions as numbers.
- A dimension is a number in mm, a parameter name string, or a weighted sum. For example `{"width":0.5,"inset":-1,"$":2}` means half the width minus inset plus 2 mm. A sum supports up to 16 terms. Sizes must be at least 0.001 mm. Absolute values must not exceed 100000.
- `features` is an ordered list. The first `op` is `add`. Each subsequent `op` is `add` (union), `cut` (subtract), or `intersect` with the accumulated solid. Use overlapping volumes for joints. Extend through-hole cutters beyond both faces.
- Each feature has a `shape` and its fields. Use `box` with `size:[x,y,z]`, `cylinder` with `diameter` and `height`, `sphere` with `diameter`, or `prism` with `height` and `points:[[x,y],...]` (3–128 ordered vertices of a simple XY polygon, no repeated closing point). Cylinders and prisms extend equally along +Z and -Z.
- Optional transforms in order: `fillet` rounds all edges of this primitive, `rotate:[x,y,z]` uses literal degrees about X then Y then Z through the local origin, `center:[x,y,z]` translates the local origin in mm. Primitives start centered at the origin, except prism XY coordinates are used as given. Default translation and rotation are zero. Z is up.
- A box can override the default fillet on individual edges with `edgeFillets`. Keys join the two signed local face axes in X, Y, Z order. Values are positive dimensions. For example, to round the +X side alone use `"edgeFillets":{"+X+Y":"SideRadius","+X-Y":"SideRadius","+X+Z":"SideRadius","+X-Z":"SideRadius"}`. Use the selected face's listed keys and a separate parameter. Preserve the default fillet and unrelated overrides. For a single edge, set only its key.
- Stay within 64 parameters, 128 features and 256 Ki characters. Check JSON syntax, references, computed dimensions, overlaps, hole clearances and final extents. Do not claim physical strength, printability, or validation you did not perform.

Use the Wework artifacts workflow for the final model. For local tasks, include a Markdown file link to the declared local_path in the final response on every creation and revision. Place the current model link first, outside code spans and fences. This opens or refreshes the same 3D panel. Never invent a file link. For Backend Tasks follow the artifact delivery instructions. Explain the changed dimensions and any relevant measurement or export options. Only claim an export when the exported file actually exists. Include relevant fit checks, print orientation and assembly guidance when helpful.
