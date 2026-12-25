import type {
  RuntimeContextUsage,
  RuntimeTaskAddress,
  RuntimeTokenUsageBreakdown,
} from "./runtime";

interface SpeedSample {
  call: number;
  tokensPerSecond: number;
  estimated: boolean;
}

interface SpeedHistory {
  recent: readonly SpeedSample[];
  peak: number | null;
}

export interface RuntimeTokenMetricsSpeed extends SpeedHistory {
  tokensPerSecond: number;
  measuredCalls: number;
  fallbackCalls: number;
}

export interface RuntimeTokenMetricsUsage {
  cacheHitPercent: number | null;
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  callCount: number;
}

export interface RuntimeTokenMetricsSnapshot {
  speed: RuntimeTokenMetricsSpeed | null;
  averageTimeToFirstTokenMs: number | null;
  usage: RuntimeTokenMetricsUsage | null;
  updatedAt: number;
}

export interface RuntimeTokenMetricsTurnIdentity {
  address: RuntimeTaskAddress;
  turnId: string;
}

interface ModelCall {
  requestStartedAt: number | null;
  firstOutputAt: number | null;
  lastOutputAt: number | null;
  reasoningStreamChars: number;
}

interface SpeedTotals extends SpeedHistory {
  outputTokens: number;
  durationMs: number;
  measuredCalls: number;
  fallbackCalls: number;
}

interface TimeToFirstTokenTotals {
  totalMs: number;
  measuredCalls: number;
}

interface UsageTotals {
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  callCount: number;
}

interface TaskState {
  turnId: string;
  currentCall: ModelCall | null;
  pendingRequestStartedAt: number | null;
  lastAcceptedTotal: RuntimeTokenUsageBreakdown | null;
  speed: SpeedTotals;
  timeToFirstToken: TimeToFirstTokenTotals;
  usage: UsageTotals;
  snapshot: RuntimeTokenMetricsSnapshot | null;
}

const HISTORY_LIMIT = 20;
const MAX_RETAINED_TASKS = 64;
const MAX_DECODE_TOKENS_PER_SECOND = 3_000;
const MIN_REASONING_CHARACTERS_PER_TOKEN = 1;

const tasksByTask = new Map<string, TaskState>();
const listenersByTask = new Map<string, Set<() => void>>();
let collectionEnabled = false;

export function setRuntimeTokenMetricsCollectionEnabled(
  enabled: boolean,
): void {
  if (collectionEnabled === enabled) return;
  collectionEnabled = enabled;
  if (!enabled) clearAllRuntimeTokenMetrics();
}

export function runtimeTokenMetricsCollectionEnabled(): boolean {
  return collectionEnabled;
}

export function runtimeTokenMetricsKey(address: RuntimeTaskAddress): string {
  return address.deviceId + ":" + address.taskId;
}

function clearAllRuntimeTokenMetrics(): void {
  tasksByTask.clear();
  listenersByTask.forEach((listeners) =>
    listeners.forEach((listener) => listener()),
  );
}

function notifyListeners(taskKey: string): void {
  listenersByTask.get(taskKey)?.forEach((listener) => listener());
}

function touchTask(taskKey: string, task: TaskState): void {
  tasksByTask.delete(taskKey);
  tasksByTask.set(taskKey, task);
  while (tasksByTask.size > MAX_RETAINED_TASKS) {
    const oldest = tasksByTask.keys().next().value;
    if (oldest === undefined) break;
    tasksByTask.delete(oldest);
    notifyListeners(oldest);
  }
}

function createTaskState(turnId: string, now: number): TaskState {
  return {
    turnId,
    currentCall: null,
    pendingRequestStartedAt: now,
    lastAcceptedTotal: null,
    speed: {
      outputTokens: 0,
      durationMs: 0,
      recent: [],
      peak: null,
      measuredCalls: 0,
      fallbackCalls: 0,
    },
    timeToFirstToken: { totalMs: 0, measuredCalls: 0 },
    usage: {
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      callCount: 0,
    },
    snapshot: null,
  };
}

function getOrCreateTask(
  identity: RuntimeTokenMetricsTurnIdentity,
  now: number,
): TaskState {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const existing = tasksByTask.get(taskKey);
  if (existing) {
    if (existing.turnId !== identity.turnId) {
      existing.turnId = identity.turnId;
      existing.currentCall = null;
      existing.pendingRequestStartedAt = now;
    }
    touchTask(taskKey, existing);
    return existing;
  }
  const task = createTaskState(identity.turnId, now);
  tasksByTask.set(taskKey, task);
  touchTask(taskKey, task);
  return task;
}

function createModelCall(requestStartedAt: number | null): ModelCall {
  return {
    requestStartedAt,
    firstOutputAt: null,
    lastOutputAt: null,
    reasoningStreamChars: 0,
  };
}

function startModelCall(task: TaskState, now: number): ModelCall {
  // Codex may emit several tool items from one response before reporting the
  // call's usage. Keep that response as one call until usage closes it.
  if (task.currentCall) return task.currentCall;
  const requestStartedAt = task.pendingRequestStartedAt ?? now;
  task.pendingRequestStartedAt = null;
  const call = createModelCall(requestStartedAt);
  task.currentCall = call;
  return call;
}

export function startRuntimeTokenMetricsModelCall(
  identity: RuntimeTokenMetricsTurnIdentity,
  now = Date.now(),
): void {
  if (!collectionEnabled) return;
  const task = getOrCreateTask(identity, now);
  startModelCall(task, now);
}

export function recordRuntimeTokenOutput(
  identity: RuntimeTokenMetricsTurnIdentity,
  output: {
    text: string;
    reasoning: string;
    contentMode?: "append" | "delta" | "snapshot";
  },
  now = Date.now(),
): void {
  if (!collectionEnabled) return;
  if (
    output.contentMode === "snapshot" &&
    output.text.length === 0 &&
    output.reasoning.length === 0
  )
    return;
  const task = getOrCreateTask(identity, now);
  const call = task.currentCall ?? startModelCall(task, now);
  if (call.firstOutputAt === null) call.firstOutputAt = now;
  if (output.contentMode !== "snapshot") {
    call.lastOutputAt = Math.max(call.lastOutputAt ?? now, now);
    call.reasoningStreamChars += output.reasoning.length;
  }
}

export function recordRuntimeTokenOutputObserved(
  identity: RuntimeTokenMetricsTurnIdentity,
  now = Date.now(),
): void {
  if (!collectionEnabled) return;
  recordRuntimeTokenOutput(
    identity,
    { text: "", reasoning: "", contentMode: "delta" },
    now,
  );
}

export function recordRuntimeTokenToolSettled(
  identity: RuntimeTokenMetricsTurnIdentity,
  now = Date.now(),
): void {
  if (!collectionEnabled) return;
  const task = tasksByTask.get(runtimeTokenMetricsKey(identity.address));
  if (!task || task.turnId !== identity.turnId) return;
  task.pendingRequestStartedAt = now;
}

function validTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function cacheUsageFromUsage(usage: RuntimeContextUsage | null | undefined): {
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
} | null {
  const last = usage?.last;
  if (!last) return null;
  const input = validTokenCount(last.inputTokens) ? last.inputTokens : 0;
  const cached = validTokenCount(last.cachedInputTokens)
    ? last.cachedInputTokens
    : 0;
  const output = validTokenCount(last.outputTokens) ? last.outputTokens : 0;
  const uncached = cached > input ? input : Math.max(0, input - cached);
  if (cached === 0 && uncached === 0 && output === 0) return null;
  return {
    cachedInputTokens: cached,
    uncachedInputTokens: uncached,
    outputTokens: output,
  };
}

function breakdownKey(value: RuntimeTokenUsageBreakdown): string {
  return [
    value.inputTokens,
    value.cachedInputTokens,
    value.outputTokens,
    value.reasoningOutputTokens,
    value.totalTokens,
  ].join(":");
}

function isDuplicateUsage(
  task: TaskState,
  usage: RuntimeContextUsage,
): boolean {
  if (!task.lastAcceptedTotal) return false;
  return breakdownKey(task.lastAcceptedTotal) === breakdownKey(usage.total);
}

function updateTimeToFirstToken(task: TaskState, call: ModelCall): void {
  if (call.requestStartedAt === null || call.firstOutputAt === null) return;
  task.timeToFirstToken.totalMs += Math.max(
    0,
    call.firstOutputAt - call.requestStartedAt,
  );
  task.timeToFirstToken.measuredCalls += 1;
}

function hiddenReasoning(call: ModelCall, reasoningTokens: number): boolean {
  return (
    reasoningTokens > 0 &&
    call.reasoningStreamChars <
      reasoningTokens * MIN_REASONING_CHARACTERS_PER_TOKEN
  );
}

function measuredCallSpeed(
  call: ModelCall,
  usage: RuntimeContextUsage,
  completedAt: number,
): { tokens: number; durationMs: number; fallback: boolean } | null {
  // Provider output tokens already include reasoning tokens when the
  // provider reports reasoning details, so never add them again here.
  const outputTokens = validTokenCount(usage.last.outputTokens)
    ? usage.last.outputTokens
    : 0;
  if (outputTokens <= 0) return null;
  const decodeMs =
    call.firstOutputAt === null || call.lastOutputAt === null
      ? null
      : Math.max(0, call.lastOutputAt - call.firstOutputAt);
  const requestEndAt =
    call.lastOutputAt === null
      ? completedAt
      : Math.max(completedAt, call.lastOutputAt);
  const requestMs =
    call.requestStartedAt === null
      ? null
      : Math.max(0, requestEndAt - call.requestStartedAt);
  const reasoningTokens = validTokenCount(usage.last.reasoningOutputTokens)
    ? usage.last.reasoningOutputTokens
    : 0;
  const fallback =
    decodeMs === null ||
    decodeMs <= 0 ||
    hiddenReasoning(call, reasoningTokens) ||
    outputTokens > (decodeMs / 1_000) * MAX_DECODE_TOKENS_PER_SECOND;
  const durationMs = fallback ? requestMs : decodeMs;
  if (durationMs === null || durationMs <= 0) return null;
  return { tokens: outputTokens, durationMs, fallback };
}

function applyCallUsage(
  task: TaskState,
  call: ModelCall,
  usage: RuntimeContextUsage,
  completedAt: number,
): void {
  const cacheUsage = cacheUsageFromUsage(usage);
  if (!cacheUsage) return;
  task.usage.cachedInputTokens += cacheUsage.cachedInputTokens;
  task.usage.uncachedInputTokens += cacheUsage.uncachedInputTokens;
  task.usage.outputTokens += cacheUsage.outputTokens;
  task.usage.callCount += 1;
  updateTimeToFirstToken(task, call);
  const speed = measuredCallSpeed(call, usage, completedAt);
  if (!speed) return;
  task.speed.outputTokens += speed.tokens;
  task.speed.durationMs += speed.durationMs;
  task.speed.measuredCalls += 1;
  const tokensPerSecond = speed.tokens / (speed.durationMs / 1000);
  const sample = {
    call: task.usage.callCount,
    tokensPerSecond,
    estimated: speed.fallback,
  };
  task.speed.recent = [...task.speed.recent.slice(1 - HISTORY_LIMIT), sample];
  if (speed.fallback) task.speed.fallbackCalls += 1;
  else task.speed.peak = Math.max(task.speed.peak ?? 0, tokensPerSecond);
}

function cacheHitPercent(usage: UsageTotals): number | null {
  const promptTokens = usage.cachedInputTokens + usage.uncachedInputTokens;
  if (promptTokens <= 0) return null;
  return Math.min(
    100,
    Math.max(0, (usage.cachedInputTokens / promptTokens) * 100),
  );
}

function buildSnapshot(
  task: TaskState,
  now: number,
): RuntimeTokenMetricsSnapshot | null {
  const speed =
    task.speed.outputTokens > 0 && task.speed.durationMs > 0
      ? {
          tokensPerSecond:
            task.speed.outputTokens / (task.speed.durationMs / 1_000),
          recent: task.speed.recent,
          peak: task.speed.peak,
          measuredCalls: task.speed.measuredCalls,
          fallbackCalls: task.speed.fallbackCalls,
        }
      : null;
  const averageTimeToFirstTokenMs =
    task.timeToFirstToken.measuredCalls > 0
      ? task.timeToFirstToken.totalMs / task.timeToFirstToken.measuredCalls
      : null;
  const usage =
    task.usage.callCount > 0
      ? {
          cacheHitPercent: cacheHitPercent(task.usage),
          cachedInputTokens: task.usage.cachedInputTokens,
          uncachedInputTokens: task.usage.uncachedInputTokens,
          outputTokens: task.usage.outputTokens,
          callCount: task.usage.callCount,
        }
      : null;
  if (!speed && averageTimeToFirstTokenMs === null && !usage) return null;
  return {
    speed,
    averageTimeToFirstTokenMs,
    usage,
    updatedAt: now,
  };
}

function sameSnapshot(
  previous: RuntimeTokenMetricsSnapshot | null,
  next: RuntimeTokenMetricsSnapshot | null,
): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  return (
    previous.averageTimeToFirstTokenMs === next.averageTimeToFirstTokenMs &&
    previous.speed?.tokensPerSecond === next.speed?.tokensPerSecond &&
    previous.speed?.measuredCalls === next.speed?.measuredCalls &&
    previous.speed?.fallbackCalls === next.speed?.fallbackCalls &&
    previous.usage?.cacheHitPercent === next.usage?.cacheHitPercent &&
    previous.usage?.cachedInputTokens === next.usage?.cachedInputTokens &&
    previous.usage?.uncachedInputTokens === next.usage?.uncachedInputTokens &&
    previous.usage?.outputTokens === next.usage?.outputTokens &&
    previous.usage?.callCount === next.usage?.callCount
  );
}

function publishSnapshot(taskKey: string, task: TaskState, now: number): void {
  const next = buildSnapshot(task, now);
  if (sameSnapshot(task.snapshot, next)) return;
  task.snapshot = next;
  notifyListeners(taskKey);
}

export function beginRuntimeTokenMetrics(
  identity: RuntimeTokenMetricsTurnIdentity,
  baselineUsage: RuntimeContextUsage | null = null,
  now = Date.now(),
): boolean {
  if (!collectionEnabled) return false;
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const existing = tasksByTask.get(taskKey);
  const changedTurn = existing?.turnId !== identity.turnId;
  const task = getOrCreateTask(identity, now);
  if (!changedTurn) return true;
  task.lastAcceptedTotal = baselineUsage
    ? { ...baselineUsage.total }
    : task.lastAcceptedTotal;
  publishSnapshot(taskKey, task, now);
  return true;
}

/** Starts tracking a turn that began while collection was disabled. */
export function resumeRuntimeTokenMetrics(
  identity: RuntimeTokenMetricsTurnIdentity,
  baselineUsage: RuntimeContextUsage | null = null,
  now = Date.now(),
): boolean {
  if (!collectionEnabled) return false;
  const existing = tasksByTask.get(runtimeTokenMetricsKey(identity.address));
  if (existing?.turnId === identity.turnId) return true;
  return beginRuntimeTokenMetrics(identity, baselineUsage, now);
}

function takeCallForUsage(task: TaskState, now: number): ModelCall {
  const current = task.currentCall;
  if (current) {
    task.currentCall = null;
    return current;
  }
  task.pendingRequestStartedAt = now;
  return createModelCall(null);
}

export function recordRuntimeTokenUsage(
  identity: RuntimeTokenMetricsTurnIdentity,
  usage: RuntimeContextUsage,
  now = Date.now(),
): void {
  if (!collectionEnabled) return;
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const task = tasksByTask.get(taskKey);
  if (!task || task.turnId !== identity.turnId) return;
  if (isDuplicateUsage(task, usage)) return;
  task.lastAcceptedTotal = { ...usage.total };
  const call = takeCallForUsage(task, now);
  applyCallUsage(task, call, usage, now);
  publishSnapshot(taskKey, task, now);
}

export function settleRuntimeTokenMetrics(
  identity: RuntimeTokenMetricsTurnIdentity,
  now = Date.now(),
): void {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const task = tasksByTask.get(taskKey);
  if (!task || task.turnId !== identity.turnId) return;
  task.currentCall = null;
  task.pendingRequestStartedAt = null;
  publishSnapshot(taskKey, task, now);
}

export function formatCacheHitPercent(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  if (value >= 100) return "100";
  for (let decimals = 0; decimals < 3; decimals += 1) {
    const factor = 10 ** decimals;
    const rounded = Math.round(value * factor) / factor;
    if (rounded < 100) return rounded.toFixed(decimals);
  }
  return (Math.floor(value * 1000) / 1000).toFixed(3).replace(/\.?0+$/, "");
}

export function clearRuntimeTokenMetrics(address: RuntimeTaskAddress): void {
  const taskKey = runtimeTokenMetricsKey(address);
  tasksByTask.delete(taskKey);
  notifyListeners(taskKey);
}

export function clearRuntimeTokenMetricsForTests(): void {
  tasksByTask.clear();
  listenersByTask.clear();
  collectionEnabled = false;
}

export function getRuntimeTokenMetrics(
  address: RuntimeTaskAddress | null | undefined,
): RuntimeTokenMetricsSnapshot | null {
  if (!address) return null;
  return tasksByTask.get(runtimeTokenMetricsKey(address))?.snapshot ?? null;
}

export function subscribeRuntimeTokenMetrics(
  address: RuntimeTaskAddress | null | undefined,
  listener: () => void,
): () => void {
  if (!address) return () => {};
  const taskKey = runtimeTokenMetricsKey(address);
  const listeners = listenersByTask.get(taskKey) ?? new Set<() => void>();
  listeners.add(listener);
  listenersByTask.set(taskKey, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByTask.delete(taskKey);
  };
}
