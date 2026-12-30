import { describe, expect, it } from "vitest";
import type {
  NormalizedRuntimeMessage,
  RuntimeTranscriptResponse,
} from "./runtime";
import { projectRuntimePaneTranscript, transcriptRangeFromPage } from "./runtime-transcript-page";

const tail: RuntimeTranscriptResponse = {
  runtime: "codex",
  workspacePath: "/workspace",
  messages: [],
  turns: [
    {
      id: "long-turn",
      status: "completed",
      items: [
        { id: "answer", type: "assistant_text", content: "Complete answer" },
      ],
    },
  ],
  hasMoreBefore: true,
  beforeCursor: "older-items",
};

describe("body-independent recovery receipts", () => {
  it("preserves explicit receipts while the user body and older accepted turns are absent", () => {
    const page = projectRuntimePaneTranscript({
      ...tail,
      acceptedClientUserMessageIds: ["long-turn-request", "older-turn-request"],
    });
    expect(page.acceptedClientUserMessageIds).toEqual([
      "long-turn-request",
      "older-turn-request",
    ]);
    expect(page.turns[0].items.map((item) => item.type)).toEqual([
      "assistant_text",
    ]);
    expect(page.messages).toEqual([]);
    expect(page.hasMoreBefore).toBe(true);
  });

  it("distinguishes an explicit empty receipt from a runtime that supplied no receipt", () => {
    expect(projectRuntimePaneTranscript(tail)).not.toHaveProperty(
      "acceptedClientUserMessageIds",
    );
    expect(
      projectRuntimePaneTranscript({
        ...tail,
        acceptedClientUserMessageIds: [],
      }),
    ).toHaveProperty("acceptedClientUserMessageIds", []);
  });
});

describe("external assistant messages", () => {
  it("projects a standalone assistant bubble and places it after its anchor turn", () => {
    const page = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/workspace",
      messages: [],
      turns: [
        {
          id: "turn-1",
          status: "completed",
          items: [
            {
              id: "user-1",
              type: "user_message",
              message: {
                id: "user-1",
                role: "user",
                content: "First question",
                status: "done",
                createdAt: "2026-12-09T01:00:00.000Z",
              },
            },
            {
              id: "answer-1",
              type: "assistant_text",
              content: "First answer",
              createdAt: "2026-12-09T01:00:01.000Z",
            },
          ],
        },
        {
          id: "turn-2",
          status: "completed",
          items: [
            {
              id: "user-2",
              type: "user_message",
              message: {
                id: "user-2",
                role: "user",
                content: "Second question",
                status: "done",
                createdAt: "2026-12-09T01:00:02.000Z",
              },
            },
            {
              id: "answer-2",
              type: "assistant_text",
              content: "Second answer",
              createdAt: "2026-12-09T01:00:03.000Z",
            },
          ],
        },
      ],
      runtimeTurns: [
        { id: "turn-1", status: "done", items: [] },
        {
          id: "assistant-turn:meeting-1",
          status: "done",
          source: {
            source: "assistant_message",
            provider: "meeting",
            title: "Weekly sync",
            url: "https://meeting.example/minute/1",
          },
          items: [
            {
              id: "assistant-message:meeting-1",
              type: "assistant_text",
              content: "Meeting notes are ready",
              createdAt: "2026-12-09T01:00:01.500Z",
            },
          ],
        },
      ],
    });

    expect(page.messages.map((message) => message.content)).toEqual([
      "First question",
      "First answer",
      "Meeting notes are ready",
      "Second question",
      "Second answer",
    ]);
    expect(page.messages[2]).toMatchObject({
      id: "runtime-view:assistant-turn:meeting-1:assistant",
      role: "assistant",
      source: {
        source: "assistant_message",
        provider: "meeting",
      },
    });
  });
});

it.each(["messages", "runtimeTurns"] as const)(
  "normalizes legacy attachment metadata in transcript %s",
  (source) => {
    const documentPath = "C:\\work\\abc.pdf";
    const attachment = {
      file_size: 128,
      status: "ready",
      created_at: "2026-11-05T09:00:00Z",
    } as const;
    const message: NormalizedRuntimeMessage = {
      id: "user-1",
      role: "user",
      content: "See attachments",
      status: "done",
      attachments: [
        {
          ...attachment,
          id: -1,
          filename: "abc.pdf",
          local_path: documentPath,
        },
        {
          ...attachment,
          id: -2,
          filename: "screen.PNG",
          mime_type: null,
          file_extension: null,
        },
        {
          ...attachment,
          id: -3,
          filename: "image",
          mime_type: "image/jpeg",
          file_extension: ".jpeg",
        },
      ],
    };
    const page = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "C:\\work",
      messages: source === "messages" ? [message] : [],
      runtimeTurns:
        source === "runtimeTurns"
          ? [
              {
                id: "turn-1",
                status: "done",
                items: [{ id: "user-1", type: "user_message", message }],
              },
            ]
          : undefined,
    });

    expect(page.messages[0]?.attachments).toMatchObject([
      {
        id: -1,
        mime_type: "application/octet-stream",
        file_extension: ".pdf",
        local_path: documentPath,
      },
      { id: -2, mime_type: "application/octet-stream", file_extension: ".PNG" },
      { id: -3, mime_type: "image/jpeg", file_extension: ".jpeg" },
    ]);
  },
);

it("history ordering references preserve an active native turn and its timing", () => {
  const page = projectRuntimePaneTranscript({
    runtime: "codex",
    workspacePath: "/workspace",
    messages: [],
    turns: [
      {
        id: "active",
        status: "inProgress",
        startedAt: 1780000000000,
        items: [
          { id: "answer", type: "assistant_text", content: "Still generating" },
        ],
      },
    ],
    runtimeTurns: [{ id: "active", orderOnly: true, items: [] }],
  });
  expect(page.turns[0].status).toBe("streaming");
  expect(page.turns[0].startedAt).toBe(1780000000000);
  expect(page.turns[0].items).toHaveLength(1);
});

describe('transcript page coverage', () => {
  it('uses the reported bounds without inspecting message indexes', () => {
    const page = projectRuntimePaneTranscript(tail)
    expect(
      transcriptRangeFromPage({
        ...page,
        rangeStart: 10,
        rangeEnd: 20,
        get messages(): never {
          throw new Error('Messages must not be inspected for an explicitly bounded page')
        },
      })
    ).toEqual([{ start: 10, end: 20 }])
  })

  it('derives bounds from a large legacy page without overflowing the call stack', () => {
    const page = projectRuntimePaneTranscript(tail)
    const message: (typeof page.messages)[number] = {
      id: 'history',
      role: 'user',
      status: 'done',
      content: '',
      createdAt: '',
      runtimeMessageIndex: 10,
    }
    const messages = Array<(typeof page.messages)[number]>(200_000).fill(message)
    messages[0] = { ...message, runtimeMessageIndex: 30 }
    messages[messages.length - 1] = { ...message, runtimeMessageIndex: 2 }
    expect(transcriptRangeFromPage({ ...page, messages })).toEqual([{ start: 2, end: 31 }])
  })
})
