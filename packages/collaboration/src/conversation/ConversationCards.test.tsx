// @vitest-environment jsdom
import { stubResizeObserver } from '../test/setupEditorTestRoot'
import { act, useState, type ReactNode } from "react";
import { setupTestRoot, queryByTestId, getByTestId as element } from '../test/setupTestRoot'
import { renderToStaticMarkup } from "react-dom/server";
import { browserMarkdownServices } from '../markdown/MarkdownServices'
import { codeHighlightClient } from '../markdown/codeHighlightClient'
import { highlightCode } from '../markdown/highlightCode'
import { SCROLLBAR_DRAG_POSITION_EVENT } from './conversationScrollWrite'
import { WindowedMarkdownChunk } from "../markdown/WindowedMarkdownChunk";
import {
  createMarkdownWindowingScope,
  MarkdownWindowingContext,
} from "../markdown/MarkdownWindowingScope";
import { describe, expect, it, vi } from "vitest";
import type { TurnFileChangesSummary } from "@wegent/chat-core/runtime";
import { createCollaborationTranslator } from "../i18n";
import { CollaborationTheme } from "../theme";
import { ConversationTranslationProvider } from "./ConversationTranslation";
import { FileChangesCard } from "./FileChangesCard";
import { RequestUserInputCard } from "./RequestUserInputCard";
import { CodexReferenceList } from "./CodexTurnArtifacts";
import { getAssistantReferences } from "./codexReferences";
import { createMessageTextSelectionState } from "./messageTextSelectionState";
import { selectedShareExcerpts } from "../platform/selectedShareExcerpts";
import { TaskIssueShareExcerpts } from "../platform/TaskIssueShareExcerpts";
import { SelectionActionsPopover } from "./SelectionActionsPopover";
import { AssistantErrorCard } from "./AssistantErrorCard";
import { GitAccountConfigurationProvider } from "../controls/GitAccountConfiguration";
import { projectRuntimePaneTranscript } from "@wegent/chat-core/runtime-transcript-page";
import { AssistantMessage } from "./AssistantMessage";
import { getAssistantRenderProjection, getAssistantSearchRegions } from './assistantMessagePresentation'
import { projectConversationSearchRegion } from './conversationSearchProjection'

const view = setupTestRoot();
function render(children: ReactNode, locale: "en" | "zh-CN" = "en") {
  view.renderSync(
    <CollaborationTheme mode="dark">
      <ConversationTranslationProvider translate={createCollaborationTranslator(locale)}>
        {children}
      </ConversationTranslationProvider>
    </CollaborationTheme>
  );
}
const summary: TurnFileChangesSummary = {
  version: 1,
  status: "active",
  artifact_id: "artifact-1",
  device_id: "device-1",
  workspace_path: "/workspace",
  file_count: 1,
  additions: 1,
  deletions: 0,
  files: [
    {
      path: "hello.ts",
      change_type: "created",
      additions: 1,
      deletions: 0,
      binary: false,
    },
  ],
};

describe("shared conversation cards without Electron", () => {
  it('hides and restores a text step as the streamed reply passes its exact content', () => {
    const message = {
      id: 'reply', role: 'assistant' as const, status: 'streaming' as const, createdAt: '',
      content: 'Checking',
      blocks: [{
        type: 'text' as const, id: 'step', subtaskId: 'turn', status: 'done' as const,
        content: 'Checking access', createdAt: 0,
      }],
    }
    const first = getAssistantRenderProjection(message)
    const duplicate = getAssistantRenderProjection({ ...message, content: 'Checking access' }, false, first)
    const final = getAssistantRenderProjection({ ...message, content: 'Checking access now' }, false, duplicate)
    expect([first, duplicate, final].map(view => view.blocks.length)).toEqual([1, 0, 1])
  })

  it('distinguishes unknown duration from a measured zero in restored processing segments', () => {
    const createdAt = Date.UTC(2026, 0, 1)
    const show = (completedAt?: number) => {
      const block = {
        type: 'subagent' as const, id: 'agent', title: 'Research', subtaskId: 1,
        status: 'done' as const, createdAt, completedAt,
      }
      render(
        <AssistantMessage
          message={{
            id: 'segment', role: 'assistant', status: 'done', content: '',
            createdAt: new Date(createdAt).toISOString(), runtimeGuidanceSplitBefore: true,
            blocks: [block], runtimeDisplayItems: [{ type: 'block', id: block.id }],
          }}
          devices={[]}
          imageServices={{ identity: () => '', load: vi.fn(), download: vi.fn() }}
        />
      )
      return element('final-processing-toggle').textContent
    }
    expect(show()).toBe('Processed')
    expect(show(createdAt)).toBe('Worked for 0s')
    expect(show(createdAt + 3300)).toBe('Worked for 3s')
  })

  it('removes one authorization record split across a processing step', () => {
    const before = 'Saved.\n\nconnector_auth_required'
    const after = 'connectorSlug=docs\nSign in to continue.'
    const message = {
      id: 'split',
      role: 'assistant' as const,
      status: 'done' as const,
      createdAt: '',
      content: `${before}\n\n${after}`,
      blocks: [{
        type: 'text' as const, id: 'step', subtaskId: 'turn', status: 'done' as const,
        content: 'Checking access', createdAt: 0,
      }],
      runtimeDisplayItems: [
        { type: 'assistant_text' as const, id: 'first', content: before },
        { type: 'block' as const, id: 'step' },
        { type: 'assistant_text' as const, id: 'last', content: after },
      ],
    }
    const { segments } = getAssistantRenderProjection(message)
    expect(segments.map(item => item.kind === 'content' ? item.content : item.id))
      .toEqual(['Saved.', 'step', 'Sign in to continue.'])
    const regions = getAssistantSearchRegions(message).map(item => projectConversationSearchRegion(item))
    expect(regions.map(item => item.text)).toEqual(['Saved.', 'Checking access', 'Sign in to continue.'])
    expect(regions[2].sources[0].sourceStart).toBe(after.indexOf('Sign in'))
  })

  it('keeps example code and original search offsets when a reply also requests authorization', async ({ onTestFinished }) => {
    // The code block's scroll area observes its viewport in a browser.
    stubResizeObserver()
    const highlight = vi.spyOn(codeHighlightClient, 'highlight').mockImplementation(
      async (code, language) => highlightCode(code, language)
    )
    const copy = vi.spyOn(browserMarkdownServices, 'copyText').mockResolvedValueOnce(undefined)
    onTestFinished(() => {
      copy.mockRestore()
      highlight.mockRestore()
      vi.unstubAllGlobals()
    })
    const example = '```text\nconnector_auth_required connectorSlug=example\n```'
    const record = 'connector_auth_required\npluginKey=gitlab\nconnectorSlug=wework-gitlab-cli-' +
      'a'.repeat(64) + '\ninstance=https://git.example.com'
    const prose = 'Merge request created'
    const content = `${example}\n\n${record}\n${prose}`
    const message = { id: 'mixed', role: 'assistant', status: 'done', createdAt: '', content } as const
    render(<AssistantMessage message={message} devices={[]} imageServices={{} as never} />)
    const body = element('assistant-message-content').textContent
    expect(body).toContain('connectorSlug=example')
    expect(body).toContain(prose)
    expect(body).not.toContain('wework-gitlab-cli-')
    const search = projectConversationSearchRegion(getAssistantSearchRegions(message)[0])
    expect(search.text).not.toContain('git.example.com')
    expect(search.sources.at(-1)?.sourceStart).toBe(content.indexOf(prose))
    await act(async () => element('copy-message-button').click())
    expect(copy).toHaveBeenCalledWith(`${example}\n\n${prose}`)
  })

  it("renders an external assistant message as a standalone assistant bubble", () => {
    const transcript = projectRuntimePaneTranscript({
      runtime: "codex",
      workspacePath: "/workspace",
      messages: [],
      turns: [],
      runtimeTurns: [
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
    render(
      <AssistantMessage
        imageServices={{} as never}
        devices={[]}
        message={transcript.messages[0]}
      />,
    );
    expect(element("assistant-message-content").textContent).toContain(
      "Meeting notes are ready",
    );
  });
  it.each([undefined, "team_tool_permissions_conflict"])(
    "shows team configuration guidance for a tool permission conflict (%s)",
    (code) => {
      render(
        <AssistantErrorCard
          error="Codex native subagents cannot isolate distinct Bot tool grants (member: reviewer-2, field: mcp_servers)"
          errorInfo={code ? { code } : undefined}
          message={{
            id: "team-error",
            role: "assistant",
            content: "",
            status: "failed",
          }}
          onRetry={vi.fn()}
          onSwitchModel={vi.fn()}
        />,
      );
      expect(element("assistant-error-title").textContent).toBe(
        "Team tool permissions cannot be isolated",
      );
      expect(element("assistant-error-description").textContent).toContain(
        "Review the members’ tool settings",
      );
      expect(view.queryByTestId('assistant-error-switch-model-retry')).toBeNull();
      expect(view.queryByTestId('assistant-error-retry')).toBeNull();
      act(() => element("assistant-error-details-toggle").click());
      expect(element("assistant-error-details").textContent).toContain(
        "reviewer-2",
      );
    },
  );

  it("opens the correct Git account from the error card and preserves retry", async () => {
    const openUrl = vi.fn();
    const retry = vi.fn();
    const message = {
      id: "git-error",
      role: "assistant",
      content: "",
    } as Parameters<typeof AssistantErrorCard>[0]["message"];
    render(
      <GitAccountConfigurationProvider
        value={{ baseUrl: "https://cloud.example", openUrl }}
      >
        <AssistantErrorCard
          error='git-access:{"code":"authentication-failed","domain":"git.example:8443","message":"Authentication rejected"}'
          message={message}
          onRetry={retry}
          onSwitchModel={vi.fn()}
        />
      </GitAccountConfigurationProvider>,
    );
    await act(async () => element("assistant-error-configure-git").click());
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(
      "https://cloud.example/settings?tab=integrations&gitDomain=git.example%3A8443#git-accounts",
    );
    expect(element("assistant-error-configure-git").textContent).toContain(
      "Configure Git accounts",
    );
    act(() => element("assistant-error-retry").click());
    expect(retry).toHaveBeenCalledWith(message);
    expect(view.queryByTestId('assistant-error-switch-model-retry')).toBeNull();
  });

  it("shows checkout configuration guidance without raw JSON or a model-switch action", () => {
    const retry = vi.fn();
    const message = {
      id: "turn-git",
      type: "assistant",
      content: "",
    } as Parameters<typeof AssistantErrorCard>[0]["message"];
    render(
      <AssistantErrorCard
        error={
          'git-access:{"code":"credentials-required","domain":"git.example:8443","message":"Configure Git"}'
        }
        errorType="container_error"
        message={message}
        onRetry={retry}
        onSwitchModel={vi.fn()}
      />,
    );
    expect(element("assistant-error-title").textContent).toBe(
      "Git repository access failed",
    );
    expect(element("assistant-error-description").textContent).toContain(
      "git.example:8443",
    );
    expect(element("assistant-error-description").textContent).toContain(
      "Settings → Integrations → Git accounts",
    );
    expect(queryByTestId('assistant-error-details')).toBeNull();
    act(() => element("assistant-error-details-toggle").click());
    expect(element("assistant-error-details").textContent).not.toContain(
      "git-access:",
    );
    expect(queryByTestId('assistant-error-switch-model-retry')).toBeNull();
    act(() => element("assistant-error-retry").click());
    expect(retry).toHaveBeenCalledExactlyOnceWith(message);
  });

  it.each([
    [
      "server_overloaded",
      "connection interrupted",
      "Model service is busy",
      "overloaded",
    ],
    [
      "timeout_error",
      "codex app-server turn made no model or tool progress for 180s; the shared app-server was restarted",
      "Timed out waiting for a response",
      "within 180 seconds",
    ],
    [
      "llm_error",
      "No tool output found for tool call call_1.",
      "The model could not process the conversation history",
      "The new conversation will reference this one",
    ],
  ])(
    "shows localized terminal %s separately from diagnostics",
    (type, error, title, guidance) => {
      const continueInNewConversation = vi.fn();
      render(
        <AssistantErrorCard
          error={error}
          errorType={type}
          onContinueInNewConversation={continueInNewConversation}
          onRetry={vi.fn()}
          onSwitchModel={vi.fn()}
          message={{
            id: "failed",
            role: "assistant",
            content: "",
            status: "failed",
            createdAt: "2026-11-17T09:00:00Z",
          }}
        />,
      );
      expect(element("assistant-error-title").textContent).toBe(title);
      const retry = element("assistant-error-retry");
      const switchModel = element("assistant-error-switch-model-retry");
      expect(retry.textContent).toBe("Retry");
      const recovery = view.queryByTestId<HTMLButtonElement>(
        'assistant-error-continue-in-new-conversation'
      );
      if (type === "llm_error") {
        if (!recovery) throw new Error("Missing new conversation action");
        expect(recovery.textContent).toBe("Continue in a new conversation");
        expect(retry.compareDocumentPosition(switchModel)).toBe(
          Node.DOCUMENT_POSITION_FOLLOWING,
        );
        expect(switchModel.compareDocumentPosition(recovery)).toBe(
          Node.DOCUMENT_POSITION_FOLLOWING,
        );
        act(() => recovery.click());
        expect(continueInNewConversation).toHaveBeenCalledOnce();
      } else {
        expect(recovery).toBeNull();
        expect(switchModel.compareDocumentPosition(retry)).toBe(
          Node.DOCUMENT_POSITION_FOLLOWING,
        );
      }
      expect(queryByTestId('assistant-error-details')).toBeNull();
      expect(element("assistant-error-description").textContent).toContain(
        guidance,
      );
      act(() => element("assistant-error-details-toggle").click());
      expect(element("assistant-error-details").textContent).toBe(error);
    },
  );

  it.each([
    ["en", "Timed out waiting for a response", "within 180 seconds"],
    ["zh-CN", "等待响应超时", "180 秒内未收到模型或工具进展"],
  ] as const)(
    "keeps watchdog diagnostics behind details in %s",
    (locale, title, description) => {
      const error =
        "codex app-server turn made no model or tool progress for 180s; the shared app-server was restarted";
      render(
        <AssistantErrorCard
          error={error}
          message={{
            id: "watchdog",
            role: "assistant",
            content: "",
            status: "failed",
          }}
        />,
        locale,
      );
      expect(element("assistant-error-title").textContent).toBe(title);
      expect(element("assistant-error-description").textContent).toContain(
        description,
      );
      expect(view.container.textContent).not.toContain("app-server");
      expect(
        element("assistant-error-details-toggle").getAttribute("aria-expanded"),
      ).toBe("false");
      act(() => element("assistant-error-details-toggle").click());
      expect(element("assistant-error-details").textContent).toBe(error);
      act(() => element("assistant-error-details-toggle").click());
      expect(view.queryByTestId('assistant-error-details')).toBeNull();
    },
  );

  it("keeps revert confirmation themed and calls the host only after confirmation", async () => {
    const revert = vi
      .fn()
      .mockResolvedValue({ ...summary, status: "reverted" });
    render(
      <FileChangesCard
        subtaskId="turn-1"
        summary={summary}
        deviceOnline
        onLoadDiff={vi.fn()}
        onRevert={revert}
      />,
    );
    expect(element("file-changes-card").textContent).toContain(
      "Created hello.ts",
    );
    act(() => element("revert-file-changes-button").click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(view.container.contains(dialog)).toBe(false);
    expect(
      dialog.closest<HTMLElement>(".collaboration-theme")?.dataset.theme,
    ).toBe("dark");
    expect(revert).not.toHaveBeenCalled();
    await act(async () =>
      element("confirm-revert-file-changes-button").click(),
    );
    expect(revert).toHaveBeenCalledExactlyOnceWith("turn-1", summary);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('submits multiple choices together after toggling individual options', async () => {
    const submit = vi.fn().mockResolvedValue(true)
    render(
      <RequestUserInputCard
        payload={{
          delivery: 'async',
          itemId: 'call_1',
          interactionScope: 'turn',
          questions: [{
            id: 'colors', question: 'Colors?', multi_select: true,
            options: [{ label: 'Red' }, { label: 'Blue' }, { label: 'Green' }],
          }],
        }}
        onSubmit={submit}
      />
    )
    for (const i of [0, 1, 0, 2]) {
      await act(async () => element(`request-user-input-option-colors-${i}`).click())
    }
    expect(submit).not.toHaveBeenCalled()
    await act(async () => element('request-user-input-submit-button').click())
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      delivery: 'async', itemId: 'call_1', interactionScope: 'turn',
      answers: { colors: { answers: ['Blue', 'Green'] } },
    })
  })

  it("preserves runtime request identity and selected answers", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    render(
      <RequestUserInputCard
        payload={{
          request_id: 7,
          item_id: "item-9",
          questions: [
            {
              id: "scope",
              question: "Which scope?",
              options: [{ label: "Local" }, { label: "Project" }],
            },
          ],
        }}
        onSubmit={submit}
      />,
    );
    await act(async () => element("request-user-input-option-scope-1").click());
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      requestId: 7,
      itemId: "item-9",
      answers: { scope: { answers: ["Project"] } },
    });
  });

  it.each([
    "/workspace/notes.md",
    String.raw`/workspace/report\2026.md`,
    String.raw`C:\workspace\notes.md`,
    String.raw`docs\notes.md`,
  ])("opens reference %s at its original file and line range", (path) => {
    const openFile = vi.fn();
    render(
      <CodexReferenceList
        references={[{ path, lineStart: 5, lineEnd: 8 }]}
        onOpenFile={openFile}
      />,
    );
    act(() => element("codex-reference-card").click());
    expect(openFile).toHaveBeenCalledExactlyOnceWith(path, {
      lineStart: 5,
      lineEnd: 8,
    });
    expect(element("codex-reference-kind-label").textContent).toBe(
      "Document · MD",
    );
    expect(
      element("codex-reference-card").querySelector(".font-semibold")
        ?.textContent,
    ).toBe(
      path === String.raw`/workspace/report\2026.md`
        ? String.raw`report\2026.md`
        : "notes.md",
    );
  });

  it.each([
    [String.raw`/workspace/report\2026.md`, String.raw`report\2026.md`],
    [String.raw`C:\workspace\notes.md`, String.raw`docs\..\notes.md`],
  ])("merges absolute and relative references for %s", (absolute, relative) => {
    for (const paths of [
      [absolute, relative],
      [relative, absolute],
    ]) {
      const references = getAssistantReferences(
        paths.map((path) => ({ path })),
        "",
      );
      expect(references).toHaveLength(1);
      expect(references[0].path).toBe(absolute);
    }
  });

  it("captures the selected occurrence and its source message instead of matching the first occurrence", () => {
    view.container.innerHTML = '<article data-message-id="source"><div data-message-selectable-text>repeat then repeat</div></article>';
    const body = view.container.querySelector('[data-message-selectable-text]')!;
    const range = document.createRange();
    range.setStart(body.firstChild!, 12);
    range.setEnd(body.firstChild!, 18);
    range.getBoundingClientRect = () => new DOMRect(100, 100, 40, 20);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const state = createMessageTextSelectionState("conversation", false, true);
    const detach = state.attach(view.container);
    try {
      state.update();
      expect(state.getSnapshot().textSelection).toMatchObject({
        text: "repeat", messageId: "source", content: "repeat then repeat", start: 12,
      });
    } finally {
      selection.removeAllRanges();
      detach();
    }
  });

  it('forwards only the selected prose of one message and keeps tool output out', () => {
    view.container.innerHTML = `<article data-message-id="first">
      <section><div data-message-selectable-text>before <strong>one</strong></div>
      <div>tool output</div><div data-message-selectable-text>two after</div></section>
      <div data-message-id="nested"><div data-message-selectable-text>nested reply</div></div>
      <div data-message-selectable-text>final answer</div>
    </article><article data-message-id="next"><div data-message-selectable-text>other</div></article>`
    const [first, last, , answer, other] = view.container.querySelectorAll('[data-message-selectable-text]')
    const range = document.createRange()
    range.selectNodeContents(first.querySelector('strong')!)
    range.getBoundingClientRect = () => new DOMRect(100, 100, 40, 20)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const state = createMessageTextSelectionState('side', false, true, 'text')
    const detach = state.attach(view.container)
    try {
      state.update()
      expect(state.getSnapshot().textSelection?.text).toBe('one')
      range.setEnd(last.firstChild!, 3)
      state.update()
      expect(state.getSnapshot().textSelection?.text).toBe('one\n\ntwo')
      expect(state.getSnapshot().textSelection).not.toHaveProperty('content')
      range.getBoundingClientRect = () => new DOMRect(100, 200, 40, 20)
      state.reposition()
      expect(state.getSnapshot().textSelection).toMatchObject({ text: 'one\n\ntwo', top: 192 })
      range.setEnd(answer.firstChild!, 5)
      state.update()
      expect(state.getSnapshot().textSelection?.text).toBe('one\n\ntwo after\n\nfinal')
      range.setEnd(other.firstChild!, 5)
      state.update()
      expect(state.getSnapshot().textSelection).toBeNull()
    } finally {
      selection.removeAllRanges()
      detach()
    }
  })

  it('copies the live range across messages without claiming editor or cleared selections', () => {
    view.container.innerHTML = '<article>first</article><article>second</article><textarea></textarea>'
    const [first, second] = view.container.querySelectorAll('article')
    const selection = document.getSelection()!
    const state = createMessageTextSelectionState('conversation', false, true)
    const detach = state.attach(view.container)
    document.addEventListener('copy', state.copy)
    const setData = vi.fn()
    function copy(target: EventTarget) {
      const event = new Event('copy', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { setData } })
      target.dispatchEvent(event)
      return event.defaultPrevented
    }
    try {
      selection.setBaseAndExtent(first.firstChild!, 3, second.firstChild!, 3)
      expect(copy(document)).toBe(true)
      expect(setData).toHaveBeenCalledWith('text/plain', selection.toString())
      expect(copy(view.container.querySelector('textarea')!)).toBe(false)
      selection.removeAllRanges()
      expect(copy(document)).toBe(false)
      expect(setData).toHaveBeenCalledOnce()
    } finally {
      document.removeEventListener('copy', state.copy)
      selection.removeAllRanges()
      detach()
    }
  })

  it("extracts code selection without code toolbar text or embedded theme CSS", () => {
    view.container.innerHTML = '<article data-message-id="code-source"><div data-message-selectable-text><p>The path is:</p><div data-testid="markdown-code-block"><div><span data-testid="markdown-code-block-language">plaintext</span><button>Copy code</button></div><style data-pierre-code-theme>.pierre-code-block { color: red }</style><pre><code><span>/Users</span><span>/axb/work</span></code></pre></div></div></article>';
    const code = view.container.querySelector('code')!;
    const range = document.createRange();
    range.setStart(code.lastChild!.firstChild!, 0);
    range.setEnd(code.lastChild!.firstChild!, 9);
    range.getBoundingClientRect = () => new DOMRect(100, 100, 40, 20);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const state = createMessageTextSelectionState("conversation", false, true);
    const detach = state.attach(view.container);
    try {
      state.update();
      const captured = state.getSnapshot().textSelection!;
      expect(captured.content).toBe("The path is:\n/Users/axb/work");
      expect(captured.text).toBe("/axb/work");
      expect(captured.content.slice(captured.start, captured.start + captured.text.length)).toBe("/axb/work");
      expect(captured.content).not.toMatch(/pierre|plaintext|Copy code|color/);
    } finally {
      selection.removeAllRanges();
      detach();
    }
  });

  it("keeps selections before newly loaded successors using native transcript positions", () => {
    const excerpt = (id: string, position: number) => ({ id, role: "assistant" as const, content: id, order: [position, 0] as [number, number] });
    const source = excerpt("source", 2);
    const selection = { excerpt: source, start: 0, end: 3, followingMessageIds: ["last"] };
    expect(selectedShareExcerpts([excerpt("first", 1), excerpt("later-loaded", 3), excerpt("last", 4)], selection).map(value => value.id)).toEqual(["first", "source", "later-loaded", "last"]);
    expect(selectedShareExcerpts([excerpt("first", 1), source, excerpt("last", 4)], selection).map(value => value.id)).toEqual(["first", "source", "last"]);
  });

  it("captures all prose segments of one message and retains hard breaks", () => {
    view.container.innerHTML = '<article data-message-id="segments"><div data-message-selectable-text><p>alpha<br>beta</p></div><button>Tool details</button><div data-message-selectable-text><p>gamma beta</p></div></article>';
    const body = view.container.querySelectorAll('[data-message-selectable-text]')[1];
    const range = document.createRange();
    range.setStart(body.firstChild!.firstChild!, 6);
    range.setEnd(body.firstChild!.firstChild!, 10);
    range.getBoundingClientRect = () => new DOMRect(100, 100, 40, 20);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const state = createMessageTextSelectionState("conversation", false, true);
    const detach = state.attach(view.container);
    try {
      state.update();
      expect(state.getSnapshot().textSelection).toMatchObject({ text: "beta", content: "alpha\nbeta\n\ngamma beta", start: 18 });
      range.setStart(view.container.querySelector('[data-message-selectable-text]')!.firstChild!.firstChild!, 0);
      state.update();
      expect(state.getSnapshot().textSelection?.text).toBe("alpha\nbeta\n\ngamma beta");
    } finally {
      selection.removeAllRanges();
      detach();
    }
  });

  it("retains offscreen Markdown placeholder prose around the selected chunk", () => {
    vi.stubGlobal("IntersectionObserver", class {});
    try {
      view.container.innerHTML = renderToStaticMarkup(
        <article data-message-id="windowed"><div data-message-selectable-text>
          <WindowedMarkdownChunk chunkIndex={0} content="Before selection" eager={false}><p>Before selection</p></WindowedMarkdownChunk>
          <p data-selected>Selected prose</p>
          <WindowedMarkdownChunk chunkIndex={2} content="After selection" eager={false}><p>After selection</p></WindowedMarkdownChunk>
        </div></article>
      );
      expect(view.container.querySelectorAll('[data-markdown-window-placeholder]')).toHaveLength(2);
      const range = document.createRange();
      range.selectNodeContents(view.container.querySelector('[data-selected]')!);
      range.getBoundingClientRect = () => new DOMRect(100, 100, 40, 20);
      document.getSelection()!.addRange(range);
      const state = createMessageTextSelectionState("conversation", false, true);
      const detach = state.attach(view.container);
      state.update();
      const capture = state.getSnapshot().textSelection!;
      expect(capture.content).toContain("Before selection");
      expect(capture.content).toContain("After selection");
      expect(capture.content.slice(capture.start, capture.start + capture.text.length)).toBe("Selected prose");
      detach();
    } finally {
      document.getSelection()!.removeAllRanges();
      vi.unstubAllGlobals();
    }
  });

  it("certifies a retained Markdown placeholder only for its measured row width and scope", () => {
    let width = 640;
    let top = 0;
    const intersections: IntersectionObserverCallback[] = [];
    const resizes: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersections.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resizes.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return this === view.container
          ? new DOMRect(0, 0, width, 600)
          : new DOMRect(0, top, width, 200);
      },
    );
    const scrollRef = { current: view.container };
    const firstLayout = vi.fn();
    const secondLayout = vi.fn();
    const first = createMarkdownWindowingScope(scrollRef, firstLayout);
    const second = createMarkdownWindowingScope(scrollRef, secondLayout);
    const mount = (
      scope: ReturnType<typeof createMarkdownWindowingScope>,
      content = 'Measured prose'
    ) =>
      view.renderSync(
        <MarkdownWindowingContext.Provider value={scope}>
          <div data-message-row>
            <WindowedMarkdownChunk chunkIndex={0} content={content} eager={false}>
              <p>{content}</p>
            </WindowedMarkdownChunk>
          </div>
        </MarkdownWindowingContext.Provider>
      );
    const placeholder = () =>
      view.container.querySelector<HTMLElement>(
        "[data-markdown-window-placeholder]",
      );
    const move = (nextTop: number) => {
      top = nextTop;
      act(() =>
        intersections.at(-1)!(
          [{} as IntersectionObserverEntry],
          {} as IntersectionObserver,
        ),
      );
    };
    const resize = (nextWidth: number) => {
      width = nextWidth;
      act(() => resizes.at(-1)!([], {} as ResizeObserver));
    };
    try {
      mount(first);
      expect(placeholder()).toBeNull();
      const chunk = view.container.querySelector("[data-markdown-window-chunk]")!;
      expect(firstLayout.mock.calls.filter(([, materialized]) => materialized)).toEqual([
        [chunk, true],
      ]);
      // The chunk ends 935px above this 600px viewport.
      move(-1135);
      expect(placeholder()?.dataset.markdownPlaceholderRowWidth).toBe("640");
      resize(320);
      expect(placeholder()?.dataset.markdownPlaceholderRowWidth).toBe("640");
      resize(640);
      mount(second);
      // The old rendered height still exists, but it belongs to the previous scope.
      expect(
        placeholder()?.dataset.markdownPlaceholderRowWidth,
      ).toBeUndefined();
      move(0);
      expect(placeholder()).toBeNull();
      expect(secondLayout.mock.calls.filter(([, materialized]) => materialized)).toEqual([
        [chunk, true],
      ]);
      secondLayout.mockClear();
      mount(second, "Updated prose");
      expect(secondLayout).toHaveBeenCalledExactlyOnceWith(chunk, false);
      for (const type of [SCROLLBAR_DRAG_POSITION_EVENT, 'scroll']) {
        move(3000)
        expect(placeholder()?.dataset.markdownPlaceholderRowWidth).toBe('640')
        top = 0
        act(() => {
          view.container.dispatchEvent(new Event(type))
        })
        expect(placeholder()).toBeNull()
      }
    } finally {
      view.renderSync(null);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("shows the full selected message, highlights the exact occurrence and retains other messages", () => {
    const source = { id: "source", role: "assistant" as const, content: "repeat then repeat" };
    const other = { id: "other", role: "user" as const, content: "Another message" };
    const last = { id: "last", role: "assistant" as const, content: "Last message" };
    function SharePreview() {
      const [selected, setSelected] = useState([source.id]);
      const [whole, setWhole] = useState(false);
      return <TaskIssueShareExcerpts
        excerpts={[other, last]}
        firstAvailable
        selection={{ excerpt: source, start: 12, end: 18, followingMessageIds: [last.id] }}
        selected={selected}
        onSelect={setSelected}
        shareWholeMessage={whole}
        onShareWholeMessage={setWhole}
        renderShareContent={(messages, actions) => <>{actions}{messages}</>}
      />;
    }
    render(<SharePreview />);
    const highlight = element("task-issue-share-highlight");
    expect(highlight.textContent).toBe("repeat");
    expect(highlight.previousSibling?.textContent).toBe("repeat then ");
    expect(highlight.parentElement?.textContent).toBe(source.content);
    const rows = Array.from(document.querySelectorAll('[data-testid="task-issue-share-excerpt"]'));
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.textContent)).toEqual([expect.stringContaining(other.content), expect.stringContaining(source.content), expect.stringContaining(last.content)]);
    expect(rows[1].getAttribute("aria-pressed")).toBe("mixed");
    expect(element("task-issue-share-excerpt-partial")).toBeTruthy();
    const selectAll = element("task-issue-share-select-all");
    act(() => selectAll.click());
    expect(selectAll.getAttribute("aria-pressed")).toBe("true");
    expect(rows[1].getAttribute("aria-pressed")).toBe("mixed");
    expect(element("task-issue-share-highlight").textContent).toBe("repeat");
    act(() => selectAll.click());
    expect(rows[1].getAttribute("aria-pressed")).toBe("false");
    act(() => (rows[1] as HTMLElement).click());
    act(() => (rows[1] as HTMLElement).click());
    expect(rows[1].getAttribute("aria-pressed")).toBe("false");
    act(() => (rows[1] as HTMLElement).click());
    expect(rows[1].getAttribute("aria-pressed")).toBe("mixed");
    act(() => (rows[0] as HTMLElement).click());
    expect(rows[0].getAttribute("aria-pressed")).toBe("true");
    act(() => element("task-issue-share-whole-message").click());
    expect(element("task-issue-share-whole-message").getAttribute("aria-pressed")).toBe("true");
    expect(element("task-issue-share-whole-message").getAttribute("aria-label")).toBe("Share selected text only");
    expect(element("task-issue-share-highlight").textContent).toBe(source.content);
    act(() => element("task-issue-share-whole-message").click());
    expect(element("task-issue-share-whole-message").getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps selection actions themed, localized and bound to real callbacks", async () => {
    const copy = vi
      .spyOn(browserMarkdownServices, 'copyText')
      .mockRejectedValueOnce(new Error('denied'))
      .mockResolvedValueOnce(undefined)
    const add = vi.fn();
    const share = vi.fn();
    render(
      <SelectionActionsPopover
        position={{ left: 50, top: 80 }}
        selectedText={'  selected\ntext'}
        onAddToConversation={add}
        onShareAsIssue={share}
      />,
    );
    const popup = element("message-selection-actions");
    try {
      const button = element('copy-selection-button')
      await act(async () => button.click())
      expect(button.textContent).toContain('Copy failed')
      await act(async () => button.click())
      expect(copy).toHaveBeenCalledWith('  selected\ntext')
      expect(button.textContent).toBe('Copied')
    } finally {
      copy.mockRestore()
    }
    expect(popup.dataset.theme).toBe("dark");
    expect(popup.style.left).toBe("50px");
    expect(view.container.contains(popup)).toBe(false);
    expect(queryByTestId('ask-selection-in-sidebar-button')).toBeNull();
    act(() => element("add-selection-to-conversation-button").click());
    expect(add).toHaveBeenCalledOnce();
    act(() => element("share-selection-as-issue-button").click());
    expect(share).toHaveBeenCalledOnce();
    expect(popup.textContent).toContain("Share with others");
    expect(popup.textContent).toContain("Add to conversation");
  });
});

it.each([undefined, "assistant_message"])(
  "renders notification line breaks for source=%s",
  (source) => {
    render(
      <AssistantMessage
        message={{
          id: "notification",
          role: "assistant",
          status: "done",
          createdAt: "",
          source: source ? { source } : undefined,
          content:
            "会议纪要\n负责人：小林\n[查看细节](https://example.com/minutes)",
        }}
        devices={[]}
        imageServices={{
          identity: (attachment) => attachment.filename,
          load: vi.fn(),
          download: vi.fn(),
        }}
      />,
    );
    const body = view.queryByTestId('assistant-message-content')!;
    expect(body.querySelectorAll("br")).toHaveLength(source ? 2 : 0);
    expect(body.querySelector("a")?.getAttribute("href")).toBe(
      "https://example.com/minutes",
    );
  },
);
