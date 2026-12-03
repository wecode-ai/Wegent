import { createContext, useContext } from "react";
import { useConversationTranslation } from "./ConversationTranslation";
import { activityClassNames as cn } from "../issue-detail/activityClassNames";
import { ActivityShimmerText } from "../issue-card/ActivityShimmerText";

export const AssistantThinkingContent = createContext("");

const THINKING_PREVIEW_MAX_LENGTH = 96;

export function AssistantThinkingIndicator({
  content,
  testId = "thinking-indicator",
  className,
  variant,
}: {
  content?: string;
  testId?: string;
  className?: string;
  variant?: "dots";
}) {
  const liveContent = useContext(AssistantThinkingContent);
  const { t } = useConversationTranslation();
  if (variant === "dots") {
    return (
      <div
        className={cn(
          "inline-flex h-6 items-center gap-1 text-text-secondary",
          className,
        )}
        role="status"
        data-testid={testId}
      >
        <span className="sr-only">{t("thinking.running")}</span>
        {["", "[animation-delay:150ms]", "[animation-delay:300ms]"].map(
          (delay) => (
            <span
              key={delay}
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full bg-current motion-safe:animate-pulse",
                delay,
              )}
            />
          ),
        )}
      </div>
    );
  }
  const preview = buildThinkingPreview(content ?? liveContent);
  const text = preview
    ? `${t("thinking.running")} · ${preview}`
    : t("thinking.running");

  return (
    <div
      className={cn(
        "inline-flex min-w-0 max-w-full items-center text-chat",
        className,
      )}
      data-testid={testId}
    >
      <ActivityShimmerText variant="thinking" className="min-w-0 truncate">
        {text}
      </ActivityShimmerText>
    </div>
  );
}

function buildThinkingPreview(content: string): string {
  const normalized = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[#>*_[\]()-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return "";

  const segments = normalized
    .split(/[。！？!?]+|\.(?=\s|$)/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const preview = segments[segments.length - 1] ?? normalized;

  return preview.length <= THINKING_PREVIEW_MAX_LENGTH
    ? preview
    : `${preview.substring(0, THINKING_PREVIEW_MAX_LENGTH - 3)}...`;
}
