import type { RuntimeTokenMetricsSnapshot } from "@wegent/chat-core/runtime-token-metrics";
import { useRef, useState } from "react";
import { controlPopup } from "../controls/recipes";
import { Popover, PopoverContent, PopoverTrigger } from "../controls/Popover";
import type { CollaborationTranslate } from "../i18n";
import { activityClassNames as cn } from "../issue-detail/activityClassNames";
import { useCollaborationPortalTheme } from "../theme";

export interface RuntimeTokenMetricsIndicatorProps {
  translate: CollaborationTranslate;
  snapshot: RuntimeTokenMetricsSnapshot;
  compact?: boolean;
}

export function RuntimeTokenMetricsIndicator({
  translate: t,
  snapshot,
  compact = false,
}: RuntimeTokenMetricsIndicatorProps) {
  const portalTheme = useCollaborationPortalTheme();
  const popoverTriggerRef = useRef<HTMLButtonElement>(null);
  const [composerAnchor, setComposerAnchor] = useState<HTMLElement | null>(
    null,
  );
  const speed = formatSpeed(snapshot.tokensPerSecond);
  const cacheHit = formatPercent(snapshot.cacheHitPercent);
  const speedWaiting =
    snapshot.phase === "streaming" && !snapshot.outputStarted;
  const speedMeasuring =
    snapshot.phase === "streaming" && snapshot.outputStarted && speed === null;
  const shownSpeed = speedWaiting ? null : speed;
  const summaryParts = [
    snapshot.tokensPerSecond === 0 && !speedWaiting
      ? t("workbench.runtime_token_metrics_speed_zero_short", "0 tok/s")
      : shownSpeed
        ? t("workbench.runtime_token_metrics_speed_short", "~{{speed}} tok/s", {
            speed: shownSpeed,
          })
        : speedWaiting
          ? t("workbench.runtime_token_metrics_speed_waiting_short", "—")
          : speedMeasuring
            ? t(
                "workbench.runtime_token_metrics_speed_pending_short",
                "measuring",
              )
            : null,
    cacheHit
      ? t("workbench.runtime_token_metrics_cache_short", "cache {{percent}}%", {
          percent: cacheHit,
        })
      : null,
  ].filter((part): part is string => Boolean(part));
  if (summaryParts.length === 0) return null;
  const summary = summaryParts.join(" · ");
  const ariaLabel = t(
    "workbench.runtime_token_metrics_aria",
    "Latest model call: {{summary}}",
    { summary },
  );
  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) return;
        const trigger = popoverTriggerRef.current;
        if (!trigger) return;
        setComposerAnchor(
          trigger.closest<HTMLElement>(
            '[data-testid="project-chat-composer"]',
          ) ?? trigger,
        );
      }}
    >
      <PopoverTrigger
        render={<button type="button" />}
        ref={popoverTriggerRef}
        data-testid="runtime-token-metrics-trigger"
        aria-label={ariaLabel}
        className={cn(
          "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs tabular-nums text-text-muted hover:bg-muted hover:text-text-primary md:min-h-7",
          compact && "md:hidden",
        )}
      >
        <span
          data-testid={
            compact ? "runtime-token-summary-compact" : "runtime-token-summary"
          }
          className="whitespace-nowrap"
        >
          {summary}
        </span>
      </PopoverTrigger>
      <PopoverContent
        {...portalTheme}
        aria-label={t(
          "workbench.runtime_token_metrics_title",
          "Latest model call",
        )}
        anchor={composerAnchor}
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        data-testid="runtime-token-metrics-popover"
        className={cn(
          portalTheme.className,
          controlPopup,
          "w-64 p-3 text-left",
        )}
      >
        <div className="text-sm font-medium text-text-primary">
          {t("workbench.runtime_token_metrics_title", "Latest model call")}
        </div>
        <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
          <dt className="text-text-muted">
            {t("workbench.runtime_token_metrics_speed", "Output speed")}
          </dt>
          <dd className="text-right tabular-nums text-text-primary">
            {snapshot.tokensPerSecond === 0 && !speedWaiting
              ? t("workbench.runtime_token_metrics_speed_zero_short", "0 tok/s")
              : shownSpeed
                ? t(
                    "workbench.runtime_token_metrics_speed_value",
                    "About {{speed}} tok/s",
                    { speed: shownSpeed },
                  )
                : speedWaiting
                  ? t(
                      "workbench.runtime_token_metrics_speed_waiting",
                      "Waiting for the first model output",
                    )
                  : speedMeasuring
                    ? t(
                        "workbench.runtime_token_metrics_speed_pending",
                        "Measuring",
                      )
                    : t(
                        "workbench.runtime_token_metrics_unavailable",
                        "Unavailable",
                      )}
          </dd>
          <dt className="text-text-muted">
            {t("workbench.runtime_token_metrics_cache", "Cache hit")}
          </dt>
          <dd className="text-right tabular-nums text-text-primary">
            {cacheHit
              ? t(
                  "workbench.runtime_token_metrics_percent_value",
                  "{{percent}}%",
                  {
                    percent: cacheHit,
                  },
                )
              : t("workbench.runtime_token_metrics_unavailable", "Unavailable")}
          </dd>
          <dt className="text-text-muted">
            {t("workbench.runtime_token_metrics_cache_read", "Cache read")}
          </dt>
          <dd className="text-right tabular-nums text-text-primary">
            {formatTokens(snapshot.cachedInputTokens)}
          </dd>
          <dt className="text-text-muted">
            {t(
              "workbench.runtime_token_metrics_uncached_input",
              "Uncached input",
            )}
          </dt>
          <dd className="text-right tabular-nums text-text-primary">
            {formatTokens(snapshot.uncachedInputTokens)}
          </dd>
          <dt className="text-text-muted">
            {t("workbench.runtime_token_metrics_output", "Output")}
          </dt>
          <dd className="text-right tabular-nums text-text-primary">
            {formatTokens(snapshot.outputTokens)}
          </dd>
        </dl>
        <p className="mt-2 border-t border-border/60 pt-2 text-xs leading-[18px] text-text-muted">
          {t(
            "workbench.runtime_token_metrics_estimate_note",
            "Speed is estimated from streamed text. Cache metrics cover the latest model call.",
          )}
        </p>
      </PopoverContent>
    </Popover>
  );
}

function formatSpeed(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  return value < 10 ? value.toFixed(1) : String(Math.round(value));
}

function formatPercent(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  if (value >= 100) return "100";
  for (let decimals = 0; decimals < 3; decimals += 1) {
    const factor = 10 ** decimals;
    const rounded = Math.round(value * factor) / factor;
    if (rounded < 100) return rounded.toFixed(decimals);
  }
  return value.toFixed(3).replace(/\.?0+$/, "");
}

function formatTokens(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000)
    return formatCompactNumber(value / 1_000_000) + "m";
  if (absolute >= 1_000) return formatCompactNumber(value / 1_000) + "k";
  return String(Math.round(value));
}

function formatCompactNumber(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(1).replace(/\.0$/, "");
}
