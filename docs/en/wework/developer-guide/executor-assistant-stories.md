---
sidebar_position: 82
---

# Assistant executor scenarios

The inventory lists every stand-in desktop scenario and the behavior that requires device-specific evidence. The cloud-device scenario sends through the role chat UI, checks task and thread ownership, and verifies reply ordering and isolation after reopening each device’s conversation. [Per-file review](../../../zh/wework/developer-guide/executor-assistant-stories.md)

The cloud role conversation also exercises follow-up messaging while a real native child is running and retrieval of a fact from a separate source task. The checkpoint verifies the child result and the native search response against the owning executor’s transcript.
