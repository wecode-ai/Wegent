import {
  createContext,
  memo,
  useContext,
  useState,
  useId,
  useMemo,
} from "react";
import {
  formatCacheHitPercent,
  type RuntimeTokenMetricsSnapshot,
} from "@wegent/chat-core/runtime-token-metrics";
import { Activity, ChevronDown } from "lucide-react";
import { TextField } from "../controls/TextField";
import {
  CollapsibleRoot,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "../controls/Collapsible";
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
  const latest = snapshot.speed?.recent.at(-1);
  const speed = latest ? formatSpeed(latest.tokensPerSecond) : null;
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
        initialFocus="content"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        data-testid="runtime-token-metrics-popover"
        className={cn(
          portalTheme.className,
          controlPopup,
          "w-[26.5rem] text-left tabular-nums focus-visible:[--dsw-focus-ring-color:transparent]",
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

const chartWidth = 196;
const chartInset = 4;
const plotWidth = chartWidth - 2 * chartInset;

function SpeedHistory({ translate: t }: Presentation) {
  const { snapshot } = useContext(MetricsContext)!;
  const samples = snapshot.speed!.recent;
  const [selected, setSelected] = useState<number | null>(null);
  const gradient = useId();
  const last = samples.length - 1;
  const index = selected === null ? last : Math.min(last, selected);
  const sample = samples[index];
  const { points, path } = useMemo(() => {
    const maximum = Math.max(...samples.map((item) => item.tokensPerSecond));
    const minimum = Math.min(...samples.map((item) => item.tokensPerSecond));
    const points = samples.map(({ tokensPerSecond }, i) => [
      last ? chartInset + (plotWidth * i) / last : chartWidth / 2,
      maximum === minimum
        ? 25
        : 43 - (36 * (tokensPerSecond - minimum)) / (maximum - minimum),
    ]);
    return { points, path: "M" + points.join(" L") };
  }, [samples, last]);
  const [x, y] = points[index];
  const label = t(
    "workbench.runtime_token_metrics_history",
    "Last {{count}} calls",
    { count: samples.length },
  );
  const readout =
    "#" +
    sample.call +
    " · " +
    formatSpeed(sample.tokensPerSecond) +
    " tok/s" +
    (sample.estimated
      ? " " + t("workbench.runtime_token_metrics_estimate", "Est.")
      : "");
  return (
    <div className="relative w-1/2 text-right text-xs has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-text-secondary rounded-md">
      <div>{selected === null ? label : readout}</div>
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${chartWidth} 52`}
        className="h-12 w-full text-text-primary"
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id={gradient} x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".1" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d="M4 49H192" className="stroke-border" />
        {last > 0 && (
          <>
            <path d={path + " V49 H4Z"} fill={"url(#" + gradient + ")"} />
            <path
              d={path}
              stroke="currentColor"
              fill="none"
              strokeWidth="2"
              strokeLinejoin="round"
            />
          </>
        )}
        {selected !== null && (
          <path
            d={"M" + x + " " + y + "V49"}
            stroke="currentColor"
            strokeDasharray="2 2"
          />
        )}
        <circle
          cx={x}
          cy={y}
          r="3.5"
          className="fill-blue-500 stroke-popover"
          strokeWidth="1.5"
        />
      </svg>
      {last > 0 && (
        <TextField
          appearance="plain"
          type="range"
          min={0}
          max={last}
          value={index}
          aria-label={label}
          aria-valuetext={readout}
          data-testid="runtime-token-metrics-history"
          className="absolute inset-0 m-0 h-full w-full cursor-crosshair border-0 p-0 opacity-0"
          onChange={(event) => setSelected(event.currentTarget.valueAsNumber)}
          onPointerMove={(event) => {
            const { left, width } = event.currentTarget.getBoundingClientRect();
            if (!width) return;
            const x = ((event.clientX - left) / width) * chartWidth;
            const nearest = Math.round(((x - chartInset) / plotWidth) * last);
            setSelected(Math.max(0, Math.min(last, nearest)));
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") setSelected(null);
          }}
          onBlur={() => setSelected(null)}
        />
      )}
    </div>
  );
}

function Metric({
  label,
  value,
  unit,
}: {
  label: string;
  value: string;
  unit?: string;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className="mt-1 text-sm font-medium text-text-primary md:text-base">
        {value}
        {unit && (
          <span className="text-xs font-normal text-text-secondary">
            {" "}
            {unit}
          </span>
        )}
      </dd>
    </div>
  );
}

function MetricsDetails({ translate: t }: Presentation) {
  const { snapshot, speed, cacheHit } = useContext(MetricsContext)!;
  const { usage, speed: stats } = snapshot;
  const latest = stats?.recent.at(-1);
  const fallbackCalls = stats?.fallbackCalls ?? 0;
  return (
    <div className="px-2 pt-3 text-xs text-text-secondary md:px-4">
      <PopoverTitle className="sr-only">
        {t("workbench.runtime_token_metrics_title", "Task statistics")}
      </PopoverTitle>
      {speed && latest && (
        <div className="flex items-center justify-between">
          <div>
            <div className="flex items-center gap-1.5">
              <Activity size={16} />
              {t("workbench.runtime_token_metrics_speed", "Latest")}
              {latest.estimated && (
                <span>
                  {" "}
                  · {t("workbench.runtime_token_metrics_estimate", "Est.")}
                </span>
              )}
            </div>
            <div className="mt-1 text-sm">
              <span className="text-2xl font-medium tracking-tight text-text-primary">
                {speed}
              </span>{" "}
              tok/s
            </div>
          </div>
          <SpeedHistory translate={t} />
        </div>
      )}
      <dl className="my-4 flex items-end justify-between gap-2">
        {stats && (
          <>
            <Metric
              label={t(
                "workbench.runtime_token_metrics_performance",
                "Task avg.",
              )}
              value={formatSpeed(stats.tokensPerSecond)}
              unit="tok/s"
            />
            <Metric
              label={t("workbench.runtime_token_metrics_peak", "Measured peak")}
              value={stats.peak === null ? "—" : formatSpeed(stats.peak)}
              unit={stats.peak === null ? undefined : "tok/s"}
            />
          </>
        )}
        {usage && (
          <Metric
            label={t("workbench.runtime_token_metrics_output", "Total output")}
            value={formatTokens(usage.outputTokens)}
            unit="tok"
          />
        )}
        {cacheHit && (
          <Metric
            label={t("workbench.runtime_token_metrics_cache", "Cache hit")}
            value={cacheHit + "%"}
          />
        )}
      </dl>
      <CollapsibleRoot className="border-t border-border pb-1">
        <CollapsibleTrigger
          data-testid="runtime-token-metrics-details"
          className="group flex min-h-11 cursor-pointer items-center justify-between text-xs focus-visible:underline md:min-h-9 [&>.collapsible-chevron]:hidden"
        >
          <span data-testid="runtime-token-metrics-completed-calls">
            {t(
              "workbench.runtime_token_metrics_completed_calls",
              "Completed calls: {{count}}",
              { count: usage?.callCount ?? stats?.measuredCalls ?? 0 },
            )}
          </span>
          <span className="flex items-center gap-1 text-text-primary">
            <span className="group-aria-expanded:hidden">
              {t("workbench.runtime_token_metrics_usage", "Details")}
            </span>
            <span className="hidden group-aria-expanded:inline">
              {t("workbench.runtime_token_metrics_collapse", "Collapse")}
            </span>
            <ChevronDown size={14} className="group-aria-expanded:rotate-180" />
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <dl className="mb-3 flex items-end justify-between gap-2">
            {snapshot.averageTimeToFirstTokenMs !== null && (
              <Metric
                label={t(
                  "workbench.runtime_token_metrics_average_first_token",
                  "Average first token wait",
                )}
                value={formatLatency(snapshot.averageTimeToFirstTokenMs, t)}
              />
            )}
            {usage && (
              <>
                <Metric
                  label={t(
                    "workbench.runtime_token_metrics_cache_read",
                    "Cache read",
                  )}
                  value={formatTokens(usage.cachedInputTokens)}
                />
                <Metric
                  label={t(
                    "workbench.runtime_token_metrics_uncached_input",
                    "Uncached input",
                  )}
                  value={formatTokens(usage.uncachedInputTokens)}
                />
              </>
            )}
          </dl>
          {speed !== null && (
            <div
              data-testid="runtime-token-metrics-note"
              className="mt-3 space-y-0.5 text-xs leading-4 text-text-secondary"
            >
              <p>
                {t(
                  "workbench.runtime_token_metrics_speed_note",
                  "Output speed (measured) excludes first-token wait, tool execution, and idle time.",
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
        </CollapsiblePanel>
      </CollapsibleRoot>
    </div>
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
