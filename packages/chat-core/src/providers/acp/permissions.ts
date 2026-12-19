import type { UnifiedModel } from "../../models";
import type {
  RuntimeCommandApprovalMode,
  RuntimePermissionMode,
} from "../../runtime-permission";

export function supportedRuntimeCommandApprovals(
  model: UnifiedModel | null | undefined,
): readonly RuntimeCommandApprovalMode[] | undefined {
  if (model?.runtime?.family !== "acp") return undefined;
  const approvals = model.config?.supportedCommandApprovals;
  if (Array.isArray(approvals)) {
    return approvals.filter(
      (mode): mode is RuntimeCommandApprovalMode =>
        mode === "manual" || mode === "ai" || mode === "automatic",
    );
  }
  return model.runtime.provider === "antigravity"
    ? (["manual", "ai", "automatic"] as const)
    : ([] as const);
}

export function runtimeCommandApprovalAiHelp(
  model: UnifiedModel | null | undefined,
  translate: (key: string, fallback: string) => string,
): string | undefined {
  if (model?.runtime?.family !== "acp") return undefined;
  return translate(
    "workbench.command_approval_ai_help_acp",
    "由 AI 预审安全命令，高危操作由你确认",
  );
}

export function restrictedRuntimePermissionModes(
  model: UnifiedModel | null | undefined,
): readonly RuntimePermissionMode[] | undefined {
  if (model?.runtime?.family !== "acp") return undefined;
  const modes = model.config?.supportedPermissionModes;
  if (!Array.isArray(modes)) return ["full-access"];
  return modes.filter(
    (mode): mode is RuntimePermissionMode =>
      mode === "full-access" ||
      mode === "workspace-write" ||
      mode === "read-only",
  );
}
