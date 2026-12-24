import { createContext, memo, useContext } from "react";
import {
  formatCacheHitPercent,
  type RuntimeTokenMetricsSnapshot,
} from "@wegent/chat-core/runtime-token-metrics";
import { controlPopup } from "../controls/recipes";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "../controls/Popover";
import type { CollaborationTranslate } from "../i18n";
import { activityClassNames as cn } from "../issue-detail/activityClassNames";
import { useCollaborationPortalTheme } from "../theme";

export interface RuntimeTokenMetricsIndicatorProps {
  translate: CollaborationTranslate;
  snapshot: RuntimeTokenMetricsSnapshot;
  compact?: boolean;
}

const MetricsContext = createContext<MetricsValue | null>(null);

function buildMetricsSummary({
  snapshot,
  translate: t,
}: {
  snapshot: RuntimeTokenMetricsSnapshot;
  translate: CollaborationTranslate;
}) {
  const speed = snapshot.speed
    ? formatSpeed(snapshot.speed.tokensPerSecond)
    : null;
  const cacheHit = snapshot.usage
    ? formatCacheHitPercent(snapshot.usage.cacheHitPercent)
    : null;
  const parts = [
    speed
      ? t("workbench.runtime_token_metrics_speed_short", "{{speed}} tok/s", {
          speed,
        })
      : null,
    cacheHit
      ? t("workbench.runtime_token_metrics_cache_short", "cache {{percent}}%", {
          percent: cacheHit,
        })
      : null,
  ].filter((part): part is string => Boolean(part));
  return {
    speed,
    cacheHit,
    summary: parts.join(" · "),
    ariaLabel: t(
      "workbench.runtime_token_metrics_aria",
      "Task model statistics: {{summary}}",
      { summary: parts.join(" · ") },
    ),
  };
}

export function RuntimeTokenMetricsIndicator({
  translate: t,
  snapshot,
  compact = false,
}: RuntimeTokenMetricsIndicatorProps) {
  const summary = buildMetricsSummary({ snapshot, translate: t });
  if (!summary.summary) return null;
  return (
    <MetricsContext.Provider value={{ ...summary, snapshot, compact }}>
      <MetricsPopover translate={t} />
    </MetricsContext.Provider>
  );
}

type MetricsValue = ReturnType<typeof buildMetricsSummary> & {
  snapshot: RuntimeTokenMetricsSnapshot;
  compact: boolean;
};
type Presentation = Pick<RuntimeTokenMetricsIndicatorProps, "translate">;

// Keep the popover mounted across completed-call updates. Only visible
// consumers need live values.
const MetricsPopover = memo(function MetricsPopover({
  translate: t,
}: Presentation) {
  const portalTheme = useCollaborationPortalTheme();
  return (
    <Popover>
      <MetricsTrigger />
      <PopoverContent
        {...portalTheme}
        aria-label={t(
          "workbench.runtime_token_metrics_title",
          "Task statistics",
        )}
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        data-testid="runtime-token-metrics-popover"
        className={cn(
          portalTheme.className,
          controlPopup,
          "w-72 p-3 text-left",
        )}
      >
        <MetricsDetails translate={t} />
      </PopoverContent>
    </Popover>
  );
});

function MetricsTrigger() {
  const { summary, ariaLabel, compact } = useContext(MetricsContext)!;
  return (
    <PopoverTrigger
      render={<button type="button" />}
      aria-label={ariaLabel}
      data-testid="runtime-token-metrics-trigger"
      className={cn(
        "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs tabular-nums text-text-secondary hover:bg-muted hover:text-text-primary md:min-h-7",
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
  );
}

function MetricsDetails({ translate: t }: Presentation) {
  const { snapshot, speed, cacheHit } = useContext(MetricsContext)!;
  const usage = snapshot.usage;
  const completedCalls =
    usage?.callCount ?? snapshot.speed?.measuredCalls ?? null;
  const promptTokens = usage
    ? usage.cachedInputTokens + usage.uncachedInputTokens
    : 0;
  const showPerformance =
    speed !== null || snapshot.averageTimeToFirstTokenMs !== null;
  const showUsage =
    usage !== null &&
    (cacheHit !== null || promptTokens > 0 || usage.outputTokens > 0);
  const fallbackCalls = snapshot.speed?.fallbackCalls ?? 0;
  return (
    <>
      <div className="flex items-baseline justify-between gap-3">
        <PopoverTitle className="text-sm font-medium text-text-primary">
          {t("workbench.runtime_token_metrics_title", "Task statistics")}
        </PopoverTitle>
        {completedCalls !== null && completedCalls > 0 && (
          <span
            data-testid="runtime-token-metrics-completed-calls"
            className="shrink-0 text-xs tabular-nums text-text-secondary"
          >
            {t(
              "workbench.runtime_token_metrics_completed_calls",
              "Completed calls: {{count}}",
              { count: completedCalls },
            )}
          </span>
        )}
      </div>
      {showPerformance && (
        <section className="mt-3">
          <div className="mb-1 text-xs font-medium text-text-secondary">
            {t("workbench.runtime_token_metrics_performance", "Performance")}
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 text-xs">
            {speed !== null && (
              <>
                <dt className="text-text-secondary">
                  {t("workbench.runtime_token_metrics_speed", "Output speed")}
                </dt>
                <dd className="text-right text-base font-medium tabular-nums text-text-primary">
                  {t(
                    "workbench.runtime_token_metrics_speed_value",
                    "{{speed}} tok/s",
                    { speed },
                  )}
                </dd>
              </>
            )}
            {snapshot.averageTimeToFirstTokenMs !== null && (
              <>
                <dt className="text-text-secondary">
                  {t(
                    "workbench.runtime_token_metrics_average_first_token",
                    "Average first token wait",
                  )}
                </dt>
                <dd className="text-right font-medium tabular-nums text-text-primary">
                  {formatLatency(snapshot.averageTimeToFirstTokenMs, t)}
                </dd>
              </>
            )}
          </dl>
        </section>
      )}
      {showUsage && usage && (
        <section className="mt-3">
          <div className="mb-1 text-xs font-medium text-text-secondary">
            {t("workbench.runtime_token_metrics_usage", "Usage")}
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 text-xs">
            {cacheHit !== null && (
              <>
                <dt className="text-text-secondary">
                  {t("workbench.runtime_token_metrics_cache", "Cache hit")}
                </dt>
                <dd className="text-right text-base font-medium tabular-nums text-text-primary">
                  {t(
                    "workbench.runtime_token_metrics_percent_value",
                    "{{percent}}%",
                    { percent: cacheHit },
                  )}
                </dd>
              </>
            )}
            {promptTokens > 0 && (
              <>
                <dt className="text-text-secondary">
                  {t(
                    "workbench.runtime_token_metrics_cache_read",
                    "Cache read",
                  )}
                </dt>
                <dd className="text-right font-medium tabular-nums text-text-primary">
                  {formatTokens(usage.cachedInputTokens)}
                </dd>
                <dt className="text-text-secondary">
                  {t(
                    "workbench.runtime_token_metrics_uncached_input",
                    "Uncached input",
                  )}
                </dt>
                <dd className="text-right font-medium tabular-nums text-text-primary">
                  {formatTokens(usage.uncachedInputTokens)}
                </dd>
              </>
            )}
            {usage.outputTokens > 0 && (
              <>
                <dt className="text-text-secondary">
                  {t("workbench.runtime_token_metrics_output", "Output")}
                </dt>
                <dd className="text-right font-medium tabular-nums text-text-primary">
                  {formatTokens(usage.outputTokens)}
                </dd>
              </>
            )}
          </dl>
        </section>
      )}
      {speed !== null && (
        <div
          data-testid="runtime-token-metrics-note"
          className="mt-3 space-y-0.5 text-xs leading-4 text-text-secondary"
        >
          <p>
            {t(
              "workbench.runtime_token_metrics_speed_note",
              "Excludes first-token wait, tool execution, and idle time.",
            )}
          </p>
          {fallbackCalls > 0 && (
            <p data-testid="runtime-token-metrics-fallback-note">
              {t(
                "workbench.runtime_token_metrics_speed_fallback_note",
                "{{count}} call(s) used full request time.",
                { count: fallbackCalls },
              )}
            </p>
          )}
        </div>
      )}
    </>
  );
}

function formatLatency(value: number, t: CollaborationTranslate): string {
  const seconds = Math.max(0, value / 1_000);
  const rounded =
    seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds);
  return t("workbench.runtime_token_metrics_seconds", "{{value}}s", {
    value: rounded,
  });
}

function formatSpeed(value: number): string {
  return value < 10 ? value.toFixed(1) : String(Math.round(value));
}

function formatTokens(value: number): string {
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
