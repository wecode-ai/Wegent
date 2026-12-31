import { Clock3, File, Image as ImageIcon, Pencil, Search, SquareTerminal, Wrench } from "lucide-react";
import type { CollaborationTranslate } from "../../i18n";
import type { ToolBlock } from "./types";
import {
  getToolActivityFilePaths,
  getToolActivityKind,
  isWebSearchToolName,
  unwrapShellCommand,
} from "./toolBlockActivity";
import {
  getFileInputPaths,
  getInputField,
  isCommandToolName,
  isFileCreateToolName,
  isFileEditToolName,
  isGuidanceToolName,
  isImageGenerationToolName,
  isImageViewToolName,
  isFileReadToolName,
  isNodeReplToolName,
} from "./toolBlockKinds";
import { basename, truncate } from "./toolBlockText";

function toolState(block: ToolBlock): "done" | "error" | "running" {
  return block.status === "error"
    ? "error"
    : block.status === "done"
      ? "done"
      : "running";
}

function toolLabel(
  translate: CollaborationTranslate,
  key: string,
  options?: Record<string, string | number>,
): string {
  return translate(`conversation.tool_activity.${key}`, undefined, options);
}

export function getBlockLabel(
  block: ToolBlock,
  translate: CollaborationTranslate,
): { icon: React.ReactNode; label: string } {
  const name = block.toolName.toLowerCase();
  const state = toolState(block);
  if (isNodeReplToolName(name)) {
    return {
      icon: <SquareTerminal className="h-4 w-4" strokeWidth={1.5} />,
      label: toolLabel(translate, `javascript_${state}`),
    };
  }
  if (isCommandToolName(name)) {
    const activityKind = getToolActivityKind(block);
    if (activityKind === "file") {
      const paths = getToolActivityFilePaths(block);
      const target =
        paths.length === 1
          ? basename(paths[0])
          : paths.length > 1
            ? toolLabel(translate, "file_count", { count: paths.length })
            : toolLabel(translate, "file_fallback");
      return {
        icon: <File className="h-4 w-4" strokeWidth={1.5} />,
        label: toolLabel(translate, `read_${state}`, { name: target }),
      };
    }
    if (activityKind === "search") {
      return {
        icon: <Search className="h-4 w-4" strokeWidth={1.7} />,
        label: toolLabel(translate, `search_${state}`),
      };
    }
    const command = getInputField(block, "command", "cmd", "commandLine");
    const shortCmd = command
      ? truncate(unwrapShellCommand(command).split("\n")[0], 40)
      : block.toolName;
    return {
      icon: <SquareTerminal className="h-4 w-4" strokeWidth={1.5} />,
      label: toolLabel(translate, `command_${state}`, { name: shortCmd }),
    };
  }
  if (isFileCreateToolName(name)) {
    return {
      icon: <File className="h-4 w-4" strokeWidth={1.5} />,
      label: getFileToolLabel(block, "create", translate),
    };
  }
  if (isFileEditToolName(name)) {
    return {
      icon: <Pencil className="h-4 w-4" strokeWidth={1.5} />,
      label: getFileToolLabel(block, "edit", translate),
    };
  }
  if (isFileReadToolName(name)) {
    return {
      icon: <File className="h-4 w-4" strokeWidth={1.5} />,
      label: getFileToolLabel(block, "read", translate),
    };
  }
  if (isWebSearchToolName(name)) {
    return {
      icon: <Search className="h-4 w-4" strokeWidth={1.7} />,
      label: toolLabel(translate, `web_search_${state}`),
    };
  }
  if (isImageViewToolName(name)) {
    const path = getInputField(block, "path", "file_path", "filePath");
    return {
      icon: <File className="h-4 w-4" strokeWidth={1.5} />,
      label: path
        ? toolLabel(translate, "image_view", { filename: basename(path) })
        : toolLabel(translate, "image_view_fallback"),
    };
  }
  if (isImageGenerationToolName(name)) {
    return {
      icon: <ImageIcon className="h-4 w-4" strokeWidth={1.7} />,
      label: toolLabel(translate, `image_generation_${state}`),
    };
  }
  if (isGuidanceToolName(name)) {
    return {
      icon: <Wrench className="h-4 w-4" strokeWidth={1.5} />,
      label: toolLabel(translate, `guidance_${state}`),
    };
  }
  return getGenericToolLabel(block, translate);
}

function getGenericToolLabel(
  block: ToolBlock,
  translate: CollaborationTranslate,
): { icon: React.ReactNode; label: string } {
  const name = getReadableToolName(block.toolName);
  const state = toolState(block);
  if (name.toLowerCase().includes("wait")) {
    return {
      icon: <Clock3 className="h-4 w-4" strokeWidth={1.7} />,
      label: toolLabel(translate, `wait_${state}`),
    };
  }
  return {
    icon: <Wrench className="h-4 w-4" strokeWidth={1.7} />,
    label: toolLabel(translate, `call_${state}`, { name }),
  };
}

function getReadableToolName(toolName: string): string {
  const normalized = toolName.trim();
  const leaf = normalized.split(/\.|__/).filter(Boolean).at(-1) ?? normalized;
  return leaf.replaceAll("_", " ");
}

function getFileToolLabel(
  block: ToolBlock,
  action: "create" | "edit" | "read",
  translate: CollaborationTranslate,
): string {
  const paths = getFileInputPaths(block);
  const state = toolState(block);
  if (paths.length === 0)
    return toolLabel(translate, `${action}_file_${state}`);
  const name =
    paths.length === 1
      ? basename(paths[0])
      : toolLabel(translate, "file_count", { count: paths.length });
  return toolLabel(translate, `${action}_${state}`, { name });
}
