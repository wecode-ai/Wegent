---
sidebar_position: 2
---

# Quick start

<!-- ui-source: src/pages/HomePage.tsx -->

## Install and launch

Download the latest complete Wework installer for your system and update
channel from your team or the
[latest Wegent Desktop Release](https://github.com/wecode-ai/Wegent/releases/latest).
Launch Wework after installation.

On first launch, Wework prepares its local runtime. To use a Codex subscription, open **Settings → Personal → Models → Codex subscription → Manage account → Sign in** and complete sign-in in your browser. If the composer shows “No models available,” open the model picker and choose **Open model settings**.

To use your own DeepSeek API key, open **Settings → Personal → Models → Add model**. Select **DeepSeek**, enter your key, and choose **Fetch models**. Select an available model such as `deepseek-flash`, test the connection, and choose **Add model** once the test passes. [Model settings](./user-guide/model-settings.md)

If the initial privacy prompt appears, read the collection notice and choose **Allow sharing** or **Don't share**. Change this later under **Settings → General → Privacy**. Declining sharing does not prevent ordinary local tasks; enabling it is not a prerequisite for work.

<a id="home-tips"></a>

## Home tips

Select **Task → New task** in the sidebar to see a tip above the main composer. Each time you return to the new task page, the next tip appears automatically. Each tip starts with the area it applies to. For example, the **Task sidebar** shows tasks waiting to run, while the **Task composer** shows messages waiting to be sent.

Select **Next tip** to cycle through tips without losing your draft. In narrow panes, the button shows only a right arrow. New tips ship with app updates. Tips are hidden in pop-out windows and existing conversations.

## Run your first task

1. Select **Task → New task** in the sidebar.
2. Choose an available model in the composer.
3. Enter “Reply with exactly Hello, world!”
4. Send the message and check that the reply is `Hello, world!`.

A conversation without a project uses a standalone workspace. Create a project first when AI needs to work on existing code.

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
