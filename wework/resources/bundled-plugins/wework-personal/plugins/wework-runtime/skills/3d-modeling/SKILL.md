---
name: 3d-modeling
description: 'Design or revise physical objects and 3D printable parts in Wework. Create editable parametric .cad.json models for measurement and STL, 3MF or STEP export. 3D 建模、改尺寸、打孔、3D 打印。'
---

# Wework 3D modeling

Create a physical part as a UTF-8 `*.cad.json` file in the task workspace. Wework opens this suffix in its built-in 3D editor. Use the user's description, dimensions and accessible reference images. Ask about missing fit-critical dimensions. Identify any assumed dimensions. For revisions, read the latest file first so hand edits survive. Use a new filename for alternatives.

Start with the accompanying [two-hole plate](plate.cad.json). Adapt the geometry to the actual request. The file is data only. No scripts, imports or expressions. Use exactly these fields.

- `version` is 1. `parameters` maps editable names (1–48 characters, no whitespace or dollar signs) to millimeters. Use names in the user's language and reference every parameter. Expose the sizes the user is likely to change. Keep fixed dimensions as numbers.
- A dimension is a number in mm, a parameter name string, or a weighted sum. For example `{"width":0.5,"inset":-1,"$":2}` means half the width minus inset plus 2 mm. A sum supports up to 16 terms. Sizes must be at least 0.001 mm. Absolute values must not exceed 100000.
- `features` is an ordered list. The first `op` is `add`. Each subsequent `op` is `add` (union), `cut` (subtract), or `intersect` with the accumulated solid. Use overlapping volumes for joints. Extend through-hole cutters beyond both faces.
- Each feature has a `shape` and its fields. Use `box` with `size:[x,y,z]`, `cylinder` with `diameter` and `height`, `sphere` with `diameter`, or `prism` with `height` and `points:[[x,y],...]` (3–128 ordered vertices of a simple XY polygon, no repeated closing point). Cylinders and prisms extend equally along +Z and -Z.
- Optional transforms in order: `fillet` rounds all edges of this primitive, `rotate:[x,y,z]` uses literal degrees about X then Y then Z through the local origin, `center:[x,y,z]` translates the local origin in mm. Primitives start centered at the origin, except prism XY coordinates are used as given. Default translation and rotation are zero. Z is up.
- Stay within 64 parameters, 128 features and 256 Ki characters. Check JSON syntax, references, computed dimensions, overlaps, hole clearances and final extents. Do not claim physical strength, printability, or validation you did not perform.

Use the Wework artifacts workflow for the final model. Link the actual file as instructed for the current task. Tell the user to open it, adjust parameters and apply, then measure or export STL, 3MF (geometry) or STEP (solid). Only claim an export when the exported file actually exists. Include relevant fit checks, print orientation and assembly guidance when helpful.
