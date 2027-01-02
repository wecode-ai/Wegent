import type { ProjectChatMessage } from "@wegent/chat-core";
import type { RuntimeTaskAddress } from "@wegent/chat-core/runtime";
import type { ExecutionTaskSummary } from "./IssueChatMessage";

type TaskBinding = { device_id: string; task_id: string }

// Binding snapshots are immutable. Preserve the first match for each device and task.
const bindingPositions = new WeakMap<readonly TaskBinding[], Map<string, Map<string, number>>>()

export function issueTaskBinding<T extends TaskBinding>(
  bindings: readonly T[],
  address: Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'>
): T | undefined {
  let devices = bindingPositions.get(bindings)
  if (!devices) {
    devices = new Map()
    for (const [position, binding] of bindings.entries()) {
      const tasks = devices.get(binding.device_id) ?? new Map<string, number>()
      if (!tasks.has(binding.task_id)) tasks.set(binding.task_id, position)
      devices.set(binding.device_id, tasks)
    }
    bindingPositions.set(bindings, devices)
  }
  const position = devices.get(address.deviceId)?.get(address.taskId)
  return position === undefined ? undefined : bindings[position]
}

export function issueTaskSummaryForMessage<
  Binding extends {
    device_id: string;
    task_id: string;
    task_title?: string | null;
  },
>(
  message: ProjectChatMessage,
  bindings: Binding[],
  issueTitle: string,
  onOpen?: (binding: Binding) => void,
  onOpenProjectExecution?: (address: RuntimeTaskAddress) => void,
): ExecutionTaskSummary | undefined {
  const address = message.runtimeAddress;
  if (
    message.sender.type !== "agent" ||
    message.metadata.conversation_only === true
  )
    return;
  const workflowTaskTitle =
    typeof message.metadata.workflow_task_title === "string"
      ? message.metadata.workflow_task_title.trim()
      : "";
  const binding =
    address?.deviceId && address.taskId
      ? issueTaskBinding(bindings, address)
      : undefined;
  const activityType = message.metadata.activity_type;
  const issueId = message.taskId;
  const openProjectExecution =
    onOpenProjectExecution &&
    address?.deviceId &&
    address.taskId &&
    issueId &&
    (activityType === "member_execution" ||
      activityType === "manager_execution")
      ? () =>
          onOpenProjectExecution({
            ...address,
            projectSession: {
              projectId: message.projectId,
              issueId,
            },
          })
      : undefined;
  const taskTitle =
    workflowTaskTitle ||
    binding?.task_title?.trim() ||
    (openProjectExecution && activityType === "manager_execution"
      ? issueTitle.trim()
      : "");
  if (!taskTitle) return;
  return {
    title: taskTitle,
    stageName: null,
    onOpen: binding && onOpen ? () => onOpen(binding) : openProjectExecution,
  };
}
