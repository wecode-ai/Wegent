---
sidebar_position: 999
---

# Copy Issue reply Markdown verification

[中文说明](../../../zh/wework/verification/copy-issue-reply-markdown.md)

This branch adds **Copy Markdown** to completed assistant replies in Wework Issue activity.

## Automated coverage

- Component tests cover raw-Markdown handoff, copied and failed accessible labels, timer expiry, retry, stale completion rejection, and one-row action composition.
- `collaboration-shared-core` covers the real renderer-to-Electron clipboard path. It waits for a persisted assistant reply, clicks **Copy Markdown**, checks **Copied**, reads the native clipboard, and compares it with that reply's persisted Markdown content.
- Navigation and bundled-document contract tests cover the bilingual instructions.

## Required before merge

- [ ] In isolated real Electron with a representative Issue, verify the reply action row visually at desktop and mobile widths. Confirm **Copy Markdown**, **Create child Issue**, and **Reply** share one row without stacking or misalignment.
- [ ] Confirm a successful paste preserves headings, lists, code fences, and links.
- [ ] Simulate or induce clipboard write failure. Confirm **Copy failed** is the accessible name and visible text, remains visible, and a subsequent click retries successfully.
- [ ] Capture final screenshots or a short recording as PR evidence.

The automated E2E proves the normal desktop IPC path. It does not replace the required isolated visual and failure-path verification above.
