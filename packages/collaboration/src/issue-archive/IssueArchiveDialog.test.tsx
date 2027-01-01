// @vitest-environment jsdom

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act } from "react";
import { setupTestRoot, queryByTestId } from '../test/setupTestRoot'
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CollaborationTranslate } from "../i18n";
import { collaborationTestIds } from "../testIds";
import { IssueArchiveDialog } from "./IssueArchiveDialog";
import { IssueArchiveDrawer } from './IssueArchiveDrawer'

const translate: CollaborationTranslate = (key, fallback, options) => {
  let text = fallback ?? key;
  for (const [name, value] of Object.entries(options ?? {})) {
    text = text.replace(`{{${name}}}`, String(value));
  }
  return text;
};
const originalDialogMethods = Object.getOwnPropertyDescriptors(
  HTMLDialogElement.prototype,
);

describe("IssueArchiveDialog", () => {

  beforeEach(() => {
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = true;
        },
      },
      close: {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = false;
        },
      },
    });
  });

  afterEach(() => {
    for (const method of ["showModal", "close"]) {
      const original = originalDialogMethods[method];
      if (original)
        Object.defineProperty(HTMLDialogElement.prototype, method, original);
      else Reflect.deleteProperty(HTMLDialogElement.prototype, method);
    }
  });

  const view = setupTestRoot('sync')

  async function renderDialog(
    overrides: Partial<Parameters<typeof IssueArchiveDialog>[0]> = {},
  ) {
    const props: Parameters<typeof IssueArchiveDialog>[0] = {
      busy: false,
      error: null,
      hasChildren: false,
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
      title: "整理看板",
      translate,
      ...overrides,
    };
    await view.render(<IssueArchiveDialog {...props} />);
    return props;
  }

  it.each(['Escape', 'click'])(
    'closes the archive drawer with %s and restores focus',
    async action => {
      view.container.tabIndex = -1
      view.container.focus()
      const onClose = vi.fn()
      await view.render(
        <IssueArchiveDrawer
          busyId={null}
          error={null}
          items={[]}
          loading={false}
          nextCursor={null}
          onClose={onClose}
          onLoadMore={vi.fn()}
          onRestore={vi.fn()}
          translate={translate}
        />
      )
      const close = queryByTestId<HTMLButtonElement>(collaborationTestIds.issueArchiveDrawerClose)!
      expect(close).not.toBeNull()
      expect(view.container.contains(close)).toBe(false)
      await act(async () => {
        if (action === 'click') close.click()
        else
          document.activeElement!.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
          )
      })
      expect(onClose).toHaveBeenCalledOnce()
      expect(document.activeElement).toBe(close)
      await view.render(null)
      expect(document.activeElement).toBe(view.container)
    }
  )

  it("explains that a task can be restored from the archive box", async () => {
    await renderDialog();

    const dialog = view.queryByTestId(collaborationTestIds.issueArchiveDialog);
    expect(dialog?.textContent).toContain("整理看板");
    expect(dialog?.textContent).toContain("将从看板中归档");
    expect(dialog?.textContent).toContain("归档箱恢复");
  });

  it("describes subtree and batch archives", async () => {
    await renderDialog({ hasChildren: true });
    expect(view.container.textContent).toContain("及其子任务将从看板中归档");
    expect(view.container.textContent).toContain("正在执行的 AI 运行会被停止");

    await renderDialog({ count: 3 });
    expect(view.container.textContent).toContain("归档所选任务？");
    expect(view.container.textContent).toContain("将归档 3 个任务及其子任务。");
  });

  it("focuses Cancel and restores focus when the confirmation closes", async () => {
    const trigger = view.container;
    trigger.tabIndex = -1;
    trigger.focus();
    await renderDialog();
    expect(document.activeElement).toBe(
      view.queryByTestId(collaborationTestIds.issueArchiveCancel),
    );
    await view.render(null);
    expect(document.activeElement).toBe(trigger);
  });

  it("invokes callbacks and disables actions while busy", async () => {
    const props = await renderDialog();
    const confirm = view.queryByTestId<HTMLButtonElement>(collaborationTestIds.issueArchiveConfirm);
    const cancel = view.queryByTestId<HTMLButtonElement>(collaborationTestIds.issueArchiveCancel);
    await act(async () => {
      confirm?.click();
      cancel?.click();
    });
    expect(props.onConfirm).toHaveBeenCalledTimes(1);
    expect(props.onCancel).toHaveBeenCalledTimes(1);

    await renderDialog({ busy: true, error: "归档失败" });
    expect(
      view.queryByTestId(collaborationTestIds.issueArchiveError)?.textContent,
    ).toBe("归档失败");
    expect(
      view.queryByTestId<HTMLButtonElement>(collaborationTestIds.issueArchiveConfirm)?.disabled,
    ).toBe(true);
  });
});
