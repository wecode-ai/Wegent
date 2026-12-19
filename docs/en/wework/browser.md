---
sidebar_position: 6
---

# Built-in browser

The built-in browser opens in the right workspace so you can inspect websites, verify local applications, and provide page context to AI.

When the right workspace is empty, type a URL or search term in the address bar above the shortcuts and press `Enter`. To open a blank browser tab, click the shortcut at the right end of the address bar or press `⌘T` on macOS or `Ctrl+T` on Windows and Linux.

Open the new-tab menu, choose **Browser**, and enter an `http`, `https`, or `file://` address, or a local absolute path. The current page remains loaded when you switch to file or review tabs. `file://` addresses and paths such as `/Users/.../file.html` are useful for previewing local HTML, PDF, image, and text files, and they can also open local folders. Markdown and extensionless text files also render as text. Folders render as read-only index pages where you can enter child folders or open files. When a local file cannot be previewed, Wework cancels the local-file download and shows a short toast.

You can keep multiple task tabs open at the top, and each task owns an independent built-in browser page. After you switch to another task, the previous task's browser keeps running while hidden. AI in that task can continue opening, waiting for, and inspecting pages, and the latest page state appears when you switch back. Browser pages are not shared across tasks. The right workspace currently provides one browser tab per task; it does not provide a browser-internal tab strip.

Background page-state synchronization does not overwrite the address while you are editing it. If a page is already open, leaving the address field without submitting restores the current page URL. If no page is open yet, the unsubmitted address is preserved and restored after switching conversations.

<a id="browser-address-suggestions"></a>

Type part of a page title or URL in the address bar to find a previous visit. Use the arrow keys to select a suggestion and press Enter to open it. If history fails to load, retry from the suggestions. Choosing **Search the web** sends your input to Google.

If a Wework dialog, menu, or overlay intersects the right browser area, the browser temporarily hides so the native page cannot cover the main interface. It returns automatically when the overlay closes or moves away.

## HTTP and certificate warnings

The built-in browser can open `http` addresses for local development services and trusted internal systems. HTTP traffic is not encrypted, so do not enter passwords, tokens, or other sensitive information on these pages.

On macOS, Wework continues loading an `https` page when its certificate is expired, self-signed, issued for another host, or otherwise rejected by system trust evaluation. A persistent certificate warning appears below the address bar for that origin and clears after navigation to a different origin. Continuing does not make the connection secure; verify the address and avoid submitting sensitive information.

Annotation mode lets you select a visible page element and attach a comment to the current message. Use it to identify layout, styling, or interaction issues.

When browser tools are enabled, AI can open, inspect, and operate pages in the same right-side embedded browser. It does not open a separate external Chrome window.

Common AI browser actions include:

- Opening or navigating to pages.
- Inspecting page structure to identify inputs, buttons, links, selects, checkboxes, and visible text.
- Clicking, typing, filling forms, pressing keys, hovering, scrolling, selecting options, and checking boxes.
- Waiting for page loads, visible text, or page stability.
- Capturing the current browser page for diagnostics.

AI uses structured `inspect` results to understand the page. `screenshot` still means a real image capture. Inspect results include element role, name, text, value, bounds, visibility, and actionability so the model can target elements more reliably.

The right panel shows the Agent browser-control state while AI operates the page. You can pause AI control and resume it after review. Confirm the target and impact before account, publishing, payment, deletion, or other high-risk actions.

<a id="browser-agent-approvals"></a>

### Sensitive-action approvals and browser permissions

While **Settings → Integrations → Browser → Full control** is off (default), AI pauses for a one-time confirmation before performing a high-risk or sensitive browser action (such as entering passwords or verification codes, submitting forms, paying, deleting data, uploading local files, or clearing browsing data):

- **When the owning browser tab is visible**: An inline bar below the address bar shows **Continue** (runs only this action), **Cancel** (rejects the request), and **Browser permissions** (opens **Settings → Integrations → Browser**). The floating notice does not duplicate the inline bar while that tab is visible.
- **When the owning browser tab is hidden** (for example, the right workspace is collapsed, another right-panel tab or task is active, or you are on My assistants or Settings): A floating approval notice appears in the upper-right corner of the main desktop window. It displays the requested action, sanitized page origin and path (without query parameters or hash), risk reason, target control when available, and a reminder that **Full control** is off, with **Allow once**, **Cancel**, and **Browser permissions**.
- **Using Browser permissions**: Selecting **Browser permissions** opens **Settings → Integrations → Browser** so you can review settings yourself. It never turns on **Full control** automatically and never approves the pending action.
- **When an approval expires**: If the request times out without confirmation, a visible browser tab displays the expired status with **Browser permissions** below the address bar; when hidden, the floating card switches to a dismissible expired notice with **Dismiss notice** and **Browser permissions** (which dismisses the notice and opens browser settings). Returning to the conversation to ask AI to retry that operation, taking over browser control, or closing the browser tab clears the expired notice. If AI times out waiting for the page, ask it to inspect the page again.

### Individual browsing-history operations

<!-- ui-source: dsh/browser-runtime/src/BrowserHistoryPage.tsx -->

<a id="browser-history-controls"></a>

Open **browser toolbar … → History**, or **Settings → Integrations → Browser → Browsing history → Manage**.

| Action                  | Steps and result                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Search                  | Enter keywords in the top search field; no results differs from a loading failure                                  |
| Browse by date          | Collapse/expand a date group and select a record to open it                                                        |
| Remove multiple records | Select record checkboxes and remove the selection; does not clear webpage cookies or conversation history          |
| More records            | Continue loading history. Retry an initial failure on the page, or a pagination failure at its pagination controls |

Late search or pagination responses do not replace current results. Failed refreshes retain displayed records; retry a failed page from its pagination controls. Successful removal or browser-data clearing refreshes the current search.

## Browser controls

### Toolbar and More menu

| Feature               | UI steps and result                                                                                                                                                                                                                                         | Limits                                                                                                                                                                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Open externally       | Browser toolbar → open externally                                                                                                                                                                                                                           | Uses the system browser without transferring embedded-browser login state                                                                                                                                                            |
| Find in page          | Toolbar … → Find, or press `⌘F` (`Ctrl+F` on Windows and Linux) while the browser is focused or expanded; move between matches with `Enter` / `Shift+Enter` or `⌘G` / `Shift+⌘G` (`Ctrl+G` / `Shift+Ctrl+G` or `F3` / `Shift+F3`), and press `Esc` to close | Searches this webpage, not task history; returning focus to the conversation and pressing `⌘F` / `Ctrl+F` switches to conversation find and closes page find, and switching or hiding the browser tab closes page find automatically |
| Device emulation      | … → device toolbar → preset or width/height; rotate, zoom, close to exit                                                                                                                                                                                    | Emulates a viewport, not a real phone or execution-device change                                                                                                                                                                     |
| History               | … → history                                                                                                                                                                                                                                                 | Opens browsing history management                                                                                                                                                                                                    |
| Clear cookies / cache | … → corresponding data action                                                                                                                                                                                                                               | Cookies affect sign-in; cache/storage cleanup affects site data. Save work first                                                                                                                                                     |
| Browser settings      | … → browser settings                                                                                                                                                                                                                                        | Opens the settings controls below                                                                                                                                                                                                    |
| Downloads             | Toolbar → Downloads, or … → Downloads                                                                                                                                                                                                                       | Shows download progress and completed records                                                                                                                                                                                        |

<a id="browser-download-controls"></a>

When a download finishes, use the notification to open the file or show it in its folder. The folder button at the top of the list opens your downloads folder. Select a completed file's name to open it or its folder button to reveal it. Choose **… → Remove from list** to remove the record and keep the file. You can pause, resume, or delete an unfinished download according to its status.

<!-- ui-source: dsh/browser-runtime/src/BrowserSettingsPage.tsx -->

<a id="browser-controls"></a>

Open **bottom-left account menu → Settings → Integrations → Browser**.

| Feature                              | Steps                                                                   | Result and limitations                                                                                                           |
| ------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Full control                         | Read the risk description before toggling                               | Allows AI to submit forms and modify or delete webpage data without per-action confirmation; enable only if you accept this risk |
| Web URL and link target              | Choose built-in or system browser                                       | Controls ordinary web links, not the execution device                                                                            |
| Local URL target                     | Choose the destination for local links separately                       | Independent of HTTP/HTTPS link preferences                                                                                       |
| Browsing history                     | Open Manage, then open or delete entries in the history page            | Not task conversation history; clearing browser data is not required to inspect it                                               |
| Browsing data                        | Choose Clear browsing data, then confirm or cancel in the dialog        | Clears browsing and download history, cookies, caches, and site storage                                                          |
| Downloads → Location                 | Choose Change and a directory; restore the default beside a custom path | Affects future downloads, not previously downloaded files                                                                        |
| Ask where to save before downloading | Enable before downloading                                               | Choose the destination for each download; otherwise use the configured directory                                                 |

After clearing browsing data, you may need to sign in to websites again. Downloaded files and your Wework sign-in are preserved.

Back, forward and reload in the browser toolbar affect this task's page. Submit an address-bar edit to navigate. For element-specific feedback, enable annotation, select the element, enter feedback, then review it in the composer before sending. Close overlapping dialogs to reveal the browser again.
