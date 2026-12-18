import {
  type ComponentPropsWithRef,
  createContext,
  memo,
  useContext,
} from "react";
import {
  formatCacheHitPercent,
  type RuntimeTokenMetricsSnapshot,
} from "@wegent/chat-core/runtime-token-metrics";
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

const MetricsContext = createContext<MetricsValue | null>(null);

function displayMetrics(snapshot: RuntimeTokenMetricsSnapshot) {
  const speed = formatSpeed(snapshot.tokensPerSecond);
  const cacheHit = formatCacheHitPercent(snapshot.cacheHitPercent);
  const speedWaiting =
    snapshot.phase === "streaming" && !snapshot.outputStarted;
  const speedMeasuring =
    snapshot.phase === "streaming" && snapshot.outputStarted && speed === null;
  const shownSpeed = speedWaiting ? null : speed;
  return { snapshot, cacheHit, speedWaiting, speedMeasuring, shownSpeed };
}

export function RuntimeTokenMetricsIndicator({
  translate: t,
  snapshot,
  compact = false,
}: RuntimeTokenMetricsIndicatorProps) {
  const metrics = displayMetrics(snapshot);
  const { cacheHit, speedWaiting, speedMeasuring, shownSpeed } = metrics;
  const summaryParts = [
    snapshot.tokensPerSecond === 0 && !speedWaiting
      ? t("workbench.runtime_token_metrics_speed_zero_short", "0 tok/s")
      : shownSpeed
        ? t("workbench.runtime_token_metrics_speed_short", "{{speed}} tok/s", {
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
    <MetricsContext.Provider
      value={{ ...metrics, summary, ariaLabel, compact }}
    >
      <MetricsPopover translate={t} compact={compact} />
    </MetricsContext.Provider>
  );
}

type MetricsValue = ReturnType<typeof displayMetrics> & {
  summary: string;
  ariaLabel: string;
  compact: boolean;
};
type Presentation = Omit<RuntimeTokenMetricsIndicatorProps, "snapshot">;

// Keep the popover mounted across ticks. Only visible consumers need live values.
const MetricsPopover = memo(function MetricsPopover({
  translate: t,
  compact,
}: Presentation) {
  const portalTheme = useCollaborationPortalTheme();
  return (
    <Popover>
      <PopoverTrigger
        render={<MetricsButton />}
        data-testid="runtime-token-metrics-trigger"
        className={cn(
          "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs tabular-nums text-text-secondary hover:bg-muted hover:text-text-primary md:min-h-7",
          compact && "md:hidden",
        )}
      />
      <PopoverContent
        {...portalTheme}
        aria-label={t("workbench.runtime_token_metrics_title", "Latest call")}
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
        <MetricsDetails translate={t} />
      </PopoverContent>
    </Popover>
  );
});

function MetricsButton(button: ComponentPropsWithRef<"button">) {
  const { summary, ariaLabel, compact } = useContext(MetricsContext)!;
  return (
    <button type="button" {...button} aria-label={ariaLabel}>
      <span
        data-testid={
          compact ? "runtime-token-summary-compact" : "runtime-token-summary"
        }
        className="whitespace-nowrap"
      >
        {summary}
      </span>
    </button>
  );
}

function MetricsDetails({ translate: t }: Presentation) {
  const { snapshot, cacheHit, speedWaiting, speedMeasuring, shownSpeed } =
    useContext(MetricsContext)!;
  return (
    <>
      <div className="text-sm font-medium text-text-primary">
        {t("workbench.runtime_token_metrics_title", "Latest call")}
      </div>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
        <dt className="text-text-secondary">
          {t("workbench.runtime_token_metrics_speed", "Output speed")}
        </dt>
        <dd className="text-right tabular-nums text-text-primary">
          {snapshot.tokensPerSecond === 0 && !speedWaiting
            ? t("workbench.runtime_token_metrics_speed_zero_short", "0 tok/s")
            : shownSpeed
              ? t(
                  "workbench.runtime_token_metrics_speed_value",
                  "{{speed}} tok/s",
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
        <dt className="text-text-secondary">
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
        <dt className="text-text-secondary">
          {t("workbench.runtime_token_metrics_cache_read", "Cache read")}
        </dt>
        <dd className="text-right tabular-nums text-text-primary">
          {formatTokens(snapshot.cachedInputTokens)}
        </dd>
        <dt className="text-text-secondary">
          {t(
            "workbench.runtime_token_metrics_uncached_input",
            "Uncached input",
          )}
        </dt>
        <dd className="text-right tabular-nums text-text-primary">
          {formatTokens(snapshot.uncachedInputTokens)}
        </dd>
        <dt className="text-text-secondary">
          {t("workbench.runtime_token_metrics_output", "Output")}
        </dt>
        <dd className="text-right tabular-nums text-text-primary">
          {formatTokens(snapshot.outputTokens)}
        </dd>
      </dl>
      <p
        data-testid="runtime-token-metrics-note"
        className="mt-2 border-t border-border/60 pt-2 text-xs leading-[18px] text-text-secondary"
      >
        {t(
          "workbench.runtime_token_metrics_estimate_note",
          "Estimated over the last second.",
        )}
      </p>
    </>
  );
}

function formatSpeed(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  return value < 10 ? value.toFixed(1) : String(Math.round(value));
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
