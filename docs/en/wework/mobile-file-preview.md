---
sidebar_position: 36
---

# Mobile file previews

View cloud-device files, message attachments, and code changes from a conversation on iPhone or
Android. This is a read-only preview with search and system sharing; desktop editing and saving are
not available. Closing the preview preserves the original conversation and unsent draft.

## Entry points

| Entry                                                                      | Action and availability                                                                                                                                                     |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversation top-right **More → Files (更多 → 文件)**                      | Browse the conversation or selected project's directory; disabled when no accessible workspace is available                                                                 |
| File links in replies and file paths in tool details                       | Open the file; links with line numbers open source at that location                                                                                                         |
| Draft attachments in the composer                                          | Tap the filename or thumbnail to preview the file. Tap the remove button next to it to remove it from the draft.                                                            |
| Message attachments                                                        | Swipe through the stack of images or tap the top image to open it. Other files appear in a horizontal row. Tap a file icon to preview it.                                   |
| Generated images in tool output                                            | Images appear in the reply. Tap an image to view it full screen. If a read fails, tap **Retry (重试)** to reload that image.                                                |
| **N files (N 个文件)** or **Edited N files (编辑 N 个文件)** below a reply | Expand and tap a path to inspect changes; when a historical diff is available, **More file actions → Open current file (打开当前文件)** opens the device's current contents |

When you send multiple images, your message text appears below them. Tap an image to open it full
screen, then swipe left or right to switch images in that message. The header shows the current
image number and the total. Zoom in and drag to see details. You can also swipe past an image
that is still loading or failed to load. Tap **Done (完成)** to return with the displayed image on top.
If the current image is still loading or failed to display, the stack keeps its original order.

Interactive prototypes and charts fit the reply width. As content expands or collapses, the text below
moves with it. Interact directly in the reply or tap **Full screen (全屏)** below the content on the
right and pinch to zoom. Full screen reuses the
loaded file and starts with the default controls. Close it to resume the inline preview where you left off.

Mobile loads the file from the original task device. It can read from the task workspace or the task's
separate `outputs/visualizations` directory. For a separate output directory, also update the desktop app
on the computer that generated the preview. If the device is offline, tap **Retry (重试)** after reconnecting.
Interactive previews run scripts in isolation and accept files up to 1 MiB.

Ordinary files open in a rounded native sheet. **Modified / All files (已修改 / 所有文件)** switch between
changes and an expandable directory tree. **Search files (搜索文件)** floats at the bottom; the title
menu provides path entry, parent navigation, and refresh. A new conversation without a title menu
retains a folder button for its selected project.

**More → Changes (更多 → 更改)** and the **N files +added −deleted** pill above the composer open
Git changes for the owning workspace. Tap the project title to select **Branch, Unstaged, Staged,
or Last commit (分支、未暂存、已暂存、最近一次提交)**. Branch mode follows PC automatic primary-branch
selection and shows the comparison direction at the bottom. Mobile uses the same Runtime channel
as PC without a new backend API. Staged and unstaged use their corresponding Git semantics.
A directory confirmed not to be a Git repository has no changes summary pill; the changes sheet
explains why comparison is unavailable. Offline and API authorization failures retain their actual errors.
Large reviews open individual diffs on demand while preserving real statistics; empty lists show a mode-specific empty state.

The bottom-left folder button returns to files, and bottom-right history opens **Recent (最近)**.
It retains up to 30 files and reading positions during the authenticated app session. Device files
keep their original owner. Records do not survive logout or restart and do not sync to desktop.
**Back (返回)** returns to the previous location. Top-right **Close (关闭)** or the iOS swipe-down
gesture dismisses the sheet.

The conversation **More** menu uses SwiftUI Menu on iOS and Jetpack Compose DropdownMenu on Android.
The system owns anchoring, material, opening, and dismissal. It offers **Pin / Unpin, Rename, Copy conversation ID, and Archive
(置顶 / 取消置顶、重命名、复制对话 ID、归档)** using the PC cloud-device Runtime RPCs and conversation identities.
Archiving a managed worktree preserves a snapshot before cleanup; cleanup failures are reported
separately without pretending the already archived conversation remains unarchived.
It also retains **Connection settings (连接设置)** for the backend address, current account, and sign-out.

The **N agents (N 个智能体)** pill above the composer appears only when the conversation has real
subagents. It opens their status and conversations. Running agents show live activity; completed
child threads load history independently from the owning device without switching the parent conversation.

## Reading and sharing

Tap the filename in the preview header for content search, line navigation, copy path, refresh,
and wrapping. Code wraps by default with fixed line numbers; continuation lines do not repeat them.
Renderable text such as Markdown and HTML offers a visible **Preview / Source (预览 / 源码)**
segmented control at the start of the document. It scrolls away with the content and is available
again at the top. Source and diffs retain a bounded, virtualized scroll container. Ordinary code opens as source; binary documents
do not show an invalid source action. Format viewers
provide their supported reading controls. The top-right share button opens **Share or save file
(分享或存储文件)**; available destinations come from iOS or Android. The filename menu also shows
the full path and size. Failed previews offer retry and **View error details (查看错误详情)** for
the original cause; source remains available for supported files.

Regular text-file previews display at most the first 256 KiB and show a truncation notice. Sharing obtains
the complete file; the truncated preview must not be mistaken for the full contents. Existing device
authorization governs reads, including permitted absolute paths outside the current project.
For a desktop App device with remote task access enabled, the phone can read only the current
task's actual workspace (including a managed worktree) or a local project workspace and their
descendants. Directory, preview, search, Git comparison and historical change reads use a
scoped Runtime operation. Absolute paths outside those roots, generic device commands, file
writes and terminal access remain denied. Turning off remote task access rejects subsequent reads.

Sharing from an individual diff exports only that file's `.diff` patch. A change preview without a
selected file exports the full patch.

Images, PDF, Office, archives, XMind, and diagrams reuse PC renderer components. Video previews support
MP4, OGV, and WebM. Renderers are bundled with the app rather than sending files to a third-party
conversion website. Document references may still load network resources. Mermaid renders locally;
PlantUML sends source only to an explicitly configured `EXPO_PUBLIC_PLANTUML_SERVER_URL`.

HTML runs in an isolated page. Local CSS, JavaScript, and images beside the file are not loaded
automatically, so multi-file pages that depend on relative resources may render incompletely; source
view and sharing remain available. Access denial, offline devices, missing files, and renderer failures
are shown as errors while the conversation remains usable.

## Implementation and PC parity

Mobile follows the PC cloud-device file contract. Execution devices, file owners, workspace paths,
and final worktrees are distinct. Remote workspaces use `remoteHostId`; queued independent worktrees
must not expose their source directory as the final workspace.

```mermaid
flowchart TD
  E[Files / message links / attachments / changes] --> T[Shared file source and path resolution]
  T --> W[Cloud directory / text / chunk commands]
  T --> X[APP scoped read only Runtime RPC]
  T --> A[Authenticated attachment download]
  T --> D[Turn diff]
  T --> G[The same Runtime channel as PC]
  G --> GD[Existing cloud Git commands]
  G --> X
  X --> VLD[Executor validates task worktree or local project root]
  VLD --> C
  GD --> C
  W --> C[Phone cache for the authenticated session]
  A --> C
  D --> C
  C --> N[Native sheet / file tree / search / history / sharing]
  C --> V[Local WebView preview]
  V --> P[The file renderers used by PC]
  N --> R[Return to the conversation and draft]
```

Preview pages never receive authentication tokens or interpret cloud paths as phone-local paths.
Chunks are written directly to native cache files, and complete sharing does not read the full text
back into JavaScript. Rendering still depends on WebView and each viewer's memory and format support.

- `wework/src/api/environment.ts` and `runtimeWork.ts`: Git comparisons and conversation actions.
- `wework/src/api/hybrid/hybridServices.ts` and `packages/chat-core/src/runtime-ipc.ts`: cloud-device Runtime command routing.
- `wework/src/api/devices.ts` and `attachments.ts`: cloud commands and authenticated downloads.
- `wework/src/lib/workspace-target.ts`: ownership and worktree resolution.
- `wework/src/components/layout/workspace-panels/WorkspaceFilePreview.tsx`: formats and presentation.
- `packages/chat-core/src/workspace-file-types.ts` and `workspace-file-paths.ts`: type detection and paths shared by PC and Mobile.
- `packages/collaboration/src/files/XMindPreview.tsx`: shared XMind presentation.
- `packages/collaboration/src/markdown/assistantMarkdownLinks.ts`: links and line references.
- [Codex on mobile](https://learn.chatgpt.com/docs/mobile) and the [changelog](https://learn.chatgpt.com/docs/changelog): file links, attachment previews, recent files, and reading positions.

## Builds and verification boundaries

See `wework-mobile/README.md` in the repository for development commands. Adding native
modules or changing bundled preview pages requires rebuilding and installing the app. Metro reloads
and Expo exports do not replace native modules or preview assets inside an already installed app.

The existing cloud `workspace-attachments` E2E checkpoint includes a binary file larger than 512 KiB,
chunk offset/size/EOF checks, full-file SHA-256 verification, and real branch/staged/unstaged/last-commit Git comparisons using the existing CI cloud fixture.
This is a **real cloud file protocol regression**, not native mobile UI verification; it was not run
for this change. Type checks, component tests, asset builds, and iOS/Android exports also do not establish
physical-device compatibility. Android physical-device behavior was not verified for this change;
record native gestures, system sharing, WebView, and individual file-format checks separately.
