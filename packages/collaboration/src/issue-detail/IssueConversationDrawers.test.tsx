// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, useState } from "react";
import { setupTestRoot } from '../test/setupTestRoot'
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IssueConversationDrawers } from "./IssueConversationDrawers";

describe("IssueConversationDrawers", () => {
  let originalGetAnimations: typeof Element.prototype.getAnimations | undefined;

  beforeEach(() => {
    originalGetAnimations = Element.prototype.getAnimations;
    Element.prototype.getAnimations = vi.fn(() => []);
  });

  afterEach(() => {
    if (originalGetAnimations)
      Element.prototype.getAnimations = originalGetAnimations;
    else Reflect.deleteProperty(Element.prototype, "getAnimations");
  });

  const view = setupTestRoot('sync')

  it("keeps an outside workspace control clickable while an Issue drawer is mounted", async () => {
    const close = vi.fn();
    const switchWorkspaceTab = vi.fn();
    await view.render(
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
    );
    const outside = view.queryByTestId('outside-task')!;
    const draft = view.queryByTestId('issue-draft')!;
    await act(async () => {
      await vi.waitFor(() => expect(outside.closest("[inert]")).toBeNull());
    });
    await act(async () => outside.click());
    expect(switchWorkspaceTab).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(view.queryByTestId('issue-draft')).toBe(draft);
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
    await view.render(
      <IssueConversationDrawers
        label="Issue detail"
        conversation={null}
        onClose={close}
        onCloseConversation={vi.fn()}
      >
        {requestClose => <button onClick={requestClose}>Close</button>}
      </IssueConversationDrawers>
    );
    Element.prototype.getAnimations = vi.fn(
      () => [animation] as unknown as Animation[],
    );

    await act(async () => view.container.querySelector("button")?.click());

    expect(view.container.querySelector('[data-dismissing="true"]')).not.toBeNull();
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
    await view.render(draw('first-request'))
    Element.prototype.getAnimations = vi.fn(() => [animation] as unknown as Animation[])

    await act(async () => view.container.querySelector('button')?.click())
    const drawer = view.queryByTestId('issue-conversation-drawers')
    expect(drawer?.hasAttribute('inert')).toBe(true)

    await view.render(draw('second-request'))
    expect(drawer?.hasAttribute('inert')).toBe(false)

    await act(async () => {
      animation.playState = 'finished'
      exit.resolve()
    })
    expect(close).not.toHaveBeenCalled()

    await act(async () => view.container.querySelector('button')?.click())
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

    await view.render(<Harness />);
    await act(async () => {
      view.container.querySelector("button")?.click();
      await Promise.resolve();
    });

    expect(close).toHaveBeenCalledTimes(1);

    await act(async () => rerenderParent());
    await act(async () => rerenderParent());

    expect(onCloseIdentities.size).toBeGreaterThanOrEqual(3);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
