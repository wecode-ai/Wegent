// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import type { SharedWorkspaceApi } from "../ports/SharedWorkspaceApi";
import { createSharedIssueDetailPort } from "./createSharedIssueDetailPort";
import { issueCreationAssignment } from "./IssueDetailDraft";

describe("createSharedIssueDetailPort", () => {
  it("preserves Issue ownership context for preview, download, and removal", async () => {
    const blob = new Blob(["demo"]);
    const attachments = {
      read: vi.fn().mockResolvedValue(blob),
      download: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const api = {
      deliveries: {},
      issues: {},
      attachments,
      collaborators: {},
      taskBindings: {},
      members: {},
      agents: {},
    } as unknown as Parameters<typeof createSharedIssueDetailPort>[0];
    const context = { projectId: "project-1", issueId: "DEMO-1" };
    const port = createSharedIssueDetailPort(api, vi.fn(), undefined, context);

    await expect(port.attachments.read("attachment-1")).resolves.toBe(blob);
    await port.attachments.download("attachment-1", "demo.html");
    await port.attachments.remove("attachment-1");

    expect(attachments.read).toHaveBeenCalledWith("attachment-1", context);
    expect(attachments.download).toHaveBeenCalledWith(
      "attachment-1",
      "demo.html",
      context,
    );
    expect(attachments.remove).toHaveBeenCalledWith("attachment-1", context);
  });

  it('shares one delivery read only within a viewer and retries a failed read', async () => {
    const original = new Blob(['first version'])
    const replacement = new Blob(['updated version'])
    const readDeliveryFile = vi
      .fn()
      .mockResolvedValueOnce(original)
      .mockRejectedValueOnce(new Error('access revoked'))
      .mockResolvedValueOnce(replacement)
    const api = {
      files: { readDeliveryFile },
      deliveries: {},
      issues: {},
      attachments: {},
      collaborators: {},
      taskBindings: {},
      members: {},
      agents: {},
    } as unknown as Parameters<typeof createSharedIssueDetailPort>[0]
    const saved: Blob[] = []
    const port = createSharedIssueDetailPort(api, async blob => {
      saved.push(blob)
    })

    const first = port.deliveries.openFile!('delivery-file', 'result.csv')
    const [displayed] = await Promise.all([first.loadFile(), first.download()])
    expect(displayed).toBe(original)
    expect(saved[0]).toBe(original)

    const reopened = port.deliveries.openFile!('delivery-file', 'result.csv')
    await expect(reopened.download()).rejects.toThrow('access revoked')
    expect(saved).toHaveLength(1)
    await reopened.download()
    expect(saved[1]).toBe(replacement)
  })

  it("loads all source pages through the injected host transcript reader", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        messages: [{ id: "new" }],
        hasMoreBefore: true,
        beforeCursor: "older",
      })
      .mockResolvedValueOnce({
        messages: [{ id: "old" }],
        hasMoreBefore: false,
      });
    const api = {
      deliveries: {},
      issues: {},
      attachments: {},
      collaborators: {},
      taskBindings: {},
      members: {},
      agents: {},
    } as unknown as Parameters<typeof createSharedIssueDetailPort>[0];
    const port = createSharedIssueDetailPort(api, vi.fn(), read);
    const detail = {
      source_task_snapshot: { device_id: "device-1", task_id: "task-1" },
    } as Parameters<NonNullable<typeof port.deliveries.loadSourceMessages>>[0];
    await expect(port.deliveries.loadSourceMessages!(detail)).resolves.toEqual([
      { id: "old" },
      { id: "new" },
    ]);
    expect(read).toHaveBeenLastCalledWith({
      deviceId: "device-1",
      taskId: "task-1",
      beforeCursor: "older",
      includeFullContent: true,
    });
  });
  it("owns the single cloud-to-detail mapping and delegates host file saving", async () => {
    const create = vi.fn().mockResolvedValue({ id: "issue-1" });
    const update = vi.fn().mockResolvedValue({ id: "issue-1" });
    const listBindings = vi.fn().mockResolvedValue([
      {
        id: 2,
        projectId: "project-1",
        issueId: "issue-1",
        taskUserId: 3,
        deviceId: "device-1",
        taskId: "task-1",
        taskTitle: "Task",
        backendTaskId: 4,
        bindingType: "user",
        humanAssignmentId: "human-1",
        dispatchId: "dispatch-1",
        linkedAt: "2026-09-10T00:00:00Z",
      },
    ]);
    const read = vi.fn().mockResolvedValue(new Blob(["result"]));
    const saveFile = vi.fn().mockResolvedValue(undefined);
    const api = {
      issues: {
        get: vi.fn(),
        create,
        update,
        assign: vi.fn(),
      },
      attachments: {
        list: vi.fn(),
        upload: vi.fn(),
        read,
        remove: vi.fn(),
      },
      collaborators: {
        list: vi.fn().mockResolvedValue([
          {
            id: "collaborator-1",
            issueId: "issue-1",
            userId: 5,
            userName: "User",
            email: null,
            source: "manual",
            addedByUserId: 1,
            createdAt: "2026-09-10T00:00:00Z",
          },
        ]),
        add: vi.fn(),
        remove: vi.fn(),
      },
      taskBindings: { list: listBindings },
      members: { list: vi.fn() },
      agents: { list: vi.fn() },
      deliveries: {
        list: vi.fn().mockResolvedValue([
          {
            id: "delivery-1",
            issueId: "issue-1",
            createdByUserId: 8,
            markdown: "# Notes",
            chat: { messages: [{ role: "assistant", content: "Result" }] },
            status: "delivered",
            assets: [
              {
                id: "asset-1",
                kind: "file",
                displayName: "result.txt",
                relativePath: "result.txt",
                contentType: "text/plain",
                sizeBytes: 6,
                sha256: "abc",
              },
            ],
            fulfillments: [],
            createdAt: "2026-09-10T00:00:00Z",
            deliveredAt: "2026-09-10T00:01:00Z",
          },
        ]),
        get: vi.fn(),
      },
    } as unknown as SharedWorkspaceApi;

    const port = createSharedIssueDetailPort(api, saveFile);

    await port.issues.create("project-1", {
      title: "Human-owned Issue",
      assignee_user_id: 7,
      notify_assignee: false,
    });
    expect(create).toHaveBeenCalledWith("project-1", {
      title: "Human-owned Issue",
      assigneeUserId: 7,
      notifyAssignee: false,
    });
    for (const target of ["agent:worker", "group:squad"] as const) {
      await port.issues.create("project-1", {
        title: "Choose a runner",
        ...issueCreationAssignment(target, "project-1", true),
      });
      expect(create).toHaveBeenLastCalledWith("project-1", {
        title: "Choose a runner",
        assignmentPending: true,
      });
    }

    await port.issues.update("issue-1", {
      version: 7,
      parent_id: "parent-1",
      start_at: "2026-09-10",
      due_at: "2026-09-12",
    });
    expect(update).toHaveBeenCalledWith("issue-1", {
      version: 7,
      parentId: "parent-1",
      startAt: "2026-09-10",
      dueAt: "2026-09-12",
    });

    await expect(
      port.taskBindings.list("issue-1", "project-1"),
    ).resolves.toEqual([
      expect.objectContaining({
        cloud_project_id: "project-1",
        loop_item_id: "issue-1",
        device_id: "device-1",
        task_id: "task-1",
        binding_type: "user",
        human_assignment_id: "human-1",
        dispatch_id: "dispatch-1",
      }),
    ]);
    await expect(port.collaborators.list("issue-1")).resolves.toEqual([
      expect.objectContaining({
        loop_item_id: "issue-1",
        user_id: 5,
        user_name: "User",
      }),
    ]);
    await expect(port.deliveries.list("issue-1")).resolves.toEqual([
      expect.objectContaining({
        loop_item_id: "issue-1",
        created_by_user_id: 8,
        markdown: "# Notes",
        chat: { messages: [{ role: "assistant", content: "Result" }] },
        assets: [
          expect.objectContaining({
            display_name: "result.txt",
            size_bytes: 6,
          }),
        ],
      }),
    ]);

    await port.attachments.download("attachment-1", "result.txt");
    expect(read).toHaveBeenCalledWith("attachment-1");
    expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), "result.txt");
  });
});
