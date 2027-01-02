---
sidebar_position: 2
---

# Quick start

<!-- ui-source: src/pages/HomePage.tsx -->

## Install and launch

Use the download link from your team or open the [latest Wework release](https://github.com/wecode-ai/Wegent/releases/latest) for the stable channel. In the **下载安装 / Download** table at the top, choose the installer for your system and processor. On a Mac, open the Apple menu → **About This Mac** to check the chip or processor. You can ignore the other files under **Assets**. Launch Wework after installation.

On first launch, Wework prepares its local runtime. To use a Codex subscription, open **Settings → Personal → Models → Codex subscription → Manage account → Sign in** and complete sign-in in your browser. If the composer shows “No models available,” open the model picker and choose **Open model settings**.

To use your own DeepSeek API key, open **Settings → Personal → Models → Add model**. Select **DeepSeek**, enter your key, and choose **Fetch models**. Select an available model such as `deepseek-flash`, test the connection, and choose **Add model** once the test passes. [Model settings](./user-guide/model-settings.md)

If the initial privacy prompt appears, read the collection notice and choose **Allow sharing** or **Don't share**. Change this later under **Settings → General → Privacy**. Declining sharing does not prevent ordinary local tasks; enabling it is not a prerequisite for work.

<a id="task-quick-start"></a>

## Run your first task

1. Select **Task → New task** in the sidebar. If the task list finishes loading with no tasks and you haven’t started a draft, **Quick start** opens once above the composer for your account on this device. You can also open it manually with existing tasks or a draft.
2. When the picker above the composer shows **Standalone task**, you can ask a question without adding a code project. If it shows a previous project or **Specified folder**, open it and choose **Standalone task (no project)**. The button changes to **Standalone task** and the option is checked when you reopen the menu. **My Tasks** next to it still identifies the task board. For existing files, select **View projects and devices** to check the folder and execution device. Select **Add local project** if the folder is missing. If the project has multiple locations and none is selected, choose a workspace first. The guide shows the selected device, folder path summary and launch mode. With **New worktree**, the folder shown is the source. The task runs in a separate worktree.
3. **Choose an execution tool**, **Choose model** and the model name in the composer open the same list. Choose a tool, then a model by source. A slider appears if the model supports reasoning effort. If the tool list is empty, select **Add your first execution tool**. For parallel tasks, replace or remove unavailable entries in the list. Click in the composer to check permissions on the toolbar. Select the permissions icon or mode name to change modes.
4. With an empty composer, select **Use meeting example** to draft a request for a 15-minute meeting agenda. With a project and workspace selected, **Use README example** drafts a request to summarize the project README and startup steps. The request asks the AI to read files and leaves permissions unchanged. Edit either example before sending. The AI only receives the request when you send it. If you already have text, attachments, code comments, skills or a goal, **Keep editing** returns to your draft.
5. Review the draft and wait for uploads to finish. Failed files won’t be sent. Select **Send message**, the up arrow at the bottom right of the composer. Read the reply in the conversation. To follow up, reopen a standalone conversation under **Tasks** in the sidebar. For a project conversation, expand its project under **Project spaces**.

Select **Quick start** to collapse the guide and browse tips. Select it again to reopen it. If you already have a draft, choosing a home suggestion appends it to your text. Neither action sends a message. The guide is hidden in pop-out windows and existing conversations.

<a id="home-tips"></a>

## Home tips

Select **Task → New task** in the sidebar. When **Quick start** is collapsed, a tip appears above the main composer. Each time you return to the new task page, the next tip appears automatically. Each tip starts with the area it applies to. For example, the **Task sidebar** shows tasks waiting to run, while the **Task composer** shows messages waiting to be sent.

Select **Next tip** to cycle through tips without losing your draft. In narrow panes, the button shows only a right arrow. New tips ship with app updates. Tips are hidden in pop-out windows and existing conversations.

## Schedule a task for an assistant

1. Open **My assistants**. If prompted to connect to the cloud service, select **Connect to cloud**, enter a Wegent Backend address that supports Wework authorization, and complete authorization.
2. Select or create an assistant, then choose its execution device and model under **Manage assistant** and save.
3. Open **Connections → Calendar** and add a one-time arrangement at a future local time. Enter “Reply with exactly Hello, world!” as the task and save it. After the scheduled time, open the corresponding work from the calendar run history and check the reply. [My assistants](./personal-stand-in.md)

## Open a local project

1. Use the add button beside Projects.
2. Select **Local project**.
3. Choose the project root in the system folder picker.
4. Open the project and describe the task.

Adding a project does not move its files. Removing a local project from Wework does not delete its folder.

<a id="startup-recovery"></a>

## Startup recovery

If startup shows **Check Codex configuration**, choose **Retry** while a read is pending or after it fails. Repair the configuration or local runtime issue shown in the error, then retry to read its current status. Import and creation actions become available only after the status confirms initialization is needed. Once initialization succeeds, the workbench opens even if the prompt preference cannot be saved.

Wework keeps an operable window available when release records, migrations, credentials, or local components fail. Unaffected workbench features remain available; an unavailable local service shows a notice with a retry action above the workbench content, without covering the composer. When settings or durable state cannot be read, the interface uses temporary state and refuses to overwrite the original file. Saving can resume after the file is repaired. When the Codex credential preference is unreadable, Wework neither imports nor deletes credentials automatically; repair settings and restart Wework to restore those capabilities.

The workbench also remains available if its first state save fails. That state stays temporarily in memory and is not yet saved to disk. After the write failure is repaired, subsequent saves preserve the initial state.

If the core runtime cannot load, Wework opens an independent **Wework Recovery Center**. Choose **Copy diagnostics** for the failure details or **Open log folder** to inspect logs, then choose **Retry startup** after repairing the cause. These actions do not automatically clear tasks, configuration, credentials, or snapshots. Opening recovery does not certify that the normal runtime is healthy.
