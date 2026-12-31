---
sidebar_position: 6
---

# Built-in browser

The built-in browser opens in the right workspace so you can inspect websites, verify local applications, and provide page context to AI.

When the right workspace is empty, type a URL or search term in the address bar above the shortcuts and press `Enter`. To open a blank browser tab, click the shortcut at the right end of the address bar or press `⌘T` on macOS or `Ctrl+T` on Windows and Linux.

Open the new-tab menu, choose **Browser**, and enter an `http`, `https`, or `file://` address, or a local absolute path. The current page remains loaded when you switch to file or review tabs. `file://` addresses and paths such as `/Users/.../file.html` are useful for previewing local HTML, PDF, image, and text files, and they can also open local folders. Markdown and extensionless text files also render as text. Folders render as read-only index pages where you can enter child folders or open files. When a local file cannot be previewed, Wework cancels the local-file download and shows a short toast.

<a id="browser-tabs"></a>

Repeat the steps above to open several browser tabs in one task. Each tab keeps its own title, address and navigation history. Right-click a browser tab in the right workspace or focus it and press Shift + F10. You can add a tab to the right, duplicate the page, open the address in a new window, pin or unpin the tab, rename the tab, copy the URL, mute the tab, reopen a recently closed tab, close the tab, close other tabs or close tabs to the right. **Use page title** removes a custom name. Pinned tabs stay grouped on the left and are skipped by batch close actions. A duplicate opens the current URL with its own navigation history and does not copy form drafts. Tab indicators show sound, camera and microphone activity.

When focus is inside the webpage or browser toolbar, standard browser shortcuts work directly: `Cmd/Ctrl + L` to focus the address bar, `Cmd/Ctrl + F` to find in page, `Cmd/Ctrl + R` to reload (`Cmd/Ctrl + Shift + R` to reload ignoring cache), `Cmd/Ctrl + T` to open a new browser tab, `Cmd/Ctrl + Shift + T` to reopen the last closed browser tab, `Cmd/Ctrl + D` to bookmark, `Cmd/Ctrl + P` to print, `Cmd/Ctrl + +/-/0` to zoom or reset zoom, `Cmd/Ctrl + [/]` to navigate back or forward, and `Cmd/Ctrl + 1..9` to switch tabs. The page context menu also includes searching selected text, **Save Page As…** (HTML/MHTML), **View Page Source**, and **Print…**.

When you switch tasks, the previous task's pages stay hidden. AI in that task can continue checking them. Tab references belong to one task. The built-in browser can share site sessions, bookmarks and history across tasks.

Background page-state synchronization does not overwrite the address while you are editing it. If a page is already open, leaving the address field without submitting restores the current page URL. If no page is open yet, the unsubmitted address is preserved and restored after switching conversations.

<a id="browser-address-suggestions"></a>

Type part of a title or URL and use the arrow keys and Enter to choose a suggestion. Select an open tab to return to it without reloading. A history result navigates the current tab. You can remove a history result or retry a failed lookup. **Search the web** sends the query to Google.

Click **Stop loading** to interrupt a request. If a page times out, the site cannot be found or the page exits unexpectedly, check the address, connection and error before choosing **Retry**. Check whether a form was submitted before repeating the submission.

If a Wework dialog, menu, or overlay intersects the right browser area, the browser temporarily hides so the native page cannot cover the main interface. It returns automatically when the overlay closes or moves away.

## HTTP and certificate warnings

The built-in browser can open `http` addresses for local development services and trusted internal systems. HTTP traffic is not encrypted, so do not enter passwords, tokens, or other sensitive information on these pages.

On macOS, Wework continues loading an `https` page when its certificate is expired, self-signed, issued for another host, or otherwise rejected by system trust evaluation. A persistent certificate warning appears below the address bar for that origin and clears after navigation to a different origin. Continuing does not make the connection secure; verify the address and avoid submitting sensitive information.

## Page annotations

<a id="browser-annotations"></a>

1. Start annotation mode from the toolbar. Click a visible element or drag across text, including multiple lines. Check the selection in the editor. If the page changes and a target can no longer be identified, select it again.
2. Type a comment or open the design controls. Preview text, size, layout direction and spacing changes. Lock the aspect ratio, reset individual changes or hold the original view button to compare. The preview leaves site files unchanged.
3. Once a screenshot is ready, choose whether to attach it. Submitting the annotation adds a comment to this task's message draft. An optional screenshot appears as a separate attachment. Review or remove it before sending. You can also add an image to the draft from its context menu on the page.
4. In batch mode, move the toolbar, hide the markers or hold Space outside the editor to use the webpage. Release Space to continue annotating. Spaces still work in text fields.

On supported sites, enable **… → Site information and permissions → Page annotation suggestions** to see suggestions for elements or individual canvas points. The editor identifies the source. You decide what to write and send.

## Work with AI

<a id="browser-task-reference"></a>

When browser tools are enabled, AI can open, inspect, and operate pages in the same right-side embedded browser. It does not open a separate external Chrome window.

AI can help with the following actions.

- Opening or navigating to pages.
- Inspecting page structure to identify inputs, buttons, links, selects, checkboxes, and visible text.
- Clicking, typing, filling forms, pressing keys, hovering, scrolling, selecting options, and checking boxes.
- Waiting for page loads, visible text, or page stability.
- Dragging, double-clicking, right-clicking, handling file pickers and confirming dialogs followed by navigation.
- Checking the console and accessibility tree for one page, or capturing a viewport, a whole page or a rectangle.
- Saving selected assets, an open PDF or downloaded files and calling page tools within the approved scope.

By default, AI shows pages in the task’s right workspace. If you collapse the panel, asking AI to open the same page again reveals the original tab. Ask explicitly to open pages in the background for quiet research. Opening a page in another task keeps your current task in view.

In the composer, type `@` and part of a title or URL to refer to a browser tab in this task. Switching tabs preserves the target. Select a fresh reference after that page navigates or closes. AI keeps deliverables and private handoffs and releases its remaining idle temporary tabs.

Complete sign-in and extra verification on the target page yourself. AI cannot read the page during a private handoff. Cancellation or a change of site stops the original request. Resume only when you are ready, then ask AI to check the new page. Keep passwords and verification codes out of chat.

The AI browser clipboard temporarily holds text, HTML or images for this session. It is separate from the system clipboard. Page tools and access to browsing history may require separate approval.

AI uses structured `inspect` results to understand the page. `screenshot` still means a real image capture. Inspect results include element role, name, text, value, bounds, visibility, and actionability so the model can target elements more reliably.

The right panel shows the Agent browser-control state while AI operates the page. You can pause AI control and resume it after review. Confirm the target and impact before account, publishing, payment, deletion, or other high-risk actions.

<a id="browser-file-export"></a>

### Export the current document or captions

Open the page in the right workspace. Use `@` in the composer to select that tab and ask AI to save a specific format. Check the site, format and caption language if prompted. Downloads may start directly when the site has download permission. The preference to ask where to save files still applies. Find the file under **Downloads** in the browser toolbar.

| Open page | Available exports |
| --- | --- |
| A PDF | Save the open PDF. Use **… → Print** for printing webpages. |
| Google Docs or Slides | Save Docs as PDF, DOCX or TXT and Slides as PDF or PPTX. Your account needs export permission. |
| Google Sheets | PDF and XLSX include the workbook. CSV and TSV include only the sheet specified by the URL or the first sheet when none is specified. |
| Captioned video or audio | Specify a language and VTT (default), SRT or TXT. Activate the desired captions on the page or use a same-origin WebVTT track. |
| YouTube video | Expand the transcript on the page first. Only readable segments in that panel are exported. End times are estimated from the next segment, with five seconds assigned to the last one. |

If multiple tracks match, select one on the page or specify a language such as `zh-CN`. Captions are limited to 10,000 cues, 24 hours and 1 MiB. If sign-in is required, sign in yourself and select the page again. If format validation fails or a download times out, check **Downloads** before deciding whether to retry.

<a id="browser-agent-approvals"></a>

### Sensitive-action approvals and browser permissions

While **Settings → Integrations → Browser → Full control** is off (default), AI pauses for a one-time confirmation before performing a high-risk or sensitive browser action (such as entering passwords or verification codes, submitting forms, paying, deleting data, uploading local files, or clearing browsing data):

- **When the owning browser tab is visible**: An inline bar below the address bar shows **Continue** (runs only this action), **Cancel** (rejects the request), and **Browser permissions** (opens **Settings → Integrations → Browser**). The floating notice does not duplicate the inline bar while that tab is visible.
- **When the owning browser tab is hidden** (for example, the right workspace is collapsed, another right-panel tab or task is active, or you are on My assistants or Settings): A floating approval notice appears in the upper-right corner of the main desktop window. It displays the requested action, sanitized page origin and path (without query parameters or hash), risk reason, target control when available, and a reminder that approval applies only once, with **Allow once**, **Cancel**, and **Browser permissions**.
- **Using Browser permissions**: Selecting **Browser permissions** opens **Settings → Integrations → Browser** so you can review settings yourself. It never turns on **Full control** automatically and never approves the pending action.
- **When an approval expires**: If the request times out without confirmation, a visible browser tab displays the expired status with **Browser permissions** below the address bar; when hidden, the floating card switches to a dismissible expired notice with **Dismiss notice** and **Browser permissions** (which dismisses the notice and opens browser settings). Returning to the conversation to ask AI to retry that operation, taking over browser control, or closing the browser tab clears the expired notice. If AI times out waiting for the page, ask it to inspect the page again.

### Individual browsing-history operations

<!-- ui-source: dsh/browser-runtime/src/BrowserHistoryPage.tsx -->

<a id="browser-history-controls"></a>

Open **browser toolbar … → History**, or **Settings → Integrations → Browser → Browsing history → Manage**.

| Action                  | Steps and result                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Search                  | Enter keywords in the top search field; no results differs from a loading failure                                  |
| Filter by source | Use **Visit source** to select User, AI or Unknown. Legacy and imported visits appear as Unknown. |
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
| Bookmark this page | … → Bookmark this page, enter a name and folder and save | Available for HTTP and HTTPS pages. Use the same item to edit. |
| Site information and permissions | … → Site information and permissions | Check the origin and adjust AI, device and annotation settings independently. |
| Print and capture | … → Print… or Copy viewport screenshot | Print opens the system dialog. Copy writes the visible page to the system clipboard. |
| History               | … → history                                                                                                                                                                                                                                                 | Opens browsing history management                                                                                                                                                                                                    |
| Clear cookies / cache | … → corresponding data action                                                                                                                                                                                                                               | Cookies affect sign-in; cache/storage cleanup affects site data. Save work first                                                                                                                                                     |
| Browser settings      | … → browser settings                                                                                                                                                                                                                                        | Opens the settings controls below                                                                                                                                                                                                    |
| Downloads             | Toolbar → Downloads, or … → Downloads                                                                                                                                                                                                                       | Shows download progress and completed records                                                                                                                                                                                        |

<a id="browser-passwords"></a>

## Password manager

In the desktop browser, click a username or password field and choose a saved account. Submit the form yourself. The scheme, host and port must match. HTTP sends passwords in clear text and requires an extra confirmation. Only recognized sign-in forms on the main page are supported. HTML forms must submit by POST to the same origin, so the password stays out of the URL.

After submitting a new password, look for a save or update prompt when the browser recognizes a successful sign-in. If the outcome is uncertain, check that you signed in before clicking the key within one minute. **Not now** discards the pending login. You can undo **Never** in Password manager. Browser AI tools have no password vault access.

Finish signing in or clear sensitive fields before returning control to AI. The browser briefly pauses page scripts to check the page and its embedded frames. AI stays paused if the check is inconclusive. In closed components, a text field can be indistinguishable from a revealed password. Clear the relevant fields and try again.

Open **… → Password manager** or **Settings → Browser → Password manager → Manage** to search by site or username, add, edit or delete logins, and manage save and fill preferences. Showing or copying a password requires Touch ID on a supported Mac. Passwords are stored encrypted on this device. Clearing browsing data removes them only when you select **Saved passwords** for all time.

<a id="browser-download-controls"></a>

When a download finishes, use the notification to open the file or show it in its folder. The folder button at the top of the list opens your downloads folder. Select a completed file's name to open it or its folder button to reveal it. Choose **… → Remove from list** to remove the record and keep the file. You can pause, resume, or delete an unfinished download according to its status.

<!-- ui-source: dsh/browser-runtime/src/BrowserSettingsPage.tsx -->

<a id="browser-controls"></a>

Click the gear on the left of the status bar and choose **Settings → Integrations → Browser**.

| Feature                              | Steps                                                                   | Result and limitations                                                                                                           |
| ------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Full control                         | Read the risk description before toggling                               | Allows AI to submit forms and modify or delete webpage data without per-action confirmation; enable only if you accept this risk |
| Web URL and link target              | Choose built-in or system browser                                       | Controls ordinary web links, not the execution device                                                                            |
| Local URL target                     | Choose the destination for local links separately                       | Independent of HTTP/HTTPS link preferences                                                                                       |
| Browsing history                     | Open Manage, then open or delete entries in the history page            | Not task conversation history; clearing browser data is not required to inspect it                                               |
| Browsing data | Choose Clear browsing data, review the time range and selected categories, then confirm or cancel. | Choose the last hour, day, week, 30 days or all time. Cookies, cache and site storage only support all time. |

You can select browsing history, download records and site permissions separately. A timed permission clear preserves unaffected sites and devices. Clearing permissions for all time also stops active camera and microphone capture. Clearing cookies can sign you out of websites. Saved files, bookmarks and your Wework sign-in are preserved.

Download location and **Ask where to save before downloading** are configured under **Settings → Personal → General → Downloads**. See [Settings and data](./settings.md#settings-controls).

<a id="browser-profile"></a>

### Browser data

Under **Settings → Integrations → Browser → Browser data**, choose **Manage** on a row, then **Collapse** to close it. Switches and lists save changes immediately.

| Section | How to use it |
| --- | --- |
| Display and performance | Set full URL display, the device toolbar for new tabs and bookmark bar visibility. Turning off **Save browsing history** preserves prior visits. **Suspend background tabs** is off by default. When enabled, it pauses idle background pages only under low memory and above the selected tab count. Pages with pending input, downloads, media playback or handoffs are protected. |
| Site information and permissions | Select defaults, a saved site or enter an address and choose **View permissions**. Rules apply to the protocol, host and port. Configure AI browsing, interactions, uploads, downloads, page tools and clipboard separately from camera, microphone, location and notifications. Set AI history access under defaults. Sensitive actions may still need confirmation. |
| Bookmarks | Search titles, URLs and folders, then open, edit or remove a bookmark. |
| Download history | Search filenames and check whether a file has moved. Removing a record keeps its file. |
| Import browser data | Select a source, a bookmark HTML or JSON file or a history JSON file. Choose categories and confirm. Each file can be up to 16 MB. Each category takes up to 5,000 entries. Review imports, skipped items and unreadable files by category. Import preserves existing entries, skips duplicate and credential-bearing URLs and excludes passwords and sign-in sessions. |
| Manage extensions | Select an unpacked folder containing `manifest.json`, review the requested permissions and sites, and confirm. A subset of Manifest V3 extensions is supported. Enable, disable or remove extensions and pin extensions with popups to the toolbar. Reload already open pages if needed. If the stored manifest has changed or the earlier approval is missing, review permissions again when enabling the extension. Removal preserves the original folder. |

Back, forward and reload in the browser toolbar affect this task's page. Submit an address-bar edit to navigate. For element-specific feedback, enable annotation, select the element, enter feedback, then review it in the composer before sending. Close overlapping dialogs to reveal the browser again.
