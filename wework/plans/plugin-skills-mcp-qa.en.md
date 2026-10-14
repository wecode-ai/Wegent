---
sidebar_position: 1
---

# Standalone Skills and MCP verification

The existing Plugins entry contains Plugins, Skills, and MCP tabs. Skills can be previewed from Git, a directory, or ZIP, then installed into the isolated personal Codex home or a selected project's `.agents/skills`. A plugin manifest is not required. MCP configuration, discovery, reload, and OAuth use native Codex APIs. Repository history stays local; no publication, sharing, automatic repository updates, or cloud synchronization is introduced. Duplicate installations are rejected, and reinstalling preserves Codex's enabled preference for that path.

Environment: macOS arm64, branch `feature/plugin-skills-mcp`, isolated Electron and Executor home, Codex 0.153.3. Only synthetic entries are modified. Codex can discover shared host Skills, which the tests do not modify.

Verification plan and results:

- Existing plugin and new capability unit tests: 132 passing in focused runs. TypeScript, ESLint, and Prettier passed.
- Eight native tests cover full directory and ZIP imports, executable script permissions, project scope, duplicate batches without partial writes, cancellation, traversal, symlinks, and excessive nesting. Existing plugin archive tests (14) and the native RPC allowlist test passed.
- Real Electron session `2026-09-10T15-52-07-881Z-29843`: install a synthetic Skill, disable/enable it, attempt a duplicate import, recover, and uninstall; then add a real local STDIO MCP service, discover its tool, disable/enable it, and remove its configuration. Both complete lifecycles passed. Screenshots are under that session's `capabilities/` directory.
- Read-only Git preview of `https://github.com/openai/skills.git` discovered 44 Skills. Cancelling removed the preview; none of the repository's Skills were installed.
- The final revision passed the complete isolated Electron lifecycle again in session `2026-09-10T15-58-17-925Z-45655`, including blocking duplicate actions while refreshing a saved MCP configuration. All isolated sessions were stopped.
- Native integration revealed that optional null defaults returned by `config/read` cannot be serialized back to TOML. Writes now omit those defaults while preserving configured values, with regression coverage.
- The `plugin-capabilities` checkpoint is registered in the standard desktop runner and core CI shard 17. CI classification tests passed. Remote GitHub CI has not run.
- The packaged application passed `pnpm --filter wework e2e:desktop --segment plugin-capabilities`. Evidence is under `test-results/desktop-e2e/2026-09-10T15-56-43-657Z-40987`. The scenario now waits for the installation dialog to close before asserting installed files, preventing preview text from prematurely satisfying the success check.

Pending external verification: private corporate Git authentication, OAuth against an available corporate MCP service, and Windows desktop. Project scope and ZIP behavior were tested through native file operations; the complete Electron lifecycle used personal-directory installation. UI unit tests use mocks; desktop coverage uses real Executor, Codex, and a local MCP service. All synthetic installed entries and preview directories are removed during cleanup, and the isolated Electron session is stopped.

## Historical design verification (2026-09-11)

This record is retained from the branch during the main merge; it is historical evidence, not a claim that the current merged application was verified again.

### Design QA

## Evidence

- Source visual truth:
  - `/Users/junlong5/.wework/workspace/attachments/draft/1789116890356-0676b3a3-ff11-4d74-8f54-cccfabdaa589/image.png`
  - `/Users/junlong5/.wework/workspace/attachments/draft/1789116896996-7ee78749-d0b7-44fc-b5a4-ff802c84ff30/image.png`
  - `/Users/junlong5/.wework/workspace/attachments/draft/1789116903284-7378d0ee-66d6-4437-a622-0d728a28fcef/image.png`
- Rendered implementation:
  - `wework/test-results/ai-verify/mcp-tools-expanded.png`
  - `wework/test-results/ai-verify/2026-09-11T09-55-11-041Z-78943/mcp-cached-return.png`
- Side-by-side comparison:
  - `wework/test-results/ai-verify/mcp-reference-comparison.png`
- Viewport: approximately `1394 x 869` CSS pixels at device scale factor `2`.
- Source pixels: `2786 x 1738`.
- Implementation pixels: `2788 x 1738`.
- Comparison normalization: the source was padded by 2 pixels to match the implementation width, then both full views were placed side by side without rescaling.
- State: light theme, desktop plugin workspace, MCP tab selected, one server expanded with 140 tools.

## Full-view comparison

The implementation preserves the existing Wework shell and neutral visual system while replacing the unstructured MCP tool text block with a bounded, internally scrollable definition list. Tool names and descriptions now occupy stable columns, long content wraps inside its column, and the expanded region no longer pushes the whole page into an unreadable wall of text.

The plugin marketplace, Skills, and MCP content headings were measured in the same Electron session. Their heading origins all matched at `left=297` and `top=163.59375`; subtitle origins also matched at `left=297` and `top=198.59375`. Tab switching therefore does not introduce the previous content jump.

## Focused comparison

A separate crop was unnecessary because the side-by-side image keeps the tool names, descriptions, row spacing, container border, and scrollbar readable at native density. The implementation screenshot also contains synthetic long-list data specifically sized to exercise wrapping and scrolling.

## Required fidelity surfaces

- Fonts and typography: page headings use the plugin-market title role; body, helper, and code text use existing semantic Wework roles. No arbitrary font sizes were introduced.
- Spacing and layout rhythm: all three tabs share `px-5 py-6 md:px-10`; MCP tool rows use consistent padding, gaps, and a bounded `max-h-96` region.
- Colors and tokens: neutral semantic surface, border, muted, focus, and text tokens are used. Green remains limited to connected status.
- Image and asset quality: no image assets are part of this surface; existing Lucide UI icons are reused.
- Copy and content: the Chinese tab label is “技能”; tool descriptions retain their source content and show a localized empty-description fallback.

## Interaction verification

- Expanded and collapsed a server tool list.
- Verified a tool row is exposed through `mcp-tool-0-0`.
- Switched MCP → 技能 → MCP after the first MCP load.
- Verified cached MCP content returns immediately and `mcp-add` is enabled by the next macrotask.
- Verified the background refresh remains available through the refresh action.
- Inspected the Electron application log; no error, exception, unhandled rejection, or failed-operation entry was present.

## Findings

No actionable P0, P1, or P2 visual differences remain for the requested changes.

## Comparison history

- Earlier issue: plugin marketplace content used different desktop left and top padding from Skills and MCP.
  - Fix: standardized the content wrapper to `px-5 py-6 md:px-10`.
  - Post-fix evidence: identical measured heading and subtitle origins across all three tabs.
- Earlier issue: expanded MCP tools rendered as an unstructured text block.
  - Fix: added a two-column definition-row layout, semantic code styling, wrapping, hover treatment, and internal scrolling.
  - Post-fix evidence: `mcp-reference-comparison.png`.

## Follow-up polish

None required for this scope.

final result: passed
