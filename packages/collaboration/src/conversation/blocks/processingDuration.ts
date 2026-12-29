import type { ProcessingBlock } from "./types";

const durationFormatters = new Map<string, Intl.NumberFormat>();

export function getDurationText(
  blocks: ProcessingBlock[],
  turnStartedAt: number,
  now: number,
  completedAt: number | null,
  isRunning: boolean,
): string {
  const durationMs = getProcessingDurationMs(
    blocks,
    turnStartedAt,
    now,
    completedAt,
    isRunning,
  );
  if (durationMs < 1000) return "";
  return `已处理 ${formatDuration(durationMs)}`;
}

function getProcessingDurationMs(
  blocks: ProcessingBlock[],
  turnStartedAt: number,
  now: number,
  completedAt: number | null,
  isRunning: boolean,
): number {
  const lastBlock = blocks[blocks.length - 1];
  const last = lastBlock?.completedAt ?? lastBlock?.createdAt ?? turnStartedAt;
  const endTime = isRunning ? now : (completedAt ?? last);
  return Math.max(isRunning ? 1000 : 0, endTime - turnStartedAt);
}

export function getDurationParts(durationMs: number) {
  const seconds = Math.floor(Math.max(durationMs, 0) / 1000);
  const units: [number, "day" | "hour" | "minute" | "second"][] = [
    [Math.floor(seconds / 86400), "day"],
    [Math.floor((seconds % 86400) / 3600), "hour"],
    [Math.floor((seconds % 3600) / 60), "minute"],
    [seconds % 60, "second"],
  ];
  return units.filter(
    ([value, unit]) => value > 0 || (seconds === 0 && unit === "second"),
  );
}

export function formatDuration(durationMs: number, locale = "zh-CN"): string {
  return getDurationParts(durationMs)
    .map(([value, unit]) => {
      const key = `${locale}:${unit}`;
      let formatter = durationFormatters.get(key);
      if (!formatter) {
        formatter = new Intl.NumberFormat(locale, {
          style: "unit",
          unit,
          unitDisplay: "narrow",
        });
        durationFormatters.set(key, formatter);
      }
      return formatter.format(value);
    })
    .join(" ");
}
