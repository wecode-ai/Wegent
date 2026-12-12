# Automation Node Insertion Design QA

## Comparison target

- Source visual truth:
  `/Users/hongyu9/.wework/workspace/attachments/draft/1787712294853/image.png`
- Available implementation capture:
  `test-results/desktop-e2e/2026-08-26T03-05-10-596Z-38001/project-automation-node-insert-hover.png`
- Full-view comparison:
  `test-results/desktop-e2e/2026-08-26T03-05-10-596Z-38001/automation-node-insertion-comparison.png`
- Intended state: an execution node is selected or hovered, exposing insertion
  controls before and after the node.

## Viewport normalization

- Source pixels: 1422 × 768.
- Implementation pixels: 2880 × 1920.
- Implementation CSS viewport: 1440 × 960.
- Implementation device scale factor: 2.
- Comparison normalization: both images were scaled to 960 pixels high and
  placed side by side.

## Architecture

```mermaid
flowchart LR
  Trigger[Trigger node] -->|after insertion only| First[First execution node]
  First -->|before / after insertion| Next[Next execution node]
  Next -->|before / after insertion| Dag[DAG group]
  Dag -->|before / after insertion| Stage[DAG stage]
  Stage -. no trailing placeholder .-> End[Workflow end]
```

## Findings

- [P1] Final hover-state screenshot is unavailable.
  Location: workflow node insertion controls.
  Evidence: the available real Electron capture shows the correct canvas and
  removal of the trailing placeholder, but the hover state was lost before the
  screenshot was written, so the plus controls are not visibly proven in the
  comparison image.
  Impact: code and DOM assertions prove the interaction exists, but visual
  fidelity against the Dify reference cannot be signed off from the rendered
  artifact.
  Fix: capture the selected execution node after the unrelated automation
  execution checkpoint is healthy.

## Required fidelity surfaces

- Fonts and typography: existing Wework node typography is preserved; no new
  display font or arbitrary type scale was introduced.
- Spacing and layout rhythm: insertion controls are attached to node side
  centers. The obsolete post-final-stage line and placeholder are deleted.
- Colors and tokens: controls use existing focus, surface, border, and text
  tokens.
- Image quality and asset fidelity: no raster or non-standard source asset is
  replaced; the plus icon remains a vector icon from the existing icon system.
- Copy and content: insertion menus retain the existing task-node and dynamic
  node labels.

## Interaction verification

- Focused Vitest on August 26, 2026:
  `ProjectAutomationView.test.tsx` — 12 passed.
- Unit coverage verifies:
  - the trigger exposes only an after control;
  - every execution stage exposes before and after controls;
  - insertion before a node rewires its dependency through the new node;
  - the obsolete trailing insertion node and append edge are absent.
- TypeScript project check passed.
- Production Electron package build passed.
- A prior real Electron run reached the editor, inserted nodes, saved the rule,
  and captured the available implementation image.
- The final real Electron rerun was blocked before the editor by the unrelated
  `AUTO-2 project_robot` execution producing no completed execution record.

## Full-view comparison evidence

The combined comparison confirms the workflow remains a node-and-edge canvas
and that no synthetic final-stage extension is visible. It cannot verify the
requested hover affordance because the available capture does not retain that
interaction state.

## Focused-region evidence

Blocked. A focused selected/hovered node capture could not be produced because
the project-automation checkpoint fails in the unrelated cloud execution phase
before reaching the editor.

## Comparison history

1. Initial implementation:
   - Moved insertion actions from edge placeholders onto workflow nodes.
   - Added before and after controls to execution and DAG-stage nodes.
   - Removed the final append edge and trailing insertion node.
2. Interaction correction:
   - Added selected-state visibility so the controls remain visible after node
     selection and are capturable in Electron.
3. Verification:
   - DOM and persistence assertions pass.
   - Final visual capture remains blocked by the upstream automation execution
     failure described above.

## Implementation checklist

- Restore the unrelated `AUTO-2 project_robot` execution fixture.
- Rerun the `project-automation` Electron checkpoint.
- Compare a focused selected-node capture against the Dify source.

## Follow-up polish

- None identified from code, DOM, or the available full-view evidence.

final result: blocked
