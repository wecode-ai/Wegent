import type { UnifiedModel } from "../../models";
import type { RuntimePermissionMode } from "../../runtime-permission";

export function supportedRuntimeCommandApprovals(
  model: UnifiedModel | null | undefined,
) {
  if (model?.runtime?.family !== "acp") return undefined;
  return model.runtime.provider === "antigravity"
    ? (["manual", "automatic"] as const)
    : ([] as const);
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
