const CODEX_UI_DIRECTIVE_NAMES = [
  "archive-thread",
  "automation-citation",
  "code-comment",
  "created-thread",
  "github-details",
  "git-commit",
  "git-create-branch",
  "git-create-pr",
  "git-push",
  "git-stage",
  "inbox-item",
  "pr-auto-fix-progress",
];

const CODE_FENCE_PATTERN = /^\s*(```|~~~)/;
const CODEX_UI_DIRECTIVE_LINE_PATTERN = new RegExp(
  `^\\s*::(?::)?(?:${CODEX_UI_DIRECTIVE_NAMES.join("|")})(?:\\b|\\{).*`,
);
const CODEX_INLINE_VISUALIZATION_PATTERN =
  /^\s*::codex-inline-vis\{\s*file=(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\s*\}\s*$/;
const VISUALIZE_CONTENT_REFERENCE_PATTERN = /^\s*visualize(\{.*\})\s*$/;

export type CodexInlineVisualizationPart =
  | { kind: 'markdown'; content: string }
  | CodexInlineVisualization

export type CodexInlineVisualization = {
  kind: 'visualization'
  file: string
  mode?: 'wide'
  title?: string
}

const REFERENCE_START = 'visualize'
const LEGACY_START = '::codex-inline-vis{'

function unfinishedVisualization(line: string) {
  const tail = line.trim()
  if (tail.startsWith(LEGACY_START)) return !tail.endsWith('}')
  return (
    tail.length > 0 &&
    (REFERENCE_START.startsWith(tail) ||
      (tail.startsWith(REFERENCE_START) && !tail.endsWith('')))
  )
}

export function splitCodexInlineVisualizations(content: string): CodexInlineVisualizationPart[] {
  return splitVisualizations(content, false)
}

// A confirmed reference always ends outside a fence. Only the text after it can
// still change on append. Replacements discard the old prefix, including its paths.
export function createStreamingVisualizationSplitter() {
  let confirmed = ''
  let confirmedParts: CodexInlineVisualizationPart[] = []
  return (content: string, streaming: boolean) => {
    if (!content.startsWith(confirmed)) {
      confirmed = ''
      confirmedParts = []
    }
    const previous = confirmedParts
    const start = confirmed.length
    const tail = splitVisualizations(content.slice(start), streaming, (end, parsed) => {
      confirmed = content.slice(0, start + end)
      confirmedParts = [...previous, ...parsed]
    })
    if (!streaming) {
      confirmed = ''
      confirmedParts = []
    }
    return start ? [...previous, ...tail] : tail
  }
}

function splitVisualizations(
  content: string,
  streaming: boolean,
  confirm?: (end: number, parsed: CodexInlineVisualizationPart[]) => void
): CodexInlineVisualizationPart[] {
  if (!content.includes(LEGACY_START) && !content.includes(streaming ? '' : REFERENCE_START))
    return [{ kind: 'markdown', content }]

  const parts: CodexInlineVisualizationPart[] = []
  let fence: string | undefined
  let cursor = 0
  let start = 0
  const lines = content.split('\n')
  for (const line of lines) {
    const end = cursor + line.length
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence) && line.trim() === marker) fence = undefined
    } else if (!fence) {
      const pending = streaming && end === content.length && unfinishedVisualization(line)
      const part = pending ? null : parseInlineVisualization(line)
      if (part || pending) {
        if (cursor > start) parts.push({ kind: 'markdown', content: content.slice(start, cursor - 1) })
        if (part) parts.push(part)
        start = end + 1
      }
    }
    cursor = end + 1
  }
  if (streaming && start > 0 && start <= content.length) confirm?.(start, parts)
  if (start <= content.length) parts.push({ kind: 'markdown', content: content.slice(start) })
  return parts
}

export function stripCodexUiDirectives(content: string): string {
  if (!content.includes("::")) return content;
  let inCodeFence = false;
  let changed = false;
  const lines: string[] = [];

  for (const line of content.split("\n")) {
    if (CODE_FENCE_PATTERN.test(line)) {
      inCodeFence = !inCodeFence;
      lines.push(line);
      continue;
    }

    if (inCodeFence) {
      lines.push(line);
      continue;
    }

    if (CODEX_UI_DIRECTIVE_LINE_PATTERN.test(line)) {
      changed = true;
      lines.push("");
      continue;
    }
    lines.push(line);
  }

  if (!changed) return content;

  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function unescapeDirectiveValue(value: string): string {
  return value.replace(/\\([\\"'])/g, "$1");
}

function parseInlineVisualization(
  line: string,
): CodexInlineVisualization | null {
  const legacyMatch = line.match(CODEX_INLINE_VISUALIZATION_PATTERN);
  if (legacyMatch) {
    const file = unescapeDirectiveValue(legacyMatch[1] ?? legacyMatch[2] ?? "");
    return isSafeLegacyVisualizationFile(file)
      ? { kind: "visualization", file }
      : null;
  }

  const contentReferenceMatch = line.match(VISUALIZE_CONTENT_REFERENCE_PATTERN);
  if (!contentReferenceMatch) return null;

  try {
    const payload = JSON.parse(contentReferenceMatch[1]) as unknown;
    if (!isRecord(payload) || typeof payload.path !== "string") return null;

    const file = payload.path.trim();
    if (!isSafeAbsoluteVisualizationFile(file)) return null;
    if (payload.mode !== undefined && payload.mode !== "wide") return null;
    if (payload.title !== undefined && typeof payload.title !== "string")
      return null;

    return {
      kind: "visualization",
      file,
      ...(payload.mode === "wide" ? { mode: "wide" as const } : {}),
      ...(typeof payload.title === "string" && payload.title.trim()
        ? { title: payload.title.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

function isSafeLegacyVisualizationFile(file: string): boolean {
  const normalized = file.trim().replace(/\\/g, "/");
  return (
    normalized.length > 0 &&
    !normalized.startsWith("/") &&
    !normalized.split("/").some((segment) => segment === "..") &&
    /\.(?:html?|xhtml)$/i.test(normalized)
  );
}

function isSafeAbsoluteVisualizationFile(file: string): boolean {
  const normalized = file.replace(/\\/g, "/");
  const segments = normalized.split("/");
  return (
    (normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized)) &&
    !segments.some((segment) => segment === "..") &&
    /\.(?:html?|xhtml)$/i.test(normalized)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
