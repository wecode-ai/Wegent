// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IssueConversationDrawers } from "./IssueConversationDrawers";

describe("IssueConversationDrawers", () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalGetAnimations: typeof Element.prototype.getAnimations | undefined;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    originalGetAnimations = Element.prototype.getAnimations;
    Element.prototype.getAnimations = vi.fn(() => []);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    if (originalGetAnimations)
      Element.prototype.getAnimations = originalGetAnimations;
    else Reflect.deleteProperty(Element.prototype, "getAnimations");
  });

  it("keeps an outside workspace control clickable while an Issue drawer is mounted", async () => {
    const close = vi.fn();
    const switchWorkspaceTab = vi.fn();
    await act(async () =>
      root.render(
        <>
          <button data-testid="outside-task" onClick={switchWorkspaceTab}>
            Agents
          </button>
          <IssueConversationDrawers
            label="Issue detail"
            conversation={null}
            onClose={close}
            onCloseConversation={vi.fn()}
          >
            {() => <input data-testid="issue-draft" defaultValue="Draft" />}
          </IssueConversationDrawers>
        </>
      )
    );
    const outside = container.querySelector('[data-testid="outside-task"]')!;
    const draft = container.querySelector('[data-testid="issue-draft"]')!;
    await act(async () => {
      await vi.waitFor(() => expect(outside.closest("[inert]")).toBeNull());
    });
    await act(async () => outside.click());
    expect(switchWorkspaceTab).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="issue-draft"]')).toBe(draft);
  });

  it("keeps the Issue open until its exit animation finishes", async () => {
    const close = vi.fn();
    let finishAnimation!: () => void;
    const animation = {
      playState: "running",
      finished: new Promise<void>((resolve) => {
        finishAnimation = resolve;
      }),
    };
    await act(async () =>
      root.render(
        <IssueConversationDrawers
          label="Issue detail"
          conversation={null}
          onClose={close}
          onCloseConversation={vi.fn()}
        >
          {(requestClose) => <button onClick={requestClose}>Close</button>}
        </IssueConversationDrawers>,
      ),
    );
    Element.prototype.getAnimations = vi.fn(
      () => [animation] as unknown as Animation[],
    );

    await act(async () => container.querySelector("button")?.click());

    expect(container.querySelector('[data-dismissing="true"]')).not.toBeNull();
    expect(close).not.toHaveBeenCalled();

    await act(async () => {
      animation.playState = "finished";
      finishAnimation();
    });

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps the Issue open when a new request arrives during dismissal', async () => {
    const close = vi.fn()
    const exit = Promise.withResolvers<void>()
    const animation = { playState: 'running', finished: exit.promise }
    const draw = (openRequestKey: string) => (
      <IssueConversationDrawers
        label="Issue detail"
        conversation={null}
        openRequestKey={openRequestKey}
        onClose={close}
        onCloseConversation={vi.fn()}
      >
        {requestClose => <button onClick={requestClose}>Close</button>}
      </IssueConversationDrawers>
    )
    await act(async () => root.render(draw('first-request')))
    Element.prototype.getAnimations = vi.fn(() => [animation] as unknown as Animation[])

    await act(async () => container.querySelector('button')?.click())
    const drawer = container.querySelector('[data-testid="issue-conversation-drawers"]')
    expect(drawer?.hasAttribute('inert')).toBe(true)

    await act(async () => root.render(draw('second-request')))
    expect(drawer?.hasAttribute('inert')).toBe(false)

    await act(async () => {
      animation.playState = 'finished'
      exit.resolve()
    })
    expect(close).not.toHaveBeenCalled()

    await act(async () => container.querySelector('button')?.click())
    expect(close).toHaveBeenCalledOnce()
  })

  it("commits a dismiss once when the parent supplies a new onClose on every render", async () => {
    const close = vi.fn();
    const onCloseIdentities = new Set<() => void>();
    let rerenderParent = () => {};

    function Harness() {
      const [, setRender] = useState(0);
      rerenderParent = () => setRender((value) => value + 1);
      const onClose = () => close();
      onCloseIdentities.add(onClose);
      return (
        <IssueConversationDrawers
          label="Issue detail"
          conversation={null}
          onClose={onClose}
          onCloseConversation={vi.fn()}
        >
          {(requestClose) => (
            <button type="button" onClick={requestClose}>
              Close
            </button>
          )}
        </IssueConversationDrawers>
      );
    }

    await act(async () => root.render(<Harness />));
    await act(async () => {
      container.querySelector("button")?.click();
      await Promise.resolve();
    });

    expect(close).toHaveBeenCalledTimes(1);

    await act(async () => rerenderParent());
    await act(async () => rerenderParent());

    expect(onCloseIdentities.size).toBeGreaterThanOrEqual(3);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
