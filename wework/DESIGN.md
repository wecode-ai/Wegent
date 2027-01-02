# Wework Codex UI design specification

**Put the work first.** In an unfocused window, a person should be able to
identify the work item, see what changed and find the next action. The
surrounding tools should stay in place while content, focus and status change.

| Start here                                                  | Decision                                                                                              |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [Compose a view](#2-product-character)                      | What deserves attention, what stays adjacent and what can wait?                                       |
| [Set the visual hierarchy](#3-foundations)                  | Choose type, spacing, edges and [semantic colors](#4-color-system).                                   |
| [Choose a control](#6-component-recipes)                    | Match intent to a shared component and density.                                                       |
| [Handle change](#7-interaction-and-state)                   | Decide what stays visible during loading, failure, navigation and [resizing](#9-responsive-behavior). |
| [Review the result](#13-implementation-and-review-contract) | Check the whole window, [accessibility](#10-accessibility) and the transition between states.         |

## 1. Source, scope, and update policy

This guide and the relevant contracts below govern new and changed Wework UI.
**Must** is required. **Should** is the default and deviations need a written
reason. **May** is optional. Existing deviations are migration debt. Address
them in the owning component when it is in scope.

| For changes to                                                 | Read the applicable contract                                                     |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [Desktop workbench](../docs/specs/wework/workbench.md)         | Shell, home, native windows, terminals, devices, app discovery and notifications |
| [Project collaboration](../docs/specs/wework/collaboration.md) | Project settings, boards, Issue drawers, activity, execution and host boundaries |
| [Conversations](../docs/specs/wework/conversation.md)          | Reading position, messages, rendering, runtime state, queues and recovery        |
| [Composer](../docs/specs/wework/composer.md)                   | Context, editing, images, models, plugins, autocomplete and submission           |

Use the same rule wherever the user has the same intent. Keep cross-surface
decisions here, exact behavior and data ownership in the linked contracts,
and control implementations in the [component library](../docs/en/wework/component-library.md)
([中文](../docs/zh/wework/component-library.md)). When a rule changes, update
its owner and link to it. A feature name or host alone does not justify a variant.

Resolve conflicts in this order.

1. Accessibility, security and native platform requirements.
2. [Contributor rules](AGENTS.md), this guide and the applicable contracts.
3. Conforming Wework semantic tokens and shared component APIs.
4. A verified recipe from the audited Codex desktop baseline.
5. A new pattern only when those sources cannot express the need.

The baseline combines the 2026-07-16 Codex desktop audit with supplied
`3024px × 1794px` light-theme captures of home and a local conversation.
A newer supplied reference governs composition. Use audited source values
for logical dimensions, interaction and resizing. Keep each recipe from
one version. Never import the reference bundle, fonts, extracted assets
or hashed classes. Historical measurements describe visual targets.
Resolve differences centrally through shared components.

### 1.1 Apple Human Interface Guidelines

When designing or changing a Wework frontend feature, consult the relevant
[Apple Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines/)
topics and use them to resolve concrete questions about layout, navigation,
controls, feedback, or accessibility. Apply the guidance to the feature's
platform and workflow using Wework's Codex visual and interaction baseline. The
decision order above governs how the guidance applies.

- **Clarity.** Use readable text, descriptive labels, and a clear visual
  hierarchy so people can recognize the current state and available actions.
- **Content priority.** Give the user's work and primary action prominence.
  Keep supporting controls secondary and show them where they are useful.
- **Spatial hierarchy.** Use layout, layering, and purposeful transitions to
  communicate where people are and how views, panels, and dialogs relate.
- **Consistency and feedback.** Reuse familiar controls and interaction patterns.
  Show progress, completion, and errors at the point of interaction. Offer a
  recovery action when one is available.
- **Accessibility.** Design for keyboard navigation, visible focus, screen
  readers, readable text at larger sizes, and sufficient contrast. Pair color
  with text, icons, or another indicator when conveying status.

## 2. Product character

Wework is a compact desktop workbench for tasks, projects and agent
conversations. Its signature is a continuous neutral shell behind a raised
work surface, precise control groups and a generous reading column. A task
can run for hours. Keep the place where the user reads, types or decides
stable as progress arrives.

**Start with the decision.** Name the object, the evidence the person needs
and the action they can take. Put them together. Keep secondary facts quieter
and reveal advanced controls when relevant. Reuse known values and group
fields people decide together. When the user opens an Issue, lead with the
Issue and its status. Reveal the edit fields on Edit.

| User intent                | Compose around                                                                          | When space is tight                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Scan and compare           | Aligned rows with a stable leading column, a flexible title and reserved trailing state | Shorten repeated context first. Keep the differentiating value and the action reachable.            |
| Read and respond           | One bounded column for the source, content and response                                 | Wrap the content. Move long supporting material into a disclosure. Keep the reply with its context. |
| Inspect while working      | A detail pane beside the selected object                                                | Show one layer at a time. Back restores the prior selection, scroll position and draft.             |
| Edit related values        | Persistent labels, grouped fields and one save area close to the changes                | Stack groups in reading order. Keep error recovery and save actions reachable above the keyboard.   |
| Manipulate spatial content | A canvas, diff, terminal or board using the available pane                              | Keep two-dimensional scrolling local to that surface. Keep surrounding controls in view.            |

### One question, from arrival to resolution

A single pending question is a normal work item. In a wide list/detail view,
keep the source in the list and give the question the strongest type in the
detail pane. Align the evidence, choices, reply and submit action to the same
reading column. Avoid repeating the full list title. A short answer needs only
enough width to understand and edit it.

In a narrow pane, carry the source into a quiet line above the question.
Summarize available evidence before the choices so a routine decision can
be made here. Never invent evidence or metadata. Identify missing information
when it affects the decision.
Let long options wrap. Put supporting logs behind a disclosure.

A submission failure keeps the answer and places the retry beside it.
If success removes the focused item, move focus to the next meaningful item
or the list heading. If the user has moved on, preserve their current focus
and selection. Reading a question never resolves it. Approvals keep their
dedicated controls and authorization.

### 2.1 Prohibited visual directions

Keep the first impression neutral and content-led in the default theme.
Use one strongest action per group. Avoid colorful feature grids, decorative
gradients, glows, glass, heavy outlines, competing shadows and oversized hero
copy. Prefer alignment to repeated cards or pills. The [home composition](#54-new-task-home-baseline)
and its four colored category icons are scoped to starting work.

## 3. Foundations

### 3.1 Base unit and spacing

Codex uses a `4px` base unit. Use multiples of 4 for layout. Values such as
`2px`, `5px`, `6px`, and `10px` are allowed only where the audited component
recipe uses them for hairlines, optical alignment, or compact internals.

| Value  | Codex-style use                                   |
| ------ | ------------------------------------------------- |
| `4px`  | tight icon/control gap, compact inset             |
| `6px`  | menu icon-label gap, attachment bottom inset      |
| `8px`  | row padding, control gap, compact surface padding |
| `10px` | sidebar row corner radius                         |
| `12px` | compact panel padding, composer input padding     |
| `16px` | ordinary group gap, conversation item gap         |
| `20px` | desktop page/panel gutter                         |
| `24px` | composer overhang, larger group separation        |
| `32px` | major section separation                          |

- Prefer alignment and whitespace to dividers.
- Related controls normally use `4px–8px` gaps.
- Related groups normally use `12px–16px` gaps.
- Page-level content normally uses a `20px` desktop gutter.
- Do not repair a component's incorrect internals with arbitrary external
  margins. Fix or reuse the shared component.
- Keep a single left and right content edge down a vertical flow so headings,
  metadata rows, containers, and body copy share one alignment axis.
- Align visible glyphs optically. Check the edges of headings and the visual
  center of single-line labels against adjacent icons and button surfaces in
  Chinese and English. Font metrics can leave text visibly off-center even
  when the line box is centered. Apply any measured correction to the shared
  label style, keeping the hit area and focus ring stationary.
- When a row begins with a borderless ghost control, offset its leading edge by
  its horizontal padding so the visible icon or label aligns optically with the
  heading and body text above and below.

### 3.2 Typography

Use `--font-ui` for the platform UI stack and `--font-code` for monospace.
Choose by reading role. The [shared type scale](../packages/collaboration/src/theme/typography.ts)
and [heading utilities](../packages/collaboration/tailwind-preset.js) define
the mapping. These are the defaults at a 14px UI setting.

| Role                    | Utility                          | Size / typical line                                | Weight  |
| ----------------------- | -------------------------------- | -------------------------------------------------- | ------- |
| Timestamp, shortcut     | `text-xs`                        | 12 / 16                                            | 445–500 |
| Helper, compact control | `text-sm`                        | 13 / 18–19                                         | 445–500 |
| Body, row, form         | `text-base`                      | 14 / 21                                            | 445–500 |
| Conversation, code      | `text-chat`, `text-code`         | 14 and 12 respectively, with renderer line spacing | Inherit |
| Emphasized UI           | `text-lg`                        | 16 / 24–25                                         | 445–500 |
| Section                 | `heading-subsection`             | 18 / 24                                            | 500     |
| Page, dialog            | `heading-base`, `heading-dialog` | 20 / 27–28                                         | 500     |
| Rare large heading      | `heading-lg`                     | 24 / 29                                            | 500     |
| Home or onboarding      | `heading-xl`                     | 28 / 34                                            | 500     |

Document previews map H1, H2 and H3 to large, page and section sizes.
Lower levels step through semantic UI sizes. Keep chat and process Markdown
denser. Use no more than three type roles in a compact surface. Keep sentence
case and emphasize with weight and placement.

The UI and code defaults are `14px` and `12px` respectively.
Appearance settings may change UI size from `11px` through `16px` and code size
from `8px` through `24px`, in whole-pixel steps. Changing UI size scales every
UI and heading token by `configuredSize / 14` and rounds each result to the
nearest pixel. Code size is independent and applies directly to code blocks,
diffs, editors, and terminals. The increase/decrease-font-size shortcuts step
both configured values together while respecting their separate limits. The
reset-font-size shortcut restores the default `14px` UI and `12px` code sizes.

Product code must consume the semantic Tailwind sizes, `heading-*` classes,
`text-chat`, `text-code`, or the corresponding CSS variables. Arbitrary font
utilities such as `text-[13px]`, literal `font-size` declarations, and literal
inline `fontSize` values are forbidden and checked by `pnpm lint`. A computed
font size is allowed only when it derives from the shared typography tokens,
such as an animated transition between two heading roles. Third-party content
that cannot inherit Wework variables requires a narrow documented exception.

The primary Electron UI weight is `445`. Ordinary UI and conversation text
inherit it. Task and collaboration sidebar labels use the shared font family,
size, and weight. Emphasis and headings use `500`. Use `600` sparingly and
avoid `700` in product chrome.

Use primary text for entered content, menu labels and composer actions.
Use a readable secondary foreground for descriptions, metadata and shortcuts.
Truncate repeated context only if the full value is available by keyboard and
pointer or touch through details, a tooltip or a copy action. Preserve the
accessible name.

### 3.3 Icon scale

Use the established icon library and this Codex-derived scale.

| Token intent |   Size | Use                                  |
| ------------ | -----: | ------------------------------------ |
| 3XS          | `10px` | exceptional dense indicator          |
| XXS          | `12px` | spinner, micro status                |
| 2XS          | `14px` | compact trailing action              |
| XS           | `16px` | default desktop icon                 |
| SM           | `18px` | emphasized row icon                  |
| Base         | `20px` | larger control or mobile-adjacent UI |
| MD           | `24px` | prominent action or empty state      |
| LG           | `28px` | rare illustrative symbol             |

Use consistent outline strokes and icon boxes. Every icon-only action must
have a localized accessible name. Add a [tooltip](#66-tooltips) to explain
unfamiliar actions. Give distinct concepts distinct symbols. Use circular
avatars and show only the highest-priority status inline on a compact badge.
Keep the other details accessible.

### 3.4 Radius and corner shape

Codex uses a deliberate radius ramp, with superellipse corners when the browser
supports them. Wework may use ordinary rounded corners until superellipse is
supported, but must preserve the component mapping.

| Radius | Component role                                           |
| ------ | -------------------------------------------------------- |
| `2px`  | tiny embedded marks                                      |
| `4px`  | compact internal element                                 |
| `6px`  | small control                                            |
| `8px`  | default control and inner tab surface                    |
| `10px` | sidebar/navigation row and tab container                 |
| `12px` | dropdown, popover, compact floating panel                |
| `16px` | prominent card when a true card boundary is needed       |
| `20px` | multiline composer and dialog                            |
| `24px` | exceptional large shell surface                          |
| Full   | text CTA, single-line composer, status/badge/avatar only |

Do not flatten everything to one global `8px` radius. Do not apply pills to
ordinary sidebar rows, menu items, cards, tabs, or multiline inputs. Pill text
buttons are allowed because they are an explicit Codex pattern.

### 3.5 Elevation and borders

Decorative hairlines use about `5%`, `8%` or `12%` of the foreground for
light, default and heavy separation. Overlay rings are usually `0.5px`. Use
a `1px` border where the recipe calls for it. If a boundary is necessary to
identify a control, meet the [contrast floor](#10-accessibility). Keyboard
focus needs at least `3:1` against adjacent surfaces after compositing.

Use the lightest elevation that distinguishes a layer. The audited values
provide a reference for the shared styles.

- `sm` uses `0 1px 2px -1px rgb(0 0 0 / 8%)`.
- `md` uses `0 2px 4px -1px rgb(0 0 0 / 8%)`.
- `lg` uses `0 4px 8px -2px rgb(0 0 0 / 10%)`.
- `xl` uses `0 8px 16px -4px rgb(0 0 0 / 12%)`.
- A prominent surface uses a `0.5px` stroke plus very soft `0 3px 7.5px / 4%` and
  `0 0 20px / 5%` shadows.

Ordinary page content has no shadow. Use elevation for the main work surface
above the window chrome, composers, menus, popovers, floating sidebars, and
dialogs. Keep prominent shadows close to the surface.

## 4. Color system

The default theme uses grayscale for hierarchy, inverse neutral for action and
blue for focus, links and narrow selection cues. Named themes and appearance
overrides can change the palette. Preserve role, contrast, focus visibility and
non-color cues across themes, portals, auxiliary windows and content controls.
The remote Wegent Agent page owns its theme. Wework chrome around it follows
appearance. Startup retains its upstream colors and behavior.

### 4.1 Neutral palette and surfaces

Use the [shared theme resolver](../packages/collaboration/src/theme/resolveThemeVariables.ts)
and the [desktop appearance layer](src/features/appearance/applyAppearance.ts).
These map the [palette](../packages/collaboration/src/theme/presets.ts) and
[theme catalogue](../packages/collaboration/src/theme/themeCatalogue.ts) to
the active surface. Static CSS initial values can differ from runtime colors.

| Intent                | Use                                                              | Check                                                                           |
| --------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Main content          | `--color-bg-base` with `--color-text-primary`                    | The work leads on both light and dark backgrounds.                              |
| Shell                 | `--color-titlebar`, `--color-sidebar` and the sidebar text roles | Each header continues its own pane. Check translucency over a background image. |
| Secondary information | `--color-text-secondary`                                         | Helpers, timestamps, summaries and placeholders stay legible at small sizes.    |
| Quiet control or row  | `--color-muted` or the matching sidebar hover and active roles   | Hover, current selection and keyboard focus remain distinct.                    |
| Raised layer          | `--color-popover` with an explicit semantic foreground           | A portaled menu inherits the originating theme even outside its DOM subtree.    |
| Focus and links       | `--color-focus`, `--color-link`                                  | Check the painted ring or text against the surface beneath it.                  |

Separate surfaces with space first, then a small tone change, a hairline and
finally elevation where depth explains a layer. A layout variant must not
force a light or dark palette. Use literal fills only for content that owns its
colors, such as a QR quiet zone, image, authored document, syntax theme, brand
mark or native window control.

### 4.2 Accent and status colors

Use the semantic role for a state and keep its glyph consistent across headers,
rows and menus. Pair color with a **visible** label, symbol or shape and expose
the meaning to assistive technology. Use warning for risk or modification,
destructive for errors or deletion and purple only for a defined feature
meaning.

Check the final foreground against the actual background, including opacity,
tinted hover layers and selection. For example, on the default white base,
secondary text is about `6.03:1`, muted text about `3.25:1` and success green
about `3.36:1`. Use the green check with a readable neutral “Saved” label.
A token name alone cannot guarantee contrast. Compare unrounded ratios with
the [accessibility requirements](#10-accessibility), including on dark and
custom themes. Correct a shortfall in the shared role or recipe.

### 4.3 Absolute green/teal restriction

In the default theme, reserve green for confirmed success, additions or a
small status or progress mark with another cue. Only the existing review icon
on [home](#54-new-task-home-baseline) and immutable brand marks have a visual
exception. Keep green and teal out of product chrome, ordinary controls, hover,
focus, selection, default actions and decoration. Strong green should be
effectively absent in an ordinary view and occupy less than 5% even with a
success or addition. A user-selected theme can supply its own palette.

### 4.4 Action colors

The shared [Button](../packages/collaboration/src/markdown/Button.tsx)
uses `bg-text-primary text-background` for the primary action. It flips
between light and dark themes. The theme's `--color-primary` is the
configurable accent. Use the button variant to get the inverse action.

Use a neutral tint for secondary actions, transparent ghost actions with a
neutral hover and a quiet hairline for outline. Reserve low-emphasis red for
destructive actions and solid danger for a final destructive confirmation.
Let the shared variant own hover and disabled opacity.

## 5. Layout and desktop shell

### 5.1 Main composition

Keep reading and conversation content within `48rem` (normally `768px`).
Align the home composer to that column. Wide Markdown can extend to `56rem`.
Use the full pane only where the task needs it, such as a browser, canvas,
terminal, table or diff. Use a `20px` desktop gutter by default.

Treat these widths as limits. A short response field should fit its answer.
Align the visible edges of headings, evidence, input and feedback. Keep more
space between decisions than between a label and its value. Preserve these
relationships as content wraps or a pane opens.

### 5.2 Toolbars, panes, and tabs

The desktop reference uses a `48px` split header, `40px` pane toolbar,
`36px` small menu bar and `32px` single-line workbench sidebar rows.
Tabs and composer actions are `28px` tall. Compact icons use the shared
control size, typically `28px`.

Use one height within an action group. A visible icon can remain `16px` inside
a larger hit area. Mobile targets remain at least `44px × 44px` even though the
desktop UI is denser.

App-shell tabs are `28px` high with a `10px` outer radius, an `8px` inner radius
for hover and selection, `8px` horizontal padding, an `8px` icon-label gap and
`14px` text. Use secondary text for inactive tabs and primary text for the
active tab. Reserve space for the close button to the right of the title on
closable workspace tabs. Reveal it on hover or visible keyboard focus, even
on the active tab. Keep it visible on touch devices.

For mutually exclusive settings and filters within one view, see
[sliding segmented controls](#68-sliding-segmented-controls).

### 5.3 Sidebar

Align the rail and main pane at the top. Continue their vertical divider through
the header. Show tabs in the main pane only while extra pages are open. Keep resize
handles and transient controls above the frame. Start at `300px`, preserve
the user's width within `240px–520px` and float or collapse before squeezing
the work area.

Use the `4px` grid for spacing in the main desktop sidebar. Measure in CSS
pixels from the rail edge. Row height includes the entire hit area and is
independent of the text line height.

| Element                                                             | Layout                                                                                                                |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Single-line destinations, pinned items, projects, devices and tasks | `32px` row, no sibling gap. Include cloud status, local sessions and delegated tasks.                                 |
| Section heading                                                     | `4px` above an initial `24px` heading, `24px` between groups. Center actions on the heading and leave `8px` below it. |
| Device group                                                        | `8px` between groups, no extra space after the device row.                                                            |
| Leading edge                                                        | `4px` outer gutter plus `8px` row padding. Align plain pinned titles and headings at `12px`.                          |
| Icon and label                                                      | `16px` icon box plus `8px` gap. Align icon labels and project task titles at `36px`.                                  |

Use `sidebar-row` and `sidebar-section-heading` from the shared stylesheet.
Keep margins off sortable items and list wrappers. Check that adjacent row
centers stay `32px` apart across fixed and scrolling navigation, and that
delegation branches meet their row centers. Fit the task action group to
its contents. Center each `16px` icon in a `24px` target so adjacent glyph
boxes stay `8px` apart even when queue actions appear. Preserve the two-line
priority layout and native window safe areas.

#### Header and trailing action alignment

Align the sidebar controls with the right-hand title and action row. Fit
the workspace tabs into that row when additional pages are open. Keep the
window controls and the sidebar toggle accessible at every width. Place +
(Open new tab) beside the title or tabs for other views, tools and extensions.
Use secondary text for resting toolbar icons. Preserve hover, selection and
focus feedback.

In the upper left of the 48px window bar, show one keyboard-accessible
pending preview. Use only a small source icon and a gray summary in a
transparent, thin-bordered 28px control. Omit arrows and extra labels. Show the source
on hover. Keep the icon and short summaries still. When the text overflows,
pause briefly at the start, scroll horizontally to the end, pause again and
return to the start. Pause automatic scrolling on hover, focus or manual
scrolling. With reduced motion enabled, allow only manual scrolling.
Support trackpad swipes, Shift + mouse wheel, dragging
and the left and right arrow keys when focused. Scrolling preserves the
same item and its unread status. Clicking opens that item in Pending.
With multiple tabs, keep the tab strip aligned to the expanded sidebar edge
even when the sidebar is collapsed. Size tabs to their content and preserve
their width across selection changes. When the sidebar is collapsed, give
the pending preview priority to the right of Workbenches. Show Search
conversations and New task there only when the queue is empty. Keep an open
search and its query intact when a new item arrives. Leave the preview area
clear for dragging in Pending. With a single tab and a collapsed sidebar,
keep Workbenches visible and hide the preview and shortcuts.

All four views share one row below the window bar. Place Workbenches beside
WeWork on the left and the magnifying glass followed by More tools (…) on
the right. Search conversations in Task, Assistants and Pending. Search
issues in Collaboration. Keep both controls in place as the menu options
change with the view.

Keep the Workbenches label visible as the sidebar narrows. When the main
window sidebar is collapsed or hidden, move the button beside the sidebar
toggle at the upper left. Workbenches and the Smart apps tab remain visible
without an experimental badge regardless of the Experimental features setting.
List only custom workbenches added on this computer.
Show a hint when the list is empty. Scroll only the list and keep Manage
workbenches below a divider at the bottom of the menu.

Below the title, place Task, Assistants, Collaboration and Pending in a single
tab strip with equal columns and a thin bottom divider. Use a 40px row on desktop
and 44px on mobile. Center the 16px icon, 14px label and count with 4px gaps.
Mark the active column with a semibold label, an inverted badge and a centered
32px by 2px underline. Tint only unselected tabs on hover, inset by 4px.
As space tightens, omit the icons first. When full labels no longer fit,
use icons with accessible names and keep counts visible.
Slide the underline immediately over 300ms. Let the browser present
the first frame before changing views and fade in the destination over 150ms.
Switch immediately when reduced motion is enabled.
Restore each view’s last selected page when switching sidebar views. Keep
the number of top tabs stable. Each of the four sidebar tab context menus
contains only Mark all read. Disable it when the tab has no unread items.
Keep tab management in the top bar and opening options on individual rows.

Place 12px tabular counts in neutral badges after the sidebar tab labels. Cap the visible count at 99+ and keep columns stable as counts
change. Retain neutral badge backgrounds in lists.
Show sidebar badges only for positive counts. Hide the entire badge
when the count is zero or unknown.

In wider windows, leave 8px between the tabs and the 32px action row.
Keep the first two row centers 32px apart. Put the
Task views split button to the right of New task. Show New issue in
Collaboration. Align both actions with the directory rows. Center the icon
20px from the left edge of the sidebar, leave an 8px gap and start the label
at 36px with weight 600.
In Assistants, put Delegate work in More tools. Place Scheduled as a small
text button on the right of the Personal assistants heading, just before +.
Use one page for independent tasks and events from visible personal
assistants. Keep the existing sidebar row and a single level of navigation.
Preserve task bindings and chat drafts when switching views.

In personal assistant chats, keep Schedule in the right pane header for
managing the selected assistant’s events. The Schedule button by the composer
starts a new event with the draft text. Leave attachments in the chat.
Wait for confirmation before saving or running. Hide both actions in team
chats. In the main window, replace the WeWork title with Back while Pending
has a return destination. Use the same compact card for the title bar and
sidebar. Rank pending items across sources. Keep inactive rows to one
line with an action icon, aligned title and right-aligned issue number. Keep the row height stable on selection.
Dismiss all archives the loaded reminders locally and never answers them. The title bar,
initial selection and Next use the same priority order. Click a pending row to preview it. In the detail tab, clicking a row changes the full view.
Keep each message in its original order and the primary action on the card. Full context opens in a
temporary tab with no collapse control. Return to the origin after the final item
clears. Keep an initially empty list and history open for browsing.

Fit the shared Pending and Handled segments to their contents on the left.
Use plain tabular digits for list totals and keep them accessible in compact layouts.
Show Dismiss all on the right only for a nonempty Pending list. Keep it out of More tools.
Use an outlined button with an icon and text for both Dismiss all and the notification
center’s Mark all read. Separate the button from Refresh with a 1×16px vertical line
and 6px on each side. Use the primary text color for both actions. At smaller widths,
keep the text first, then use an icon with a tooltip and an accessible name.
Remove the button and divider in Handled without shifting the filter or Refresh.
In narrow windows, choose Back to list from the item details to reach the filters and actions.

Keep the header, navigation, tools and account controls fixed. In Collaboration,
My work, Projects, Agents and groups share one scroll area. In narrow windows,
manually opening the task sidebar floats it over the content. Keep pinned
tools in More tools too. Let the sidebar list reach the status bar without a
separate footer. Align panel headers with their pane boundaries.

- Center a `16px` icon in each `28px` square target. Leave `4px` between
  adjacent targets for a `16px` gap between SVG boxes and a `32px` center
  distance. Apply this to both ends of the conversation header as well as
  sidebar header, section and project actions.
- Center the last icon `20px` from the right edge, leaving a `12px` visible
  inset for a standard icon. The `4px` rail gutter, `2px` optical inset and
  half of the `28px` button establish that axis. Keep it through hover,
  focus, selection and resizing.
- Use the shared sidebar hover and selected states for Task views. Show the
  three-line filter icon for priority filtering. The left button runs the
  current action and the right arrow opens the menu. Give each half its
  own focus and click target.
- Keep mobile targets at least `44px × 44px`.

Reserve icon and trailing columns so labels stay aligned across mixed rows.
Keep required decisions discoverable when actions replace secondary metadata.
The [shell and sidebar contract](../docs/specs/wework/workbench.md#shell-and-sidebar)
defines navigation order, safe areas, task indicators, sorting, overflow and
the exact frame treatment.

### 5.4 New-task home baseline

Keep one centered heading and mark above one row of four quick starts.
Anchor the composer near the bottom on the same column with its project
selector tucked behind it. Preserve the [home baseline](../docs/specs/wework/workbench.md#new-task-home)
for wording, icon order, proportions, narrow widths and drill-down.

### 5.5 Active conversation baseline

- Use the shared title row for the active desktop conversation. Keep pane
  actions adjacent to the title or tabs. Keep notifications and feedback in the status bar.
  Split panes retain their own controls for pane-specific operations.
- Use medium `text-base` (14px by default) for the desktop conversation
  title. Keep the folder in the same secondary color as the resting panel
  controls. Use primary text for the title.
- Follow the [header alignment rules](#header-and-trailing-action-alignment).
  Inset outer icon boxes `12px` from the pane edges. Keep a `32px` center
  distance between the expand and folder icons, matching panel toggles.
  Keep the last icon fixed when another panel action appears.
- Measure the title group from its available leading edge after accounting
  for native controls and the sidebar toggle. With a folder, inset its
  icon by 12px and the title by 36px. Without a folder, start the title
  where the folder would be.
- Share `workbench-icon-label` with the sidebar. Include button padding in
  the `8px` gap between the folder SVG and title. Keep the project and
  rename targets separate even when the title truncates.
- The thread reads in a centered `48rem` column. Code blocks and user bubbles
  are neutral gray. Inline code uses a slightly darker neutral chip. Links or
  code syntax may use restrained semantic accent colors.
- User messages are right-aligned compact neutral bubbles. Assistant content is
  left-aligned, borderless prose. Turn metadata and feedback actions
  are quiet and subordinate.
- [Personal assistant conversations](../docs/specs/wework/conversation.md#personal-assistant)
  use paired bubbles and a compact activity indicator. Keep that treatment local.
- Conversation prose and tool rows inherit weight `445`. Use `500` for headings,
  strong text and table headings. Pair readable secondary tool summaries with
  expandable details and avoid a full-width divider. Optional MCP App discovery
  failures create no app UI. Confirmed initialization failures use a borderless
  row with retry and close. Only loaded apps need a container and display controls.
- The compact turn-navigation rail reflects every conversation turn intersecting
  the viewport. A turn includes its user messages and assistant responses, so
  assistant-only viewport content still activates the corresponding marker and
  multiple markers may be active when content from multiple turns is visible.
- The bottom Composer shares the thread column and stays visible. It uses the
  same input hierarchy as home but without the home project-selector layer.
- Runtime stream lifecycle events update only the affected task's in-memory
  status. They must not refresh the whole sidebar work list. A generated task
  title is authoritative over older list requests already in flight until the
  local executor confirms the same title.
- When opening, closing, or resizing a side panel reflows conversation content,
  preserve the reader's visible message or content anchor. Continue following
  the bottom only when the reader was already at the bottom before the reflow.
- The right work panel floats near the top-right on a themed elevated surface
  with a `12px` radius, subtle ring and shadow. Separate “输出” and “来源” by a
  hairline and give each section its own trailing add control.

## 6. Component recipes

Start with the [desktop library](src/components/library/index.ts) and
[shared controls](../packages/collaboration/src/controls/index.ts).
Choose semantics before appearance. The shared control owns keyboard behavior,
focus, positioning and dismissal. The caller supplies data, capabilities and
real handlers. Keep one owner for each interaction.

| Intent                      | Use                                                                  | Boundary                                                      |
| --------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------- |
| Run a command               | `Button`, `IconButton`, `ActionMenu`                                 | A command changes something. Keep the consequence visible.    |
| Choose a value              | `SelectField`, `RadioGroup` or `SearchableSelect`                    | Use search for growing sets. Focus the search field on open.  |
| Change the current view     | [SegmentedControl](#68-sliding-segmented-controls)                   | Small, mutually exclusive filters or modes within one view    |
| Navigate between pages      | `TabsRoot`, `TabsList`, `TabsTab` and `TabsPanel`                    | The selected tab identifies the current page.                 |
| Apply a setting             | `Switch` for immediate changes, `Checkbox` for a submitted selection | Pair with the setting name and current state.                 |
| Inspect or edit locally     | Popover or `InlinePanel`                                             | Stay next to the trigger or inside the parent dialog.         |
| Resolve a blocking decision | `DialogSurface`                                                      | Isolate background interaction until resolution or dismissal. |

Use the [density recipes](../packages/collaboration/src/controls/recipes.ts)
where the component exposes them. `default` gives form fields room
(`36px` desktop minimum), `compact` groups adjacent controls (`32px`) and
`dense` suits toolbars (`28px`). Preserve `44px` mobile targets. Use
`appearance="composer"` for composer selectors. The [Issue property controls](../packages/collaboration/src/issue-detail/issueDetailProperties.tsx)
choose `chip` in a workspace panel, `property` for an inline value and
`outline` in a form. Let the surrounding layout choose the shared appearance.

### 6.1 Buttons

Give at most one action per group the `primary` variant. Use visible text for
consequential, unfamiliar or infrequent actions. Use `ghost` for quiet actions,
`outline` for a bounded alternative and `destructive-ghost` or
`DeleteIconButton` for inline deletion. Reserve `destructive` for confirmation.

Equal actions share a variant and size. Choose `size` on
[Button](../packages/collaboration/src/markdown/Button.tsx).
[IconButton](../packages/collaboration/src/controls/IconButton.tsx) has two
densities, `default` (`32px` desktop) and `compact` (`28px` desktop). Preserve
the footprint and accessible name while pending, expose busy state and
prevent duplicate activation. Show progress without shifting neighbors.

The audited Codex reference has pill text actions, `8px–10px` rectangular
controls, `8px` icon corners and a `4px` icon gap. Shared
button variants currently use rounded rectangles, `text-sm` and `gap-2`. Keep these choices
consistent across callers. Any move toward the reference belongs in the
shared recipe and [stories](src/stories/Button.stories.tsx).

Peer triggers share height, radius and hover. In a two-tier metadata area,
put interactive triggers first and quieter read-only facts below, separated by
middots. Reserve chevrons for interactive elements.

### 6.2 Composer

The composer is the strongest elevated control. Match the thread's reading
column. Use a themed input surface at about 90% opacity, subtle blur only
when useful, and the [prominent elevation](#35-elevation-and-borders).
Keep the resting edge quiet. Preserve an outline in forced colors.

- Start at two lines on desktop or one in compact mode. Grow with content.
  Use a `20px` multiline radius, `12px` input inset and `8px` attachment inset.
  Derive the inner radius from the outer curve. A single line may use a pill.
- Group `28px` footer controls with `4px–8px` gaps. Preserve the model recovery
  entry and submit action as labels fold away. See [context and selectors](../docs/specs/wework/composer.md#context-and-selectors).
- Use a neutral overlay for drag. Dim only the affected unavailable action
  during preparation. Keep the editor usable for the next draft under the
  [message submission contract](AGENTS.md#message-submission-contract).
- In a conversation the composer stays at the foot of the scrolling flow.
  A short thread starts at the top. Respect the reader's [scroll position](../docs/specs/wework/conversation.md#reading-position-and-scrolling)
  when messages arrive, virtual rows settle or the width changes.

#### Desktop task image preview

Keep the image unrounded, with controls clear of the editing area. Carry the
originating editor, attachment and permissions across viewers. Follow
[image preview and markup](../docs/specs/wework/composer.md#image-preview-and-markup)
for draft replacement, comments, export and dispatch.

### 6.3 Navigation and list rows

- A compact workbench navigation row follows the [sidebar grid](#53-sidebar).
- A standard selectable data row is at least `40px`, uses `12px` horizontal
  padding and an `8px` radius, and may use `12px` vertical padding when it has
  multiple lines.
- Use `14px` primary text and `12px–14px` secondary metadata.
- Selected and hover states use neutral surface changes. Blue may provide a
  narrow selected cue when needed.
- A whole row is clickable only when it has one clear primary destination.
- Prefer native elements. A custom row button must expose its role, accessible
  name, keyboard focus and disabled state. Support Enter and Space when enabled.
- Reveal secondary actions in a consistent order on hover and keyboard focus.
  For touch, provide a visible entry such as an overflow button. Essential
  actions and blocking status must always be discoverable.
- Place row actions beside the primary interactive element. Avoid nested
  buttons or links. Activating a secondary action must never navigate the row.

#### Panel action rows

Use [`PanelActionRow`](../packages/collaboration/src/controls/PanelActionRow.tsx)
for a single action in a padded panel. For an existing selector or composite
row, reuse [`panelActionRowLayout`](../packages/collaboration/src/controls/recipes.ts)
on its own trigger. Keep menu, sidebar and settings row spacing independent.

- Align the first icon and trailing value with the ends of the section divider.
  Extend the hit area and highlight `8px` past each end. With `12px` of panel
  padding, this leaves `4px` between the highlight and the inside of the border.
- Reserve that space in every state. Hover, keyboard focus and expansion keep
  content fixed. Keep the focus ring visible inside the row and prevent the
  hit area from overlapping adjacent actions or creating horizontal scrolling.
- Check the [Storybook examples](src/stories/PanelActionRow.stories.tsx) with
  a long label and a disabled action. The label truncates before the count moves.

### 6.4 Dropdowns and popovers

Use a menu for commands and a popover for a compact interaction. The audited
surface has a `12px` radius, `4px` padding, a `0.5px` ring and restrained
`lg` or `xl` elevation. Use the themed popup recipe. Keep a `4px` trigger gap,
`6px–8px` collision padding and a maximum size of the viewport minus `16px`.

Anchor the menu edge facing its trigger: the bottom edge when opening above,
the top edge when opening below. A `max-height` is only a size limit, never the
rendered height used to calculate an offset. Content filtering and resizing
must keep the trigger gap stable. Portal regressions must check that geometry,
in addition to checking that the menu escapes clipping ancestors.

Keep the leading icon column and trailing checkmark aligned. The audited
menu uses `14px` labels, `16px` icons, `8px` corners, `8px–10px` horizontal
padding, `4px` vertical padding and a `6px` icon gap. Use the shared option
recipe for actual metrics. Keep disabled items visibly unavailable and inert.

Indicate selected menu options with a checkmark (`✓`) only. Reserve the neutral
background tint for hover and keyboard focus rather than combining a static tint
with the checkmark. Multi-select menus keep explicit selection indicators and
remain open while toggling options. Date and structured-value popovers must use
styled Wework controls with semantic focus blue rather than exposing unstyled
browser-native date inputs.

### 6.5 Dialogs

Use [DialogSurface](../packages/collaboration/src/controls/DialogSurface.tsx)
with a stable header and footer around a scrollable body. Center a themed
surface (`bg-background` or `bg-popover`) above a restrained scrim. The
reference uses `20px` corners, a `0.5px` ring, light `lg` shadow, subtle blur
and `#00000022` scrim in light mode. Place a `16px` close icon `16px` from the
top and right, inside an adequate target. Default to `520px`, capped at
`92vw`. Use named widths of 380, 400, 445, 600, 680 or 800px only when
content warrants them.

Move focus into the dialog when it opens, including when a field autofocuses.
Keep Tab and Shift+Tab inside the active modal. On close, restore focus to
the trigger or, if it disappeared, the next logical item or section heading.
For a nested step, replace the body with an inline panel. Do not stack modals.

Escape dismisses the innermost eligible layer once. Respect open child
popups, native controls and ongoing text composition. Guard unsaved changes
on every dismissal path, including outside clicks.

A floating drawer closes when the user clicks its exposed backdrop. Route that
request through the drawer’s existing unsaved-change and pending-operation
guards. Embedded panes have no backdrop of their own.

### 6.6 Tooltips

Use [Tooltip](../packages/collaboration/src/controls/Tooltip.tsx) in the shared
portal, including inside clipped lists. Avoid native HTML `title`. A tooltip
supplements the name and cannot contain required actions, validation or
persistent feedback.

- Open on keyboard focus and hover. Support Escape. The accessibility target
  is to let the pointer move onto the tooltip. The shared trigger currently
  closes on pointer exit. Address that gap in the shared component and avoid
  adding separate listeners in callers.
- The reference delay is `700ms` with a `300ms` warm handoff. Use the shared
  timing and typography. The reference has `8px` corners, `8px × 4px` padding,
  a normal border, a `20rem` maximum width and `8px` viewport clearance.
- Give icon-only menu triggers their tooltip in the menu abstraction. Opt out
  for hidden context-menu triggers to avoid adding a layout box.
- In the [desktop hover card](src/components/ui/hover-card.tsx), pointer interaction
  (`interactive`) and focus-driven visibility (`openOnFocus`) are independent.
  A pointer-only preview closes on exit even if its row retains focus.

### 6.7 Cards and empty states

Use a card only when a boundary communicates grouping, preview, selection, or a
single contained action. Prefer rows, whitespace, and a quiet surface. Do not
nest visible cards more than two levels. Keep freeform prose and description
bodies borderless so they do not visually compete with summary or action
containers.

Use an empty state only after a successful read. Offer one relevant action
when the user can start work. For no matches, preserve the query and make it
easy to clear filters. A quiet symbol is optional. Keep the first actual item
in the normal working layout. [Board cards](../docs/specs/wework/collaboration.md#board-cards-and-progress)
have distinct detail and progress actions. [Home](#54-new-task-home-baseline)
has its own fixed quick starts.

### 6.8 Sliding segmented controls

Use the shared [`SegmentedControl`](../packages/collaboration/src/controls/SegmentedControl.tsx)
for small sets of mutually exclusive settings and filters within a view.
All segmented controls use the same sliding indicator, including compact
settings and the Agent capability source. Use tabs for page navigation.
See the [Storybook example](src/stories/SegmentedControl.stories.tsx).

- **Track.** Keep segments in one row with equal widths and no gap. If the
  track needs horizontal scrolling, scroll its parent so the indicator stays
  aligned with the selected segment. Use a borderless neutral track,
  a `12px` outer radius and a `3px` inset. Each segment is at least `32px` high
  on desktop. Preserve a minimum `44px × 44px` touch target on mobile.
- **Selection.** Place one rounded surface behind the selected label. Use a
  `9px` radius, a subtle `1px` ring and `shadow-sm`. Use the background token
  on a lightly tinted track in light mode and a translucent light surface on
  a darker track in dark mode. Give the active label primary text contrast.
  Hover may tint an inactive segment without moving the selection.
- **Motion.** Reflect selection changes immediately. Slide only the selection surface
  using `translateX` in steps of its own width over `300ms` with
  `cubic-bezier(0.32, 0, 0.2, 1)`. Keep labels, icons, counts and the surrounding
  layout stationary. Resizing must keep the surface aligned with the selected
  segment. With reduced motion, switch immediately.
- **Keyboard and accessibility.** Give the group an accessible name. Keep the
  shared radio group semantics, one Tab stop, visible keyboard focus and
  arrow-key selection that skips disabled options. Hide the decorative
  indicator and redundant icons from assistive technology.

## 7. Interaction and state

Design for combinations. A selected row can have keyboard focus while its
data refreshes. Keep selection visible, the focus indicator unobscured and
progress next to the affected item. Never let one state erase another.

| State                     | Visible response                                                       | Interaction                                                                     |
| ------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Resting                   | The current value and available action read without hover.             | Use native semantics and a stable accessible name.                              |
| Hover or press            | Tint the target, then acknowledge the press immediately.               | Keep content and hit area fixed.                                                |
| Keyboard focus            | Outline the exact target, including on selected and invalid items.     | Reveal secondary actions without moving focus.                                  |
| Selected or current       | Show a persistent marker, check or surface appropriate to the control. | Expose the matching selected, checked or current state.                         |
| Pending                   | Retain the submitted value and show local progress.                    | Prevent duplicate submission of that operation. Keep unrelated work usable.     |
| Unavailable               | Explain the blocker and how to recover where possible.                 | Disable the affected operation for every input method. Keep recovery reachable. |
| Success, warning or error | State the outcome beside the affected object.                          | Preserve valid input after failure. Offer a real retry or repair path.          |

Focus borders, outlines and rings use the shared `keyboard:` variant.
Gate ring width, inset, and offset together with its color. Pointer focus keeps
the original border and ordinary shadow. Preserve error feedback and other
focus behavior, such as revealing actions. Handwritten CSS uses the equivalent
`:where(html:not([data-input-modality='pointer']))` scope at the paint definition.

For native inputs, textareas, and selects, suppress the native `auto` outline
for pointer focus at base-layer specificity. Making its color transparent alone
can mask the field's ordinary border. Keep keyboard focus visible and allow
component-level validation outlines to override the native-outline reset.

Use optimistic updates only for clearly reversible operations. A toast can
acknowledge a completed non-blocking action. Keep persistent status, errors
and required decisions in context. Background notices belong below modals.
Their progress and recovery controls must remain available after dismissal.

### Page loading and failure boundaries

Load only active content. Independent sources own their data, pending state,
errors and retries. Defer unopened dialogs and editors. Follow the shared
[page loading contract](../frontend/AGENTS.md#page-data-loading-and-error-isolation).

| Condition                 | Preserve                                          | Show or change                                                      |
| ------------------------- | ------------------------------------------------- | ------------------------------------------------------------------- |
| First read, no result yet | Shell, navigation and known selection             | Local progress in the region that is waiting                        |
| Successful empty result   | Controls and current scope                        | An appropriate empty or no-matches state                            |
| Refresh in the same scope | Valid content, draft, focus, scroll and selection | Local progress, then the current result                             |
| Read failed               | Valid same-scope data and unaffected sources      | Error and retry for the failed source, even with no previous data   |
| Scope changed             | Unrelated work                                    | Hide old data and scoped overlays immediately. Reject late results. |

Never carry drafts across resource identities. Follow the owning feature's
retention rules. For example, project settings retain drafts across sections
of the same project and reset them on a project change.

Showing previously confirmed data does not make a write safe. Recheck the
required facts before enabling dependent actions and again at confirmation.
For examples see [app discovery](../docs/specs/wework/workbench.md#smart-app-discovery)
and [device access](../docs/specs/wework/collaboration.md#activity-and-device-access).

### 7.1 Forms

Compose [Field, FieldLabel, FieldDescription and FieldError](../packages/collaboration/src/controls/Field.tsx).
Every field needs an accessible name. Keep labels visible in settings.
Placeholders give examples and use full-opacity secondary text in settings.
Connect help and errors to the field they describe.

- Native `select` popups must explicitly theme their `option`, `optgroup`, and
  disabled text from Wework semantic tokens. Do not rely on the host platform
  to inherit the WebView's light or dark colors for the expanded popup.
- Validate format after blur or a reasonable pause. Validate completeness on
  submit.
- Preserve valid values and focus the first invalid field or an error summary.
- In settings, focus the error summary on invalid submission. Keep save
  status, discard and save together. See [project settings](../docs/specs/wework/collaboration.md#project-settings)
  for draft scope and retained sections.
- Enter submits a single-purpose form when expected. Keep multiline send
  and newline shortcuts explicit and tested. IME confirmation must never send.

### 7.2 Navigation and context

- Back returns to the previous meaningful context. Close dismisses a layer.
- Opening or closing sidebars, previews, terminals, and settings preserves the
  active task and unsent composer input.
- Resizable panes keep useful minimum sizes and preserve user-owned allocation
  where the feature supports it.
- External URLs, applications, and windows must be clear before activation.
- Keep one focus and dismissal owner per layer. When returning, restore the
  triggering context, including scroll and any valid selection.
- Route by user intent. On the [board](../docs/specs/wework/collaboration.md#board-cards-and-progress),
  the card opens its Issue, View progress opens the task preview, the task
  title opens the adjacent conversation and execution status opens details.
  Keep these paths distinct even where they share content.

### 7.3 Runtime and conversation state

Scope drafts, uploads and pending commands to the owning conversation.
Route events by device, task and turn. A late result cannot settle another
turn. Background conversations keep their own updates. Derive labels from
typed state. Never infer state from translated text.

Distinguish local admission, persistence, delivery, execution and completion.
In [task conversations](AGENTS.md#message-submission-contract), acknowledge
valid input locally before asynchronous preparation. Clear only the accepted
draft revision and retain newer edits. For [Issue comments and replies](../docs/specs/wework/collaboration.md#replies-and-attachments),
observe the owning composer’s attachment and persistence requirements.
Keep pending and failed work visible. Transport success alone cannot establish
execution success. Follow [turn identity](../docs/specs/wework/conversation.md#task-and-turn-identity)
and [Issue dispatch](../docs/specs/wework/collaboration.md#activity-scrolling-and-dispatch).

## 8. Motion

Use motion to explain a change of place, selection or activity. Animate the
smallest element that communicates it. Keep adjacent content stable. Avoid
decorative loops, staggered entrances and full-window slides.

- A small state change normally takes `150ms` with `cubic-bezier(0.4, 0, 0.2, 1)`.
  Short fades take `100–200ms`.
- The audited panel reference settles without bounce in about `200–220ms`.
  Reuse the owning transition, including the [right panel](src/styles/globals.css)
  and [Issue track](../docs/specs/wework/collaboration.md#issue-and-conversation-drawers).
  Do not add a second clock to synchronize a child.
- Dialog height can settle over `200ms ease-out`. A deliberate composer footer
  entry can use a low-bounce `350ms` spring for continuity. Use the shared
  [segmented control](#68-sliding-segmented-controls) for sliding selection.

Support interruption and reversal from the current position. Respect
`prefers-reduced-motion`. Make panel and selection changes immediate, remove
nonessential transforms and leave a readable static status. Focus recovery
and cleanup must work when no animation event fires.

## 9. Responsive behavior

Use Wework’s product breakpoints.

| Mode    | Width          | Behavior                                                 |
| ------- | -------------- | -------------------------------------------------------- |
| Mobile  | `<=767px`      | touch-first, one primary surface at a time               |
| Tablet  | `768px–1023px` | collapse or overlay secondary panes as needed            |
| Desktop | `>=1024px`     | compact pointer/keyboard workbench with persistent panes |

The viewport sets layout defaults. Support every available input method.
The **space inside the pane** determines what fits, including when a sidebar
opens in a wide desktop window.

1. Reserve room for object identity, the primary action and any blocking state.
   Let flexible columns wrap. Truncate only recoverable secondary context.
2. Collapse redundant labels and move occasional actions to a named overflow
   before controls collide. Keep touch access and the keyboard path.
3. Reflow groups or move a secondary pane into an overlay or sequential view.
   Preserve selection, drafts, focus and the reader's position on return.
4. Keep two-dimensional overflow inside the content that needs it. Constrain
   long paths, code and translated labels so the whole page never scrolls
   sideways to reach an action.

Mobile controls must offer at least `44px × 44px`. Even dense desktop actions
need at least `24px × 24px`. Expand the hit area without overlapping neighbors.
Thin overlay scrollbars supplement scrolling. Keep the content operable by
keyboard and single pointer without grabbing a narrow thumb. Keep development
overlays compact by default and reveal diagnostics only on request, clear of
primary controls.

## 10. Accessibility

Meet [WCAG 2.2 AA](https://www.w3.org/TR/WCAG22/) and platform conventions.

- Normal text including placeholders needs `4.5:1` contrast. Large text
  qualifies for `3:1` from 18pt regular or 14pt bold. Meaningful icons,
  necessary boundaries and state indicators need `3:1` against adjacent colors.
- Keep keyboard focus visible and clear of sticky surfaces. Use semantic
  focus paint. In forced colors preserve an outline and a selection cue even
  when shadows and fills disappear.
- Make every essential action available by keyboard. Prefer native controls.
  Use Enter and Space for custom buttons, expected
  arrow keys for composite widgets and a logical Tab order. Provide both a
  keyboard path and a single-pointer alternative to nonessential dragging.
- Give controls localized names. Hide decorative glyphs from assistive
  technology. Announce important results and errors once, without reading
  every streaming update or stealing focus.
- Allow paste and password managers in authentication and permission flows.

## 11. Copy and localization

Use `@/hooks/useTranslation` in Wework and add both Chinese and English
strings to the appropriate namespace. English UI uses Agent for `Team` and
Bot for `Bot`. Chinese UI uses “智能体” and “机器人”.

| Situation    | Write for the decision                                                                                        | Example in Chinese and English                             |
| ------------ | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Action       | Name the result. Add `…` only when another step follows before it takes effect.                               | 打开文件夹… / Open folder…                                 |
| Failure      | Identify what failed, what remains safe and what the person can do. Only promise preservation when confirmed. | 未能保存更改。请重试。 / Couldn’t save changes. Try again. |
| Confirmation | Name the object and consequence. Use a specific verb on the button.                                           | 删除文件 / Delete file                                     |

Use one term for each concept, including unset values across peer selectors.
Test actual translations and long user content. Keep labels, punctuation and
word order localizable as a unit.

## 12. Desktop platform behavior

Keep native window controls and traffic-light safe areas clear. Geometrically
exclude interactive controls from drag regions. Match visible shortcut labels
to actual platform modifiers. Use the current environment for paths,
permissions, terminals and external applications. Keep resizing and motion
stable under zoom. See [window controls](../docs/specs/wework/workbench.md#title-bar-and-window-controls),
[terminal behavior](../docs/specs/wework/workbench.md#terminal-and-editors)
and [Process Explorer](../docs/specs/wework/workbench.md#process-explorer).

## 13. Implementation and review contract

Search the [catalog](../docs/en/wework/component-library.md), `src/components/ui/`,
`src/components/common/` and the feature directory before adding a component.
Extend the shared control for reusable differences. Define common layout
once in the container. Introduce literal values only for token definitions,
verified one-off measurements or data visualization, respecting the typography
rules. Give every new interactive element a descriptive `data-testid`. Preserve
existing selectors or update their automated coverage in the same change.

Shared Web and desktop collaboration behavior belongs in
[`packages/collaboration`](../packages/collaboration/). Hosts supply services,
transport and presentation integration. Keep permissions, validation, routing
and persistence shared. Never enable an action without a real handler.

### 13.1 Composition and information density

Inspect the whole window at its intended size before zooming into details.
Start unfocused. Identify the work item, its source, the evidence and the next
action. Check grouping and proportions before type, spacing, controls, radii,
elevation and color. If the hierarchy depends on focus paint or empty space
separates an answer from its question, adjust the composition first.

| Vary                                                                           | Look for                                                                                                                          |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Zero, one and many items, short and long content                               | Empty, error and pending are distinct. A single item is easy to act on. Scanning remains aligned as counts and scrollbars change. |
| Wide and constrained panes, short windows, system scaling and `200%` text zoom | Reading width stays intentional. The primary action, focus and recovery path remain reachable.                                    |
| Light, dark and relevant custom themes, Chinese and English                    | Text and status remain distinguishable on the actual surface, including in portals. No clipped labels or shifted controls.        |
| Pointer, touch, keyboard and reduced motion                                    | Test hover, press, focus, selection and dismissal. Verify focus return and a path without dragging.                               |
| Draft growth, submit, slow result, failure, retry and completion               | The current object, pending operation and next action remain clear. No lost input, false success or unexpected scroll.            |

### 13.2 Review evidence and conclusions

Use the applicable rows above for each material change. [ViewportReview](src/stories/ViewportReview.stories.tsx)
can compare supported stories at `360`, `768` and `1280px` while keeping the same
state. Also inspect either side of an affected breakpoint and the narrowest
supported pane. Storybook fixtures cover components. They cannot establish
native behavior.

Follow the repository's [verification policy](../AGENTS.md#testing-and-verification)
and [isolated Electron procedure](AGENTS.md#real-desktop-verification).
These criteria do not authorize desktop runs or E2E. When verifying visually,
inspect the normal full window and critical transient states in the isolated
app. Capture those views and observe changes over time for motion or scrolling.

Report **visual hierarchy**, **interaction usability** and **functional
correctness** separately. Record the sizes, states and input modes actually
inspected, observed problems and unverified scope. Give independent reviewers
the user's requirements and full-window before/after evidence, including the
one-item state where relevant. The implementer must also inspect the work.
Passing tests and identical image hashes cannot establish visual quality.
Reserve visual approval for a review that assessed the actual composition.

## 14. Notification inbox and unread contract

The full desktop workspace has one 24px bottom status bar. Continue the
sidebar color below the rounded workspace without a divider. On the left,
label Sign in to Wegent and Plugins. After sign-in, replace the sign-in
action with the current account name. Place the device count and settings
gear next to Plugins. The gear opens Settings directly. Open the account
menu from the username, the arrow next to Sign in, or the local user icon.
The account menu provides My devices when only this computer is
registered. Otherwise the cloud icon opens My devices and shows how many
other devices are online, including busy devices. Keep zero visible when
all other devices are offline. Reserve connection messages for problems.

Keep the middle clear. Align model quota, the bell and feedback to the right.
Show each quota source once alongside the cloud balance. For each independent
group, take the lowest remaining percentage across its periods. Show a range
when groups differ. Keep the gauge alone when the whole summary cannot fit or
no values are available. Keep model groups under their source in the popover.
Open the full list, reset times and refresh action above the bar.
Use 14px icons in 28px × 24px targets and a 16px text line height.
Below 768px, use a 44px row and touch targets.
Keep focused conversation windows free of this bar until the workspace expands.

One status bar bell aggregates unread items. The Dock mirrors the exact total.
Tray visibility is independent. Reading, responding and approving are separate
actions. Preserve local items and loaded cloud content on disconnection.
Follow the [notification contract](../docs/specs/wework/workbench.md#notification-inbox-and-unread-count)
for counts, destinations, delivery preferences and registration of new sources.
