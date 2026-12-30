import { isExecutionTerminal } from "./executionStatus";
import type { ProjectChatMessage } from "@wegent/chat-core";

export function issueActivityTimestamp(message: ProjectChatMessage): string {
  if (message.sender.type !== "agent") return message.createdAt;
  const activityAt = message.metadata.activity_at;
  return typeof activityAt === "string" && activityAt
    ? activityAt
    : message.updatedAt;
}

export function issueThreadActivityTimestamp(thread: {
  root: ProjectChatMessage;
  replies: ProjectChatMessage[];
}): string {
  if (thread.root.sender.type !== "agent") return thread.root.createdAt;
  return thread.replies
    .filter((message) => message.sender.type === "agent")
    .map(issueActivityTimestamp)
    .reduce(
      (latest, at) => (compareIssueTimestamps(at, latest) > 0 ? at : latest),
      issueActivityTimestamp(thread.root),
    );
}

const EXPLICIT_TIME_ZONE_PATTERN = /(?:Z|[+-]\d{2}:?\d{2})$/i;

export function parseBackendTimestamp(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const normalized = EXPLICIT_TIME_ZONE_PATTERN.test(trimmed)
    ? trimmed
    : `${trimmed}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function parseIssueTimestampMs(value: string): number {
  const date = parseBackendTimestamp(value);
  return date ? date.getTime() : Number.NaN;
}

export function formatIssueTimestamp(value: string, timeZone?: string): string {
  const date = parseBackendTimestamp(value);
  if (!date) return "--";

  if (timeZone === undefined) {
    const twoDigits = (part: number) => String(part).padStart(2, "0");
    return `${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );

  return `${values.month}-${values.day} ${values.hour}:${values.minute}`;
}

export function formatIssueFullTimestamp(
  value: string,
  timeZone?: string,
): string {
  const date = parseBackendTimestamp(value);
  if (!date) return "--";

  if (timeZone === undefined) {
    const twoDigits = (part: number) => String(part).padStart(2, "0");
    return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );

  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}`;
}

export function compareIssueTimestamps(left: string, right: string): number {
  const leftTime = parseBackendTimestamp(left)?.getTime();
  const rightTime = parseBackendTimestamp(right)?.getTime();

  if (leftTime === undefined) return rightTime === undefined ? 0 : -1;
  if (rightTime === undefined) return 1;
  const delta = leftTime - rightTime;
  if (delta) return delta;
  // Date truncates submillisecond digits; backend status events retain them.
  const fraction = (value: string) =>
    value.trim().match(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})?$/i)?.[1] ?? "";
  const leftFraction = fraction(left);
  const rightFraction = fraction(right);
  const precision = Math.max(leftFraction.length, rightFraction.length);
  return leftFraction
    .padEnd(precision, "0")
    .localeCompare(rightFraction.padEnd(precision, "0"));
}

export function issueExecutionElapsedMinutes(
  state:
    | {
        status?: string | null;
        started_at?: string | null;
        completed_at?: string | null;
      }
    | null
    | undefined,
  now = Date.now(),
): number | null {
  const startedAt = state?.started_at
    ? parseBackendTimestamp(state.started_at)?.getTime()
    : undefined;
  if (startedAt === undefined) return null;
  if (!state?.completed_at && isExecutionTerminal(state?.status)) return null;

  const endedAt = state?.completed_at
    ? parseBackendTimestamp(state.completed_at)?.getTime()
    : now;
  if (
    endedAt === undefined ||
    !Number.isFinite(endedAt) ||
    endedAt < startedAt
  ) {
    return null;
  }
  return Math.max(1, Math.floor((endedAt - startedAt) / 60_000));
}
