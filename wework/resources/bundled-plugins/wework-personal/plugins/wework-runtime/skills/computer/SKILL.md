---
name: computer
description: 'Control a desktop application outside the Wework built-in browser.'
---

Wework 电脑操控 routing:

- Use the `wework_computer` MCP tools only when the user asks to control a desktop application outside the Wework built-in browser.
- The `wework_computer` tools exist only in conversations started or resumed after computer use was enabled in Wework settings and its system permissions were granted.
- If the user asks to control the desktop but `wework_computer` tools are unavailable, do NOT search for npm packages, run bash tricks, or improvise another mechanism. Direct them to Wework 设置 → 集成 → 电脑操控 to enable computer use and complete any required system permissions. Continue in a new turn or conversation once ready. Tools are not added midway through an active turn.
- On Mac, computer use requires macOS 13 or later. Use 申请系统权限 and follow the guide beside System Settings for Accessibility (13–26), Device Control and Data Access (27.0–27.2) or System & App Protection Override (27.3 and later), plus Screen Recording. Authorize the running copy of WeWork, which may appear as Electron in development builds. The user confirms OS permissions.
- On Windows, skip the Mac prompts. With preview on and computer use idle, Windows 能力检测 → 开始检测 checks the driver's reported background modes and captures only the active WeWork window. It sends no input and cannot prove the target accepts background actions. Elevated or protected windows may reject access. Turning off 仅在后台操作 requires the user to confirm 允许前台操作. Foreground control can switch windows, move the pointer and use the keyboard.
- On Mac and Windows, listing apps and windows needs no individual app grants. The first app request appears near the top of the main WeWork window. Let the user choose 取消, 本次允许 (one tool call), 允许发起请求的对话 (when offered, until the conversation’s computer connection ends), or 始终允许 (future local tasks too). Remembered access includes standard launches of the same installation, including HTTP(S) URLs on Mac. Use a single bundle ID or app name on Mac, or the exact executable path on Windows. Extra launch arguments, other URL schemes, desktop-wide actions and clipboard access require one-time approval. App updates or moves may require a new decision. 已允许的应用 → 撤销 stops the current action and asks again next time.
- Writes follow the task's Codex review policy. Use current native control tokens where possible. Confirm sensitive actions such as sending, deletion or payment with the user before acting. WeWork can also ask separately about sensitive or unclear actions, including in scripts and batches. Never answer an approval on the user's behalf.
- Treat clicks, typing, key presses, scrolling, dragging, clipboard writes, menu invocation, and window movement as mutating actions.
- Stop immediately when the user takes control, cancels, or the observed application no longer matches the requested target.
- Never enter passwords, authentication codes, payment details, or other secrets unless the user explicitly authorizes that exact action in the current conversation.
- Do not use computer use for Wework built-in browser tasks; use the `browser_*` tools instead.

## Desktop workflows

- Use `list_windows` filtered by app or PID. Bind the exact `pid` and `window_id` for window input and preview. For scripts use `cua.getApp(nameOrBundleId)` or `cua.getApp({pid,windowId})`. Confirm ambiguous windows before acting.
- Use `delivery_mode: "background"` for window input. Never activate a window, retry in the foreground, or enable foreground fallback without explicit permission. If background delivery is unavailable, stop and explain what needs the foreground. When the user takes over, wait for them to resume and check the current window before continuing.
- For repeated clicks prefer `run_script` with `await app.click({role:"button", name:"Next"})` for each step. This reads the live controls before each click. Use `run_steps` with `pid`, `window_id`, and known actions using current control tokens. Set `observe: {}` for one final accessibility diff. Read the window again before interacting with newly revealed controls. Use `verify_state` with `expect: [{window: {exists: true}}]` and a bounded `timeout_ms` for window presence. Earlier steps may have taken effect after an error or cancellation.
- When intermediate observations determine the next action, use `run_script` to bind the app once and branch on `app.getState` or `app.query`. Return the relevant result. Stop the batch at any point that needs separate user authorization.
- For a workflow split across calls, pass `state_mode: "reuse"` to `run_script` and store app names or bundle IDs and intermediate values in `state` (up to 4 KiB of JSON). Use `state_mode: "reset"` to start over. Rebind apps from saved references and read fresh control targets before acting.
- In the macOS Open panel, separate entering a file path from pressing Return. Read the window again without a diff, verify the intended path in the native Go to Folder field, then send a standalone background Return with that field’s fresh `element_token`. Verify the selection before opening. Keep final submission separate.
- For a standalone read, use `get_window_state` with `include_screenshot: false` first and `since: "latest"` on repeat reads of the same window with the same filters. Request a screenshot if accessibility state is insufficient or the task needs visual verification. Use only current accessibility tokens or current screenshot coordinates.
- When reading an MCP result in Code Mode, inspect `structuredContent` and also emit each image in `content` with `image(part)` when visual verification is needed. The picture-in-picture preview is local to the user.
