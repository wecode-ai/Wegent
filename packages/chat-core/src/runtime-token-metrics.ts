import type { RuntimeContextUsage, RuntimeTaskAddress } from "./runtime";

export type RuntimeTokenMetricsPhase = "streaming" | "settled";

export interface RuntimeTokenMetricsSnapshot {
  turnId: string;
  phase: RuntimeTokenMetricsPhase;
  /** Whether the current model call has produced at least one delta. */
  outputStarted: boolean;
  tokensPerSecond: number | null;
  cacheHitPercent: number | null;
  cachedInputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  updatedAt: number;
}

export interface RuntimeTokenMetricsTurnIdentity {
  address: RuntimeTaskAddress;
  turnId: string;
}

interface OutputBucket {
  at: number;
  tokens: number;
}

interface CacheUsage {
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
}

interface TurnState {
  turnId: string;
  firstDeltaAt: number | null;
  lastDeltaAt: number | null;
  lastOutputCompletedAt: number | null;
  lastUsageAt: number | null;
  outputStarted: boolean;
  lastTokensPerSecond: number | null;
  /**
   * Whether cacheUsage was measured for the current model call. A window reset
   * keeps the previous usage for the cache rate, but that usage must not be
   * divided by the new call's elapsed time.
   */
  usageInCurrentCall: boolean;
  /**
   * Last positive speed of any model call in this turn. It outlives the
   * per-call window resets so a cancelled follow-up call cannot erase the only
   * measurement the turn produced.
   */
  lastPositiveTokensPerSecond: number | null;
  liveWindow: OutputBucket[];
  cacheUsage: CacheUsage | null;
  lastPublishAt: number;
}

const LIVE_WINDOW_MS = 1_000;
const LIVE_BUCKET_MS = 250;
const STREAMING_PUBLISH_INTERVAL_MS = 1_000;
const MAX_OUTPUT_BUCKETS = Math.ceil(LIVE_WINDOW_MS / LIVE_BUCKET_MS) + 1;
const MAX_RETAINED_TASKS = 64;
const FIRST_SPEED_SAMPLE_MS = 250;
const MAX_TOKENS_PER_SECOND = 3_000;
const MAX_ESTIMATED_TEXT_CHARS = 512;

function estimateTextTokens(text: string): number {
  const boundedLength = text.length;
  const sampleStride = Math.max(
    1,
    Math.ceil(boundedLength / MAX_ESTIMATED_TEXT_CHARS),
  );
  let tokens = 0;
  let sampledChars = 0;
  for (let index = 0; index < boundedLength; index += sampleStride) {
    sampledChars += 1;
    const codePoint = text.codePointAt(index) ?? 0;
    if (codePoint <= 0x20) continue;
    const isCjk =
      (codePoint >= 0x3000 && codePoint <= 0x303f) ||
      (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
      (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xff00 && codePoint <= 0xffef);
    tokens += isCjk ? 1 : 0.25;
  }
  return sampledChars === 0 ? 0 : (tokens / sampledChars) * boundedLength;
}

const turnsByTask = new Map<string, TurnState>();
const listenersByTask = new Map<string, Set<() => void>>();
const snapshotsByTask = new Map<string, RuntimeTokenMetricsSnapshot>();
const pendingPublishTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingPublishDeadlines = new Map<string, number>();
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

export function runtimeTokenMetricsTaskHasListeners(
  address: RuntimeTaskAddress,
): boolean {
  return hasListeners(runtimeTokenMetricsKey(address));
}

function clearAllRuntimeTokenMetrics(): void {
  pendingPublishTimers.forEach((timer) => clearTimeout(timer));
  pendingPublishTimers.clear();
  pendingPublishDeadlines.clear();
  turnsByTask.clear();
  snapshotsByTask.clear();
  listenersByTask.forEach((listeners) =>
    listeners.forEach((listener) => listener()),
  );
}

function clearTaskState(taskKey: string): void {
  turnsByTask.delete(taskKey);
  snapshotsByTask.delete(taskKey);
  clearPublishTimer(taskKey);
}

function touchTask(taskKey: string): void {
  const turn = turnsByTask.get(taskKey);
  if (!turn) return;
  turnsByTask.delete(taskKey);
  turnsByTask.set(taskKey, turn);
  while (turnsByTask.size > MAX_RETAINED_TASKS) {
    const oldest = turnsByTask.keys().next().value;
    if (oldest === undefined) break;
    clearTaskState(oldest);
    listenersByTask.get(oldest)?.forEach((listener) => listener());
  }
}

function hasListeners(taskKey: string): boolean {
  return (listenersByTask.get(taskKey)?.size ?? 0) > 0;
}

function publish(taskKey: string, snapshot: RuntimeTokenMetricsSnapshot): void {
  const previous = snapshotsByTask.get(taskKey);
  snapshotsByTask.delete(taskKey);
  snapshotsByTask.set(taskKey, snapshot);
  while (snapshotsByTask.size > MAX_RETAINED_TASKS) {
    const oldest = snapshotsByTask.keys().next().value;
    if (oldest === undefined) break;
    snapshotsByTask.delete(oldest);
  }
  if (
    !previous ||
    previous.turnId !== snapshot.turnId ||
    previous.phase !== snapshot.phase ||
    previous.outputStarted !== snapshot.outputStarted ||
    previous.cachedInputTokens !== snapshot.cachedInputTokens ||
    previous.uncachedInputTokens !== snapshot.uncachedInputTokens ||
    previous.outputTokens !== snapshot.outputTokens ||
    displaySignature(previous) !== displaySignature(snapshot)
  )
    listenersByTask.get(taskKey)?.forEach((listener) => listener());
}

function displaySignature(snapshot: RuntimeTokenMetricsSnapshot): string {
  const speed =
    snapshot.phase === "streaming" && !snapshot.outputStarted
      ? "waiting"
      : snapshot.tokensPerSecond === null
        ? "empty"
        : snapshot.tokensPerSecond === 0
          ? "0"
          : snapshot.tokensPerSecond < 10
            ? snapshot.tokensPerSecond.toFixed(1)
            : String(Math.round(snapshot.tokensPerSecond));
  const cache = formatDisplayPercent(snapshot.cacheHitPercent);
  return `${snapshot.phase}:${speed}:${cache}:${snapshot.cachedInputTokens}:${snapshot.uncachedInputTokens}:${snapshot.outputTokens}`;
}

function formatDisplayPercent(value: number | null): string {
  const formatted = formatCacheHitPercent(value);
  return formatted === null ? "empty" : formatted;
}

/**
 * Formats a cache-hit percentage for display. Only a true full hit reads as
 * 100%, so a near-total hit keeps showing the remaining uncached share.
 */
export function formatCacheHitPercent(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  if (value >= 100) return "100";
  for (let decimals = 0; decimals < 3; decimals += 1) {
    const factor = 10 ** decimals;
    const rounded = Math.round(value * factor) / factor;
    if (rounded < 100) return rounded.toFixed(decimals);
  }
  // Rounding to three decimals must not invent a full hit, so truncate
  // the remaining fraction instead of rounding it up to 100.
  return (Math.floor(value * 1000) / 1000).toFixed(3).replace(/\.?0+$/, "");
}

function clearPublishTimer(taskKey: string): void {
  const timer = pendingPublishTimers.get(taskKey);
  if (timer !== undefined) clearTimeout(timer);
  pendingPublishTimers.delete(taskKey);
  pendingPublishDeadlines.delete(taskKey);
}

function publishNow(
  identity: RuntimeTokenMetricsTurnIdentity,
  turn: TurnState,
  phase: RuntimeTokenMetricsPhase,
  now: number,
): void {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  clearPublishTimer(taskKey);
  // A settled snapshot outlives the component that produced it, and the turn
  // start must overwrite the previous turn's snapshot before any delta exists.
  // Visibility changes unmount the indicator without settling the turn, so the
  // value has to be there when it remounts.
  const listeners = listenersByTask.get(taskKey);
  if (!listeners?.size) {
    // Nothing is rendering this task. Drop any snapshot left over from an
    // earlier turn so a composer that mounts later starts from this turn's
    // state instead of the previous turn's final numbers.
    if (phase === "streaming") snapshotsByTask.delete(taskKey);
    else publish(taskKey, buildSnapshot(turn, phase, now));
    turn.lastPublishAt = now;
    return;
  }
  publish(taskKey, buildSnapshot(turn, phase, now));
  turn.lastPublishAt = now;
}

function scheduleStreamingPublish(
  identity: RuntimeTokenMetricsTurnIdentity,
  turn: TurnState,
  now: number,
): void {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  if (!hasListeners(taskKey)) return;
  const regularDelay = Math.max(
    0,
    STREAMING_PUBLISH_INTERVAL_MS - (now - turn.lastPublishAt),
  );
  const idleDelay =
    turn.lastDeltaAt === null
      ? regularDelay
      : Math.max(0, turn.lastDeltaAt + LIVE_WINDOW_MS - now);
  const firstWindowDelay =
    turn.firstDeltaAt === null
      ? regularDelay
      : now - turn.firstDeltaAt < FIRST_SPEED_SAMPLE_MS
        ? Math.max(0, turn.firstDeltaAt + FIRST_SPEED_SAMPLE_MS - now)
        : regularDelay;
  const delay = Math.min(regularDelay, idleDelay, firstWindowDelay);
  const deadline = now + delay;
  const pendingDeadline = pendingPublishDeadlines.get(taskKey);
  if (pendingDeadline !== undefined && pendingDeadline <= deadline) return;
  const timer = setTimeout(() => {
    pendingPublishTimers.delete(taskKey);
    pendingPublishDeadlines.delete(taskKey);
    if (turnsByTask.get(taskKey) !== turn) return;
    const publishedAt = Date.now();
    publish(taskKey, buildSnapshot(turn, "streaming", publishedAt));
    turn.lastPublishAt = publishedAt;
    if (
      turn.lastDeltaAt !== null &&
      publishedAt - turn.lastDeltaAt < LIVE_WINDOW_MS
    )
      scheduleStreamingPublish(identity, turn, publishedAt);
  }, delay);
  const previousTimer = pendingPublishTimers.get(taskKey);
  if (previousTimer !== undefined) clearTimeout(previousTimer);
  pendingPublishTimers.set(taskKey, timer);
  // Recording the deadline is what lets the guard above reject a replacement
  // that would publish no earlier than the pending one. Without it every delta
  // tore down and rebuilt the timer.
  pendingPublishDeadlines.set(taskKey, deadline);
}

function createTurn(turnId: string, now: number): TurnState {
  return {
    turnId,
    firstDeltaAt: null,
    lastDeltaAt: null,
    lastOutputCompletedAt: null,
    lastUsageAt: null,
    outputStarted: false,
    lastTokensPerSecond: null,
    lastPositiveTokensPerSecond: null,
    usageInCurrentCall: false,
    liveWindow: [],
    cacheUsage: null,
    lastPublishAt: now,
  };
}

function ensureTurn(
  identity: RuntimeTokenMetricsTurnIdentity,
  now: number,
): TurnState {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const current = turnsByTask.get(taskKey);
  if (current?.turnId === identity.turnId) {
    touchTask(taskKey);
    return current;
  }
  clearPublishTimer(taskKey);
  const turn = createTurn(identity.turnId, now);
  turnsByTask.set(taskKey, turn);
  touchTask(taskKey);
  return turn;
}

function addOutput(turn: TurnState, tokens: number, now: number): void {
  if (tokens <= 0) return;
  turn.lastDeltaAt = now;
  if (turn.firstDeltaAt === null) turn.firstDeltaAt = now;
  const bucketStart = Math.floor(now / LIVE_BUCKET_MS) * LIVE_BUCKET_MS;
  const last = turn.liveWindow.at(-1);
  if (last?.at === bucketStart) last.tokens += tokens;
  else turn.liveWindow.push({ at: bucketStart, tokens });
  while (turn.liveWindow.length > MAX_OUTPUT_BUCKETS) turn.liveWindow.shift();
}

export function resetRuntimeTokenMetricsOutputWindow(
  identity: RuntimeTokenMetricsTurnIdentity,
  now = Date.now(),
): void {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const turn = turnsByTask.get(taskKey);
  if (!turn || turn.turnId !== identity.turnId) return;
  const wasStreaming = turn.outputStarted || turn.liveWindow.length > 0;
  clearPublishTimer(taskKey);
  // Publish once for each model call, including the first 250ms sample.
  // Keeping lastDeltaAt lets the next delta own the new speed window.
  turn.lastPublishAt = now - STREAMING_PUBLISH_INTERVAL_MS;
  turn.firstDeltaAt = null;
  turn.lastOutputCompletedAt = null;
  turn.lastUsageAt = null;
  turn.lastTokensPerSecond = null;
  turn.liveWindow = [];
  turn.outputStarted = false;
  turn.usageInCurrentCall = false;
  // An empty block can start the next model call without any delta. Publishing
  // the reset immediately keeps the indicator showing the waiting state instead
  // of the previous call's speed.
  if (wasStreaming && hasListeners(taskKey))
    publish(taskKey, buildSnapshot(turn, "streaming", now));
}

function pruneLiveWindow(turn: TurnState, now: number): void {
  const cutoff = now - LIVE_WINDOW_MS;
  // A bucket timestamp is the start of its interval, so the bucket only leaves
  // the window once its whole interval is older than the cutoff.
  while (
    turn.liveWindow.length > 0 &&
    turn.liveWindow[0].at + LIVE_BUCKET_MS <= cutoff
  )
    turn.liveWindow.shift();
}

function observeTokensPerSecond(turn: TurnState, now: number): number | null {
  if (turn.firstDeltaAt === null || turn.lastDeltaAt === null) return null;
  const firstDeltaAge = now - turn.firstDeltaAt;
  if (firstDeltaAge < FIRST_SPEED_SAMPLE_MS) return null;
  if (now - turn.lastDeltaAt >= LIVE_WINDOW_MS) return 0;
  pruneLiveWindow(turn, now);
  if (turn.liveWindow.length === 0) return 0;
  const elapsed =
    firstDeltaAge < LIVE_WINDOW_MS ? firstDeltaAge : LIVE_WINDOW_MS;
  const tokens = turn.liveWindow.reduce(
    (sum, sample) => sum + sample.tokens,
    0,
  );
  turn.lastTokensPerSecond = Math.min(
    MAX_TOKENS_PER_SECOND,
    tokens / (elapsed / 1000),
  );
  if (turn.lastTokensPerSecond > 0)
    turn.lastPositiveTokensPerSecond = turn.lastTokensPerSecond;
  return turn.lastTokensPerSecond;
}

function settledTokensPerSecond(turn: TurnState): number | null {
  if (turn.lastTokensPerSecond !== null) return turn.lastTokensPerSecond;
  // The short-call fallback needs usage from this call. Usage carried over from
  // a previous call would divide old output tokens by the new call's duration.
  if (
    turn.outputStarted &&
    turn.usageInCurrentCall &&
    turn.firstDeltaAt !== null
  ) {
    const outputTokens = turn.cacheUsage?.outputTokens;
    const completedAt =
      turn.lastOutputCompletedAt ?? turn.lastUsageAt ?? turn.lastDeltaAt;
    if (
      validTokenCount(outputTokens) &&
      outputTokens > 0 &&
      completedAt !== null
    ) {
      // A zero-width measurement (output and completion in the same instant)
      // cannot be turned into a rate. Rounding it up to 1ms would fabricate a
      // ceiling-speed sample, so fall through to the retained value instead.
      const elapsedMs = completedAt - turn.firstDeltaAt;
      if (elapsedMs > 0) {
        const measured = Math.min(
          MAX_TOKENS_PER_SECOND,
          outputTokens / (elapsedMs / 1_000),
        );
        if (measured > 0) turn.lastPositiveTokensPerSecond = measured;
        return measured;
      }
    }
  }
  // A follow-up model call that never produced output must not erase the
  // measurement the turn already published.
  return turn.lastPositiveTokensPerSecond;
}

function validTokenCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function cacheUsageFromUsage(
  usage: RuntimeContextUsage | null | undefined,
): CacheUsage | null {
  const last = usage?.last;
  if (!last) return null;
  const input = validTokenCount(last.inputTokens) ? last.inputTokens : 0;
  const cached = validTokenCount(last.cachedInputTokens)
    ? last.cachedInputTokens
    : 0;
  const output = validTokenCount(last.outputTokens) ? last.outputTokens : 0;
  // Providers differ on whether inputTokens includes cached tokens. Keep the
  // denominator valid for both conventions without admitting impossible usage.
  const uncached = cached > input ? input : Math.max(0, input - cached);
  if (cached === 0 && uncached === 0 && output === 0) return null;
  return {
    cachedInputTokens: cached,
    uncachedInputTokens: uncached,
    outputTokens: output,
  };
}

function cacheHitPercent(usage: CacheUsage | null): number | null {
  if (!usage) return null;
  const denominator = usage.cachedInputTokens + usage.uncachedInputTokens;
  if (denominator <= 0) return null;
  return Math.min(
    100,
    Math.max(0, (usage.cachedInputTokens / denominator) * 100),
  );
}

function buildSnapshot(
  turn: TurnState,
  phase: RuntimeTokenMetricsPhase,
  now: number,
): RuntimeTokenMetricsSnapshot {
  return {
    turnId: turn.turnId,
    phase,
    outputStarted: turn.outputStarted,
    tokensPerSecond:
      phase === "settled"
        ? settledTokensPerSecond(turn)
        : observeTokensPerSecond(turn, now),
    cacheHitPercent: cacheHitPercent(turn.cacheUsage),
    cachedInputTokens: turn.cacheUsage?.cachedInputTokens ?? null,
    uncachedInputTokens: turn.cacheUsage?.uncachedInputTokens ?? null,
    outputTokens: turn.cacheUsage?.outputTokens ?? null,
    updatedAt: now,
  };
}

export function beginRuntimeTokenMetrics(
  identity: RuntimeTokenMetricsTurnIdentity,
  baselineUsage: RuntimeContextUsage | null = null,
  now = Date.now(),
): boolean {
  if (!collectionEnabled) return false;
  // Track the new turn even without a listener, and reset any settled snapshot
  // from an earlier turn. Otherwise a composer that was hidden when this turn
  // started would show the previous turn's speed until it produced output.
  const turn = ensureTurn(identity, now);
  turn.cacheUsage = cacheUsageFromUsage(baselineUsage);
  publishNow(identity, turn, "streaming", now);
  return true;
}

/**
 * Starts tracking a turn that began while collection was disabled. Callers use
 * this when the preference is re-enabled mid-turn so usage and output for the
 * running turn are not dropped.
 */
export function resumeRuntimeTokenMetrics(
  identity: RuntimeTokenMetricsTurnIdentity,
  baselineUsage: RuntimeContextUsage | null = null,
  now = Date.now(),
): boolean {
  if (!collectionEnabled) return false;
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const existing = turnsByTask.get(taskKey);
  if (existing?.turnId === identity.turnId) return true;
  const turn = ensureTurn(identity, now);
  turn.cacheUsage = cacheUsageFromUsage(baselineUsage);
  if (hasListeners(taskKey))
    publish(taskKey, buildSnapshot(turn, "streaming", now));
  else snapshotsByTask.delete(taskKey);
  return true;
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
  const taskKey = runtimeTokenMetricsKey(identity.address);
  if (!hasListeners(taskKey)) return;
  // Completed snapshots repeat already streamed content. Counting them would
  // inflate the estimate and create a false burst near the end of a turn.
  if (output.contentMode === "snapshot") {
    const turn = turnsByTask.get(taskKey);
    if (turn?.turnId === identity.turnId) turn.lastOutputCompletedAt = now;
    return;
  }
  const turn = ensureTurn(identity, now);
  const tokens =
    estimateTextTokens(output.text) + estimateTextTokens(output.reasoning);
  if (tokens <= 0) return;
  const startsModelCall = !turn.outputStarted;
  addOutput(turn, tokens, now);
  turn.outputStarted = true;
  // A brand-new model call gets its first snapshot and a 250ms sample without
  // bypassing the scheduler for every delta or usage update.
  if (startsModelCall) {
    publish(taskKey, buildSnapshot(turn, "streaming", now));
    turn.lastPublishAt = now;
  }
  scheduleStreamingPublish(identity, turn, now);
}

export function recordRuntimeTokenUsage(
  identity: RuntimeTokenMetricsTurnIdentity,
  usage: RuntimeContextUsage,
  now = Date.now(),
): void {
  if (!collectionEnabled) return;
  const taskKey = runtimeTokenMetricsKey(identity.address);
  if (!hasListeners(taskKey)) return;
  const cacheUsage = cacheUsageFromUsage(usage);
  if (!cacheUsage) return;
  const turn = turnsByTask.get(taskKey);
  if (!turn || turn.turnId !== identity.turnId) return;
  turn.cacheUsage = cacheUsage;
  turn.lastUsageAt = now;
  turn.usageInCurrentCall = true;
  scheduleStreamingPublish(identity, turn, now);
}

export function settleRuntimeTokenMetrics(
  identity: RuntimeTokenMetricsTurnIdentity,
  now = Date.now(),
): void {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const turn = turnsByTask.get(taskKey);
  if (!turn || turn.turnId !== identity.turnId) return;
  publishNow(identity, turn, "settled", now);
  turnsByTask.delete(taskKey);
  clearPublishTimer(taskKey);
}

export function clearRuntimeTokenMetrics(address: RuntimeTaskAddress): void {
  const taskKey = runtimeTokenMetricsKey(address);
  clearTaskState(taskKey);
  listenersByTask.get(taskKey)?.forEach((listener) => listener());
}

export function clearRuntimeTokenMetricsForTests(): void {
  clearAllRuntimeTokenMetrics();
  listenersByTask.clear();
  collectionEnabled = false;
}

export function getRuntimeTokenMetrics(
  address: RuntimeTaskAddress | null | undefined,
): RuntimeTokenMetricsSnapshot | null {
  if (!address) return null;
  return snapshotsByTask.get(runtimeTokenMetricsKey(address)) ?? null;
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
  const turn = turnsByTask.get(taskKey);
  if (turn)
    scheduleStreamingPublish(
      { address, turnId: turn.turnId },
      turn,
      Date.now(),
    );
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    listenersByTask.delete(taskKey);
    clearPublishTimer(taskKey);
  };
}
