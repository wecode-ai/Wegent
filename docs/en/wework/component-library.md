---
sidebar_position: 30
---

# Wework component library

Wework uses the React behavior layer from [UI SDK](https://github.com/vercel-labs/ui), pinned to `0.1.0-beta.10` for both `@ui-sdk/core` and `@ui-sdk/react`. The SDK owns semantics, keyboard behavior, focus and popups. Project components own visual tokens, sizing and domain adapters. Follow `wework/DESIGN.md` for visual decisions.

See the [component migration review](./component-migration-review.md) for per-page source conclusions, actual Story observations and unverified boundaries.

## Entry points

| Entry                                     | Contents                                                              |
| ----------------------------------------- | --------------------------------------------------------------------- |
| `@wegent/collaboration/controls`          | Base controls, settings layouts, menus and permission selection       |
| `@wegent/collaboration/controls/entities` | People, collaborators, group members, agents, models and board fields |
| `wework/src/components/library/index.ts`  | Desktop entry including project spaces, devices and participants      |
| `wework/src/stories/`                     | Runnable examples of production components                            |
| `wework/.storybook/`                      | Isolated preview, themes, localization and AI MCP configuration       |

Shared implementations live in `packages/collaboration/src/controls/`. Domain adapters remain with their owners and are exported through the common entry. Callers own requests, permission checks, identifiers and persistence.

Built-in DSH extensions render shared controls in the desktop host's React tree through a `module` contribution. Legacy `attach` slots use a separate React root, and passing shared components across that boundary causes rendering or Hook errors. Pass domain data, subscriptions and actions across the boundary, and import controls in the host module. Verify mounting and interaction from the actual entry point in packaged Electron.

## Run

```bash
pnpm --filter wework storybook
pnpm --filter wework storybook:build
pnpm --filter wework components:audit
```

The local preview defaults to `http://127.0.0.1:6006`, with English, Chinese, light and dark modes. Examples use local state and sample data without starting desktop runtimes or connecting personal accounts.

Current examples cover buttons, fields, textareas, checkboxes, switches, selects, searchable and multiple selection, sliders, segmented controls, settings rows, dialogs, models, permissions, collaborators and devices. Applicable examples include disabled, read-only, empty, loading, failed and indeterminate states.

## Customize subagent avatars

### Create an importable theme

Select **Download static template** under **Settings → Personal → Appearance → Subagent avatars → Theme packs** in the desktop app. Unzip it, edit the name in `manifest.json`, and replace the artwork. A minimal package contains this manifest, `leader.svg`, and `member.svg` in one directory.

```json
{ "version": 1, "name": "Citrus Cats" }
```

- Optionally add `leaderWorking.svg` for the busy leader and `working.svg`, `done.svg`, `interrupted.svg`, and `failed.svg` for members. Missing states use the corresponding base image.
- For different names or formats, add `"images": { "leader": "leader.png", "member": "member.webp" }` to the manifest. Paths are relative to it. Use static, transparent square images up to 2048 pixels per side. Keep SVG files within 512 KiB and use self-contained shapes without scripts, stylesheets, external resources, or animation.
- Limit names to 96 UTF-8 bytes, the manifest to 16 KiB, and the package to 64 entries and 4 MiB each compressed and expanded. Import the folder directly or zip the files together. Put the manifest at the archive root or one directory below it.

### Create animated avatars

Open **Settings → Personal → Appearance → Subagent avatars → Theme packs** and select **Download animated template**. Unzip it and edit `manifest.json` and `spritesheet.webp`. Use equal cells on a transparent background, starting each sequence at the left edge of a row. To use PNG, specify its filename in the manifest. This example uses four columns, one idle row and one working row.

```json
{
  "version": 2,
  "name": "My Cats",
  "spritesheet": "spritesheet.webp",
  "columns": 4,
  "rows": 2,
  "animations": {
    "idle": { "row": 0, "frames": 4, "fps": 3 },
    "working": { "row": 1, "frames": 4, "fps": 8 }
  }
}
```

- `row` is zero-based. Each of the `frames` cells must have visible pixels. `fps` is an integer from 1 to 30, defaulting to 8. The grid defaults to 8 rows and 8 columns and supports up to 11 rows and 8 columns. Sheets can be up to 2048 pixels wide and 16,384 pixels tall, with at most 12,582,912 pixels. Width must divide evenly by columns and height by rows times variants. Static package size and file count limits apply.
- `idle` and `working` are required and loop. Optionally provide `leader` and `leaderWorking`. Leaders use the corresponding member art by default. A lone `leader` covers both leader states.
- Optional `starting` plays once for new members before work begins. `done`, `interrupted`, and `failed` play once and hold their last frame, using idle artwork if omitted. Reduced motion shows still poses.
- Export either built-in theme to edit it. Set `variants` to the number of vertically stacked grids (default 1). Image dimensions and file size determine how many grids fit. Each grid has `rows` rows and shares the animation map. The leader uses the first grid. Work Pets layouts use a single grid.
- Packs with 1 to 3 grids cycle in assignment order. With 4 or more grids, each batch of assignments shuffles the available looks. Members from different batches may share an avatar. Import preserves up to 96 × 96 pixels per frame. Each grid is converted to 8 rows and 8 columns. If the combined height would exceed 16,384 pixels or the converted PNG exceeds 12 MiB, the client scales the artwork down proportionally and checks it again. For 16 HD looks, use a 768 × 12,288 sheet with `"variants": 16`. Existing themes still work. Reimport high-resolution originals to restore detail.
- With `monochrome: true`, the image alpha acts as a mask so the robot follows the text color. Set it to `false` for colored robots. Each theme defines its own `starting` sequence. Only the duck hatches.
- To reuse a Work Pets sheet you have rights to, name it `spritesheet.webp` and supply `{"version":2,"name":"My Pet","layout":"work-pets"}`. For PNG, set `spritesheet` to the filename. Both 1536 × 1872 and 1536 × 2288 sheets use 192 × 208 cells. Rows 0, 3, 7, 4, 6 and 5 map to idle, starting, working, done, interrupted and failed. Override individual entries using `animations`. Movement, review and look directions are unused by default.
- In **Theme packs**, preview with **Import folder** or **Import ZIP**, confirm, then select the theme. Reimport under the same name and select **Replace theme** to update it.

### Develop a built-in avatar component

Use the state control in Storybook under `Business/SubagentAvatar` to preview robots, the default ducks, startup animations, and replacement artwork. Web and desktop share `@wegent/collaboration/conversation`. Load `@wegent/collaboration/styles.css` in the host.

- Choose a stable ID for each new built-in avatar. Wework saves this ID in user preferences. The IDs `cat` and `static` are reserved for the animated cat template and the static template, respectively.
- Every built-in avatar must use the same ID for its component in [subagentAvatars](../../../packages/collaboration/src/conversation/avatars/SubagentAvatar.tsx) and its manifest and sprite sheet in [builtInThemes](../../../packages/collaboration/src/conversation/avatars/builtInThemes.ts). Without the latter entry, the export action in Settings fails type checking. Add `workbench.appearance_subagent_avatar_<id>` to both language versions of `common.json` to label the option in **Settings → Personal → Appearance → Subagent avatars**.
- Place `<DuckAvatar state="working" assignmentIndex={1} />` in a sized container for standalone use. Pass `isLeader` for the scarf. Members cycle through accessories by zero-based assignment index.
- To replace all artwork, wrap the common parent of the conversation and side panel with `TeamTheme` below. Define the artwork at module scope so message updates preserve mounted avatars. Use `seed` to distinguish members and `assignmentIndex` to select accessories. Leave sizing, clicks, and status text to the host. Respect reduced motion in custom animations.

```tsx
import type { ReactNode } from 'react'
import { Bird, Feather } from 'lucide-react'
import { SubagentAvatarContext, type SubagentAvatarArtProps } from '@wegent/collaboration/conversation'

function BirdAvatar({ isLeader, state }: SubagentAvatarArtProps) {
  const Icon = isLeader ? Bird : Feather
  return <Icon className="size-full" fill={state === 'working' ? 'currentColor' : 'none'} />
}

function TeamTheme({ children }: { children: ReactNode }) {
  return <SubagentAvatarContext.Provider value={BirdAvatar}>{children}</SubagentAvatarContext.Provider>
}
```

## AI access

Storybook enables `@storybook/addon-mcp` and component manifests. An HTTP MCP client can connect to `http://127.0.0.1:6006/mcp` after startup to inspect documentation and examples. The repository does not edit personal MCP configuration.

Find the existing component and Story before editing production callers. `componentCatalog.test.tsx` uses the UI SDK agent to verify discovery and operation of the base composition by accessible name. Name every control and provide stable option values. Display names must not replace domain identifiers.

## Consistent usage

Use `ActionMenu` for commands and `SelectField` for choosing a value. Use `SearchableSelect` for searching, grouping and multiple selection, while preserving domain request cancellation and permission filtering. Use `Switch`, `Checkbox` and `RadioGroup` for their corresponding settings. Page tabs use `TabsRoot`, `TabsList` and `TabsTab`. Use `appearance="surface"` in desktop window chrome, where the tab background identifies the active workspace.

Use the shared [sliding segmented control](../../../wework/DESIGN.md#68-sliding-segmented-controls) `SegmentedControl` for mutually exclusive settings and filters within a view, including the Agent capability source and compact settings. Keep the segments in one row of equal widths. Only the selection background moves. Labels, icons and counts stay in place. Switch immediately when Reduce Motion is on. Use tabs for page navigation. See the [Storybook example](../../../wework/src/stories/SegmentedControl.stories.tsx).

Use `activateSelected` when activating any single-select option starts a follow-up action. For example, choosing the current project again lets a task link to a different Issue in that project.

Settings pages reuse `SettingsGroup` and `SettingsRow`. Controls serving the same purpose share dimensions, radii, selected and disabled states, and feedback. Containers express layout differences. Mobile targets are at least 44px; desktop density follows the design guide. Production text uses i18n.

Forms compose the shared `Field`, `FieldLabel`, `FieldDescription` and `FieldError` parts with visible labels. Inputs and selects use full-width `default/outline` controls: 36px on desktop and 44px on mobile. `MenuSelect field` requires a `label` and uses the same composition; settings rows and toolbars keep `dense/plain` with a stable `accessibleLabel`.

Use `ComposerContextButton` for composer context actions and `appearance="composer"` on `SelectField` or `SearchableSelect` when choosing a value. Collaboration projects use `ComposerProjectSelector` with project options and an accessible name. Compare idle, hovered and expanded states in `Business/ComposerProjectSelector → Composer Context Row`. The shared controls provide typography, color, dimensions and focus states. Callers supply data, content and layout widths.

Use the same appearance for assignee and plugin pickers in composer toolbars. A selected workspace shows its name. Discussion toolbar actions wrap when space is limited so that their labels stay readable. Use `appearance="property"` for inline Issue property pickers and the outlined appearance for edit form fields.

Use `ParticipantField` and `ParticipantToken` to show selected people and the add action in one field, as in Issue and project creation.

Use the `Button` variants `primary`, `ghost`, `outline` and `destructive` for dialog footer actions. Inline deletion uses `DeleteIconButton` or `destructive-ghost`. Controls in the same group share a `size`, and Button supplies the disabled treatment.

## Desktop workbench status bar

The full desktop workspace uses a single row at the bottom of the window. Keep the rounded content corners and match the status bar to the window frame.

- A single click on the gear on the left opens Settings directly. When a cloud address is configured and the user is signed out, Sign in to Wegent opens the authorization dialog and the adjacent arrow opens Account and settings. After sign-in, the username or email opens the menu. Use a profile icon for local-only accounts.
- Follow Plugins with a cloud icon and the total number of online devices, including busy devices and this computer when online. If this computer is the only device, place My devices in Account and settings instead. Show the update button on the left only when an update is available.
- Reserve no space for healthy cloud or local services. Display separate alerts when attention is needed. Being signed out does not trigger an alert.
- Leave the middle clear. On the right, show Model quota, Away mode, the bell and feedback in that order.
- Fetch quota automatically once the workspace is ready. Show remaining quota by source. Each group uses its lowest remaining percentage across periods. A range appears when groups from the same source differ. Only the gauge appears when space is tight. Include the cloud balance for signed-in cloud users. Keep the icon and tooltip when data is unavailable. Clicking the summary or icon opens [quota details](./settings.md#account-menu-quota-details), reset times and a refresh action.

## Desktop workbench sidebar

Use a 4px grid in the main sidebar. Reuse `DesktopSidebarNavItem` for destinations and `DesktopSidebarSectionHeader` for collapsible sections.

- Apply `sidebar-row` to each single-line item. Adjacent rows touch and their centers are 32px apart. Sortable containers add no row gap.
- Allow 4px on each side of the rail and 8px inside each row. A 16px icon box starts at 12px, followed by an 8px gap. Icon labels and tasks within a project start at 36px. Plain pinned titles start at 12px.
- Place a 32px list row directly below the action row. If a 24px heading comes first, leave 4px above it. Leave 24px between sections. The `sidebar-section-heading` box is 24px high with 8px below it. Device names occupy a full row. Separate device groups by 8px.
- Two-line priority tasks need at least 48px. Check sibling label origins and row centers on hover, focus and expansion.

### Header and trailing actions

Reserve space for native controls in the 48px window bar. Place + (Open new tab) beside the title or tabs.

- Show one pending preview beside the sidebar toggle. Use only a small source icon and a gray summary on a lightly tinted background, with no arrow. Show the source on hover. With the sidebar expanded, leave this space clear for dragging when the queue is empty or Pending is open. Collapsing the sidebar hides the preview and moves Workbenches next to the toggle.
- All four views share one row below the window bar. Place Workbenches immediately after WeWork on the left. Keep the label visible in a narrow sidebar. Only the custom workbench list scrolls. Keep Manage workbenches below a divider at the bottom of the menu. Place the magnifying glass followed by More tools (…) on the right. Search conversations in Task, Assistants and Pending. Search issues in Collaboration. Menu options depend on the current view.
- Give Task, Assistants, Collaboration and Pending equal columns, 40px tall on desktop and 44px on mobile. Center icons, labels and counts with 4px gaps. As space shrinks, omit the icons first, then use icons and counts with accessible names. Use a semibold label and a centered 32×2px underline for the selected tab. Slide the line over 300ms and fade the destination in over 150ms. Switch immediately with reduced motion.
- Use `SidebarCountBadge` for sidebar tabs and the assistant list. Use dark gray tabular digits on light gray in light mode and light digits on translucent light gray in dark mode. Invert the selected tab’s badge. Keep column widths and font weight stable as counts change.
- In wider windows, leave 8px between the tabs and the 32px action row. Keep the first two row centers 32px apart. Align New task and New issue with the list below. Center the icon 20px from the left edge of the sidebar, leave an 8px gap and start the label at 36px with weight 600. In Assistants, place Delegate work in the shared More tools menu. Switch tabs to leave Pending.
- Use `sidebar-actions` for trailing groups, `sidebar-icon-action` for ordinary icon buttons and `dense` menu triggers. In wider windows, center a 16px icon in a 28px square target. A 4px gap places the centers 32px apart. At window widths of 767px or less, give Search and More tools each a target of at least 44px × 44px.
- In wider windows, align More tools, section add buttons and the last project action on an axis 20px from the right edge. Standard icon boxes end 12px from that edge.
- Place the Task views split button to the right of New task. Use the shared sidebar icon, hover and selected styles. Show the three-line filter icon for priority filtering. The left button runs the current action and the right arrow opens the menu. Give each side its own click target and keyboard focus.
- Switching between the four main views restores each view’s last selected page without adding a top tab. Each sidebar tab’s context menu contains only Mark all read, disabled when the tab has no unread items.
- Place Scheduled as a small text button on the right of the Personal assistants heading, just before the + button. Show independent tasks and events for visible personal assistants in one list. Preserve existing task settings and keep chat drafts when users return.
- In personal assistant chats, keep Schedule in the right pane header to manage that assistant’s events. The Schedule button beside the composer starts a new event with the draft text. Keep attachments in the chat. Wait for confirmation before saving or running. Hide both actions in team chats.
- Size the left-aligned Pending and Handled `SegmentedControl` to its contents. Use plain digits for list totals to distinguish them from unread badges. Show Dismiss all only on a nonempty Pending list.
- Use an `outline` button for Dismiss all and for Mark all read in the notification center. Separate each from Refresh with a 1×16px vertical line and 6px on either side. Keep text as space tightens, then use an icon with a tooltip and an accessible name. When the bulk action disappears, remove the line and keep Refresh on the right.

### Conversation title bar

Use `text-heading-sm` (18px by default) at weight 600 for the sidebar brand and `text-base` (14px by default) at weight 500 for desktop conversation titles. Use `text-text-secondary` for the folder and resting toolbar icons on both sides. Keep the title in the primary text color. Preserve hover, selected, menu-open and keyboard focus feedback.

- Center a 16px icon in each 28px square target. Inset the outer icon boxes 12px from the pane edges. Leave 4px between adjacent targets for a 16px icon gap and 32px center distance. This includes the expand and folder buttons.
- Conversation titles and sidebar rows share `workbench-icon-label`. Include button padding in the 8px gap from the folder icon box to the first character. Keep project details and rename targets separate even when the title truncates.
- Measure the following offsets from the left edge of the conversation pane. The expand icon starts at 12px when the sidebar is collapsed. Keep the trailing icon fixed as right panel controls appear or disappear.

| Sidebar | Folder left | Title with folder | Title without folder |
| --- | --- | --- | --- |
| Expanded | 12px | 36px | 12px |
| Collapsed | 44px | 68px | 44px |

See the [sidebar design specification](../../../wework/DESIGN.md#53-sidebar).

## Panel action rows

Use [`PanelActionRow`](../../../packages/collaboration/src/controls/PanelActionRow.tsx) from `@wegent/collaboration/controls` for a panel row with one primary action, such as Changes. Give a long label `min-w-0 flex-1 truncate` and keep the leading icon and trailing count fixed.

- Reserve at least 12px of padding on each side of the panel. Extend the highlight and hit area 8px past each end of the divider. Keep the icon and count aligned with the divider on hover, keyboard focus and expansion.
- For a control with its own semantics, such as a branch picker, apply `panelActionRowLayout` to its trigger and preserve its keyboard and focus handling. Sidebar rows, menu items and settings rows keep their own spacing rules.
- Open `Controls/PanelActionRow → Long Label → Interactions` in Storybook to check both gutters and count alignment before and after expansion, click to expand and Enter to collapse.
- See the [design specification](../../../wework/DESIGN.md#panel-action-rows) and [Storybook examples](../../../wework/src/stories/PanelActionRow.stories.tsx).

## Popup ownership

`DialogSurface` composes SDK Dialog or AlertDialog. Callers control dismissal and pending-operation cancellation gates. Existing application backdrops can use its default inline layout; browser top-layer content uses `inline={false}`. Embedded steps use `InlinePanel` for Escape layering and focus recovery; the parent retains modal isolation.

Floating drawers use `DialogSurface`’s `onOutsidePress` to handle backdrop clicks through their existing unsaved-change and pending-operation guards. The outer drawer owns modal interaction for embedded pages.

Keep one focus and dismissal owner per popup. Remove old Escape, Tab loops, background isolation and positioning listeners when adopting SDK popups. Specialized editors retain their editing behavior; surrounding controls use the project library.

## Coverage and verification

Migration is still in progress. The current examples do not prove every production interface has migrated. `components:audit` reports native JSX controls and handwritten widget roles in production source, as well as native controls that built-in DSH clients create with React `createElement`. JSX elements supplied for SDK render composition and hidden browser file inputs are excluded. Review its findings alongside production usage, type checking, behavior tests and real previews.

Update examples, documentation and callers together for public component changes. Preserve existing test IDs. Do not commit temporary screenshots, logs or generated builds. Existing push hooks and CI own full regression runs; follow repository policy for focused local verification.

## Business examples

| Storybook section                | Behavior to inspect                                                             |
| -------------------------------- | ------------------------------------------------------------------------------- |
| Business/IssueOwnerPicker        | Unassigned, people, disabled assignment                                         |
| Business/MemberSearchPicker      | Search, multiple selection, loading, directory errors, pending save             |
| Business/ProjectAgentPicker      | Agent selection, empty directory, loading, failure and disabled pending actions |
| Business/GroupParticipantsEditor | Leader, members, responsibilities and read-only roster                          |
| Business/ProjectSpacePickerMenu  | Local/cloud grouping, search, sorting and clearing selection                    |
| Business/ProjectBoardGroupPicker | Board field search and empty fields                                             |
| Business/BoardViewTagPicker      | Existing tags, used tags, new tags and length validation                        |

These are production components with local state and deterministic sample data. Use the toolbar to compare Chinese/English and light/dark. A static build proves module resolution, not browser rendering or production services.

The local MCP handshake, tool discovery, `docs-list`, `docs-show` for ProjectAgentPicker and `stories-preview` were verified against the running development server. Preview URL generation is not a browser interaction test.

The public catalog also includes Business/IssueParticipantPicker (search, empty, directory failure and disabled states) and Business/GitAccountConfiguration (normal, inline, open failure and device permission cases). Git configuration examples record destinations locally; they never open external settings or credentials.

Business/BranchPicker covers loading, empty branches, retry after directory failure, and disabled branch actions. Controls/SelectField includes KeyboardSequence with fields before and after the select for focus navigation checks.

## Example index and public API coverage

These links open runnable Story source. Examples use production controls or traced production composition adapters. The toolbar supplies Chinese/English and light/dark themes. Add new public controls to this index.

| Story source                                                                                   | Coverage                                                                                            |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [ActionButtons](../../../wework/src/stories/ActionButtons.stories.tsx)                         | Production component and applicable states                                                          |
| [BoardViewTagPicker](../../../wework/src/stories/BoardViewTagPicker.stories.tsx)               | Production component and applicable states                                                          |
| [BranchPicker](../../../wework/src/stories/BranchPicker.stories.tsx)                           | Production component and applicable states                                                          |
| [Button](../../../wework/src/stories/Button.stories.tsx)                                       | Production component and applicable states                                                          |
| [Checkbox](../../../wework/src/stories/Checkbox.stories.tsx)                                   | Production component and applicable states                                                          |
| [Collapsible](../../../wework/src/stories/Collapsible.stories.tsx)                             | Closed, initially expanded; retained panel input                                                    |
| [ComposerComparison](../../../wework/src/stories/ComposerComparison.stories.tsx)               | Three production composer chains plus task-level speed, cache-hit, zero-hit, settled and usage-only states. In Persistent Commands, toggle the setting and compare `/goal`, `/persistent` and **+ → Goal**. The production editor simulates sends locally so you can try several follow-ups. |
| [ComposerProjectSelector](../../../wework/src/stories/ComposerProjectSelector.stories.tsx)     | Production component and applicable states                                                          |
| [DeviceSelect](../../../wework/src/stories/DeviceSelect.stories.tsx)                           | Production component and applicable states                                                          |
| [Dialogs](../../../wework/src/stories/Dialogs.stories.tsx)                                     | Production component and applicable states                                                          |
| [Feedback](../../../wework/src/stories/Feedback.stories.tsx)                                   | Production component and applicable states                                                          |
| [GitAccountConfiguration](../../../wework/src/stories/GitAccountConfiguration.stories.tsx)     | Production component and applicable states                                                          |
| [GroupParticipantsEditor](../../../wework/src/stories/GroupParticipantsEditor.stories.tsx)     | Production component and applicable states                                                          |
| [IconButton](../../../wework/src/stories/IconButton.stories.tsx)                               | Production component and applicable states                                                          |
| [IssueOwnerPicker](../../../wework/src/stories/IssueOwnerPicker.stories.tsx)                   | Production component and applicable states                                                          |
| [IssueParticipantPicker](../../../wework/src/stories/IssueParticipantPicker.stories.tsx)       | Production component and applicable states                                                          |
| [LayoutRegression](../../../wework/src/stories/LayoutRegression.stories.tsx)                   | Production component and applicable states                                                          |
| [MemberSearchPicker](../../../wework/src/stories/MemberSearchPicker.stories.tsx)               | Production component and applicable states                                                          |
| [MenuPrimitives](../../../wework/src/stories/MenuPrimitives.stories.tsx)                       | Production component and applicable states                                                          |
| [Menus](../../../wework/src/stories/Menus.stories.tsx)                                         | Production component and applicable states                                                          |
| [ModelSelector](../../../wework/src/stories/ModelSelector.stories.tsx)                         | Use this picker for single-model fields. Set `field.defaultOption` to offer inheritance, which returns `null`. Use `ModelReferenceField` for catalogs with only IDs and labels. See the Settings Field story. Model picker, reasoning slider and ∞ Persistent mode for supported models. Turn on the demo switch in the Persistent Mode story. Drag right from Ultra and release when ∞ fills. Drag ∞ left to preview ordinary efforts. Start the demo in Persistent mode to see the timer and sleep countdown. |
| [OverlayParts](../../../wework/src/stories/OverlayParts.stories.tsx)                           | Arrows, shortcut hints, context and data menus                                                      |
| [PanelActionRow](../../../wework/src/stories/PanelActionRow.stories.tsx)                       | Panel actions, long labels and disabled states                                                      |
| [PermissionModeSelector](../../../wework/src/stories/PermissionModeSelector.stories.tsx)       | Production component and applicable states                                                          |
| [Popover](../../../wework/src/stories/Popover.stories.tsx)                                     | Production component and applicable states                                                          |
| [Progress](../../../wework/src/stories/Progress.stories.tsx)                                   | Production component and applicable states                                                          |
| [ProjectAgentPicker](../../../wework/src/stories/ProjectAgentPicker.stories.tsx)               | Production component and applicable states                                                          |
| [ProjectBoardGroupPicker](../../../wework/src/stories/ProjectBoardGroupPicker.stories.tsx)     | Production component and applicable states                                                          |
| [ProjectCollaboratorPicker](../../../wework/src/stories/ProjectCollaboratorPicker.stories.tsx) | Production component and applicable states                                                          |
| [ProjectSpacePickerMenu](../../../wework/src/stories/ProjectSpacePickerMenu.stories.tsx)       | Production component and applicable states                                                          |
| [RadioGroup](../../../wework/src/stories/RadioGroup.stories.tsx)                               | Production component and applicable states                                                          |
| [RangeSlider](../../../wework/src/stories/RangeSlider.stories.tsx)                             | Production component and applicable states                                                          |
| [Resizable](../../../wework/src/stories/Resizable.stories.tsx)                                 | Horizontal, vertical, disabled, controlled layout and commit saving (local state)                   |
| [ScrollArea](../../../wework/src/stories/ScrollArea.stories.tsx)                               | Production component and applicable states                                                          |
| [SearchableSelect](../../../wework/src/stories/SearchableSelect.stories.tsx)                   | Production component and applicable states                                                          |
| [SegmentedControl](../../../wework/src/stories/SegmentedControl.stories.tsx)                   | Production component and applicable states                                                          |
| [SelectField](../../../wework/src/stories/SelectField.stories.tsx)                             | Production component and applicable states                                                          |
| [Settings](../../../wework/src/stories/Settings.stories.tsx)                                   | Groups, responsive navigation and model connection form                                             |
| [Switch](../../../wework/src/stories/Switch.stories.tsx)                                       | Production component and applicable states                                                          |
| [Tabs](../../../wework/src/stories/Tabs.stories.tsx)                                           | Production component and applicable states                                                          |
| [Field](../../../wework/src/stories/Field.stories.tsx)                                         | Form labels, descriptions, errors and default/outline controls                                      |
| [TextField](../../../wework/src/stories/TextField.stories.tsx)                                 | Production component and applicable states                                                          |
| [Textarea](../../../wework/src/stories/Textarea.stories.tsx)                                   | Production component and applicable states                                                          |
| [Toast](../../../wework/src/stories/Toast.stories.tsx)                                         | Success, error, loading; real anchored long TransientNotice, 2200ms dismissal and persistent action |
| [VirtualTree](../../../wework/src/stories/VirtualTree.stories.tsx)                             | Empty, disabled, 1000 virtual rows, revealing a distant node                                        |
| [InlinePanel](../../../wework/src/stories/InlinePanel.stories.tsx)                             | Real TemplatePanel embedded in its parent Dialog; regular/pending steps, Escape and focus recovery  |

| [AutomationTaskSelection](../../../wework/src/stories/AutomationTaskSelection.stories.tsx) | Production automation task search, offline items and empty state |
| [ConversationQueue](../../../wework/src/stories/ConversationQueue.stories.tsx) | Production components and relevant states |
| [SubagentAvatar](../../../wework/src/stories/SubagentAvatar.stories.tsx) | Robots, ducks, startup animations, replacement artwork, and five states |
| [PlanningDragAndDrop](../../../wework/src/stories/PlanningDragAndDrop.stories.tsx) | Production components and relevant states |
| [RuntimeSettingsPage](../../../wework/src/stories/RuntimeSettingsPage.stories.tsx) | Production components and relevant states |
| [Sortable](../../../wework/src/stories/Sortable.stories.tsx) | Production components and relevant states |
| [TaskDescriptionEditor](../../../wework/src/stories/TaskDescriptionEditor.stories.tsx) | Production components and relevant states |
| [ViewportReview](../../../wework/src/stories/ViewportReview.stories.tsx) | Production components and relevant states |

The public entry audit below excludes type-only exports. Parts are shown in valid compositions rather than isolated from their roots. This is source coverage, not acceptance of every product page.

| Category                        | Count | Missing examples                                         |
| ------------------------------- | ----- | -------------------------------------------------------- |
| Direct production examples      | 100   | 0                                                        |
| Production composition examples | 5     | 0                                                        |
| Nonvisual APIs                  | 7     | Contexts, controllers and toaster; used with their roots |

`Resizable` delegates dragging and keyboard sizing to the SDK. Save in `onLayoutCommit`; update controlled layouts in `onLayoutChange`. `CollapsibleRoot/Trigger/Panel` replace independent disclosure logic. `ToastRegion` owns a local toaster queue; `TransientNotice` supplies business messages and anchoring. Action notices persist, ordinary notices dismiss automatically, and example callbacks remain stable.

Index, format and type checks do not replace browser interaction verification of new examples. Prior static build and MCP success does not automatically validate later additions.

Use `InlinePanel` for a step inside an existing dialog. It owns Escape layering and focus recovery without adding a modal role. The example composes the real `TemplatePanel`; the parent dialog retains background isolation and overall cancellation.

The initial inventory covered 52 Story files and 112 public value exports. Of those exports, 100 had direct examples, 5 have production composition examples, and 7 are nonvisual APIs. `SortableDragArea` is demonstrated with an independent keyboard handle and text fields excluded from pointer activation. This inventory comes from public exports and Story source. Source review, running Story checks, and native production-page acceptance are separate evidence.
