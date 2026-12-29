import type { WorkbenchMessage } from "./runtime-conversation";
import { lastHistoryIndex } from "./runtime-history-pages";

export const PLUGIN_WORKSPACE_RESULT_MARKER = "[WEGENT_PLUGIN_RESULT]";

export interface PluginWorkspaceResult {
  schemaVersion: 1;
  taskId: string;
  relativePath: string;
  name: string;
  displayName: string;
  description: string;
  version: string;
  connectionBundle?: boolean;
  listingType: "plugin" | "skill";
  logo: string;
  sha256: string;
  status: "ready" | "published" | "pending_review";
  pluginId?: number;
  submissionId?: number;
}

function isSafeRelativePath(value: string): boolean {
  if (!value || value.startsWith("/") || value.startsWith("\\")) return false;
  return !value
    .split(/[\\/]+/)
    .some((segment) => !segment || segment === "." || segment === "..");
}

function pluginWorkspaceResult(value: unknown): PluginWorkspaceResult | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<PluginWorkspaceResult>;
  if (
    candidate.schemaVersion !== 1 ||
    typeof candidate.taskId !== "string" ||
    typeof candidate.relativePath !== "string" ||
    !isSafeRelativePath(candidate.relativePath) ||
    typeof candidate.name !== "string" ||
    typeof candidate.displayName !== "string" ||
    typeof candidate.description !== "string" ||
    typeof candidate.version !== "string" ||
    (candidate.connectionBundle !== undefined &&
      typeof candidate.connectionBundle !== "boolean") ||
    (candidate.listingType !== "plugin" && candidate.listingType !== "skill") ||
    typeof candidate.logo !== "string" ||
    typeof candidate.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(candidate.sha256) ||
    !["ready", "published", "pending_review"].includes(candidate.status || "")
  ) {
    return null;
  }
  return candidate as PluginWorkspaceResult;
}

export function parsePluginWorkspaceResults(
  content: string,
): PluginWorkspaceResult[] {
  if (!content.includes(PLUGIN_WORKSPACE_RESULT_MARKER)) return [];
  const results: PluginWorkspaceResult[] = [];
  for (const line of content.split(/\r?\n/)) {
    const markerIndex = line.indexOf(PLUGIN_WORKSPACE_RESULT_MARKER);
    if (markerIndex < 0) continue;
    const payload = line
      .slice(markerIndex + PLUGIN_WORKSPACE_RESULT_MARKER.length)
      .trim();
    try {
      const result = pluginWorkspaceResult(JSON.parse(payload));
      if (result) results.push(result);
    } catch {
      // Invalid model-authored markers remain ordinary text and do not become actions.
    }
  }
  return results;
}

interface TextProjectionOptions {
  preserveTrailingWhitespace?: boolean
}

export function stripPluginWorkspaceResultMarkers(
  content: string,
  options?: TextProjectionOptions
): string {
  if (!content.includes(PLUGIN_WORKSPACE_RESULT_MARKER)) {
    const text = content.replace(/\r\n/g, '\n')
    return options?.preserveTrailingWhitespace ? text : text.trimEnd()
  }
  return projectPluginWorkspaceResultText(content, options).content
}

/** Marker removal and newline normalization retain exact original line spans. */
export function projectPluginWorkspaceResultText(content: string, options?: TextProjectionOptions) {
  const sources: Array<{
    start: number;
    end: number;
    sourceStart: number;
    sourceEnd: number;
  }> = [];
  let sourceOffset = 0;
  let text = "";
  let retainedLines = 0;
  for (const line of content.split(/\r?\n/)) {
    if (!parsePluginWorkspaceResults(line).length) {
      if (retainedLines++) text += "\n";
      const start = text.length;
      text += line;
      if (line.length)
        sources.push({
          start,
          end: text.length,
          sourceStart: sourceOffset,
          sourceEnd: sourceOffset + line.length,
        });
    }
    sourceOffset +=
      line.length + (content[sourceOffset + line.length] === "\r" ? 2 : 1);
  }
  if (!options?.preserveTrailingWhitespace) text = text.trimEnd()
  return {
    content: text,
    sources: sources
      .filter((source) => source.start < text.length)
      .map((source) => ({
        ...source,
        end: Math.min(source.end, text.length),
        sourceEnd:
          source.sourceStart + Math.min(source.end, text.length) - source.start,
      })),
  };
}

export function latestPluginWorkspaceResult(
  messages: WorkbenchMessage[],
  taskId?: string | null,
): PluginWorkspaceResult | null {
  const normalizedTaskId = taskId?.trim() || "";
  let latest: PluginWorkspaceResult | null = null;
  lastHistoryIndex(messages, message => {
    if (
      message.role !== "assistant" ||
      message.status === "streaming" ||
      !message.content.includes(PLUGIN_WORKSPACE_RESULT_MARKER)
    ) return false;
    const results = parsePluginWorkspaceResults(message.content);
    for (
      let resultIndex = results.length - 1;
      resultIndex >= 0;
      resultIndex -= 1
    ) {
      const result = results[resultIndex];
      if (!normalizedTaskId || result.taskId === normalizedTaskId) {
        latest = result;
        return true;
      }
    }
    return false;
  });
  return latest;
}

export function pluginWorkspaceManifestPath(
  workspacePath: string | null | undefined,
  result: PluginWorkspaceResult,
): string {
  const normalizedWorkspace = workspacePath?.replace(/[\\/]+$/, "") || "";
  const manifest = result.connectionBundle ? "package.json" : ".codex-plugin/plugin.json";
  const relativeManifest = `${result.relativePath}/${manifest}`;
  return normalizedWorkspace
    ? `${normalizedWorkspace}/${relativeManifest}`
    : relativeManifest;
}
