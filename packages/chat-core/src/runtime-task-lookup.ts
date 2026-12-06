import type {
  RuntimeWorkListResponse,
  RuntimeTaskSummary,
  RuntimeDeviceWorkspace,
} from "./runtime-task-api-types";
import type { RuntimeTaskAddress } from "./runtime";

function findInWorkspaces(
  workspaces: RuntimeDeviceWorkspace[],
  address: RuntimeTaskAddress,
) {
  for (const workspace of workspaces) {
    if (
      workspace.deviceId !== address.deviceId &&
      workspace.remoteHostId !== address.deviceId
    ) {
      continue;
    }
    const task = workspace.tasks.find((item) => item.taskId === address.taskId);
    if (task) return { workspace, task };
  }
  return null;
}

function findRuntimeTaskEntry(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress | null | undefined,
) {
  if (!runtimeWork || !address) return null;
  const chat = findInWorkspaces(runtimeWork.chats, address);
  if (chat) return chat;
  for (const project of runtimeWork.projects) {
    const entry = findInWorkspaces(project.deviceWorkspaces, address);
    if (entry) return entry;
  }
  return null;
}

export function findRuntimeTask(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress | null | undefined,
): RuntimeTaskSummary | null {
  return findRuntimeTaskEntry(runtimeWork, address)?.task ?? null;
}

export function findRuntimeTaskWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress | null | undefined,
): RuntimeDeviceWorkspace | null {
  return findRuntimeTaskEntry(runtimeWork, address)?.workspace ?? null;
}
