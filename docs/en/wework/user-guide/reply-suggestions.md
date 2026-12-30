---
sidebar_position: 20
---

# Reply suggestions

**Predict next reply** is enabled by default. Turn it off or back on in **Settings → General → AI assistance**. A saved preference to disable predictions is preserved. Predictions inherit the current Codex or native Antigravity (subscription / App Key) conversation model; there is no separate prediction model selector.

After an AI response completes in a task, temporary chat, or project activity conversation, the empty composer may display a gray suggestion. Press **Tab, Right Arrow, or Enter** to accept it as an editable draft. This key press only accepts the suggestion. Review the text, then send it using your normal send shortcut. You can edit, undo, or ignore the suggestion and type your own reply.

Suggestions are hidden when there is a draft, attachment, reference, autocomplete menu, input method composition, running conversation, or pending interaction. The model may return no suggestion. Failed, timed-out, or unavailable predictions do not block normal chat.

Prediction results for the same turn and model configuration are saved locally and reused after refreshing, restarting, or reopening a task without another model request. Empty results, failures, and acceptance are also retained. A new completed turn or changed model configuration allows another prediction. Each task stores only its latest result. Archiving preserves it; successful permanent deletion removes it. Bulk deletion clears results only for tasks confirmed deleted.

While the window is running, switching tasks does not stop prediction generation. Background tasks also generate and cache suggestions after their current turn completes. Returning to a task reuses its result, and hiding its page does not cancel an in-flight prediction. Background predictions consume that conversation model's allowance too. Generation after the window closes is not required, and opening the window does not generate a backlog for every historical task.

Multiple windows share one generation and cached result for the same task, turn, and model configuration, and acceptance is synchronized. Closing a window that is only waiting for the result does not interrupt generation already running in another window.

Predictions use the current conversation model's allowance. For Codex conversations, Wework forks an ephemeral prediction thread inheriting the original history, effective configuration, instructions, and tool definitions, adds a prediction prompt, and requests low reasoning effort. For native Antigravity conversations (Google subscription and macOS App Key, excluding managed catalog models), Wework creates a temporary ACP session fork (`session/fork`) using the active billing profile, aborts fail-closed if any tool call or permission request is emitted, and removes the temporary fork files once finished. The prompt instructs the model not to call tools or perform actions; predictions are not added to the original conversation history. Starting another turn or disabling the feature cancels pending predictions. New conversations without a completed turn do not generate suggestions.

Goals that remain active do not generate suggestions, including interrupted Goals waiting in the queue. Predictions do not resume these Goals to read their history or change their status.

Preserving the original prompt prefix helps reuse the model service's cache, but cache hits and fees depend on the provider. Predictions still make model requests and are not guaranteed to be free or always cheaper than short-context requests. Wework's bundled Codex supports the prediction fork protocol.

While generating, the composer toolbar shows a small “Generating a suggestion…” status. Typing hides it; completion, cancellation, or failure removes it.

Predictions use fresh authentication for the conversation's selected model without saving credentials in task history. Failed or timed-out requests display a message below the composer asking you to check the current model's connection and authentication settings. Normal chat remains available. After fixing the settings and completing another turn, predictions run again. A model returning no suggestion does not show an error.

When a suggestion appears, click “Accept suggestion · Tab” or press Tab, Right Arrow, or Enter to insert it as a draft, then edit and send.

In Wework, `/model` and the model button open the same selector. Suggestions stay hidden while this menu is open and return when it closes, preventing acceptance keys from conflicting with menu navigation.

## Learn my reply style

In **Settings → General → AI assistance**, enabling **Predict next reply** reveals the **Learn my reply style** switch. It is off by default and remains off after upgrading from earlier versions.

When enabled, the local executor captures redacted pairs of predicted suggestions vs. your actual follow-up replies (rolling cap of 300 samples) and periodically distills recurring style habits on the configured cadence (6 / 24 / 72 hours, or custom 1–720 hours; default 6h). Candidate style profiles are evaluated offline on held-out samples with swapped-order blind judging and applied only when verified without regressions. The learned style is appended to the ephemeral prediction turn prompt so the parent conversation's prompt cache prefix stays intact.

You can customize the **Learning model** (defaults to the available default model), **Cadence**, and **Pinned preferences** (never overwritten by distillation), or expand **Style report** to inspect sample breakdown, edit the learned style directly, trigger **Run now**, **Undo**, or **Clear data**. Turning the switch off stops capture, periodic runs, and prompt injection while letting you inspect or clear saved data.
