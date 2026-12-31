// Observe the browser process without logging launch arguments or raw browser stderr.
const { subscribe } = require("node:diagnostics_channel");
const { readFileSync } = require("node:fs");
const { basename } = require("node:path");

function counters(file) {
  try {
    return readFileSync("/sys/fs/cgroup/" + file, "utf8")
      .split("\n")
      .filter((line) => /^(oom|oom_kill|max) [0-9]+$/.test(line))
      .join(", ");
  } catch {
    return "unavailable";
  }
}

// Chromium's suffix may include page text, URLs or credentials. Match only
// native headers, then classify the rest without printing it.
function nativeMarker(line, browserPid) {
  const match =
    /^\[(?:(\d{1,10}):\d{1,10}:)?\d{4}\/\d{6}(?:\.\d+)?:(FATAL|ERROR|WARNING):(?:[a-z0-9_.-]+\/)*([a-z0-9_]{1,80}\.(?:cc|cpp|c|h|mm))(?::(\d{1,8})|\((\d{1,8})\))\]/.exec(
      line,
    );
  if (!match) return;
  const [, pid, level, file, colon, parens] = match;
  const networkError = file === "ssl_client_socket_impl.cc" && /net_error (-\d{1,4})\b/.exec(line);
  const category = networkError ? "tls-" + networkError[1].slice(1) :
    [
      ["out-of-space", "No space left on device"],
      ["out-of-memory", "Cannot allocate memory"],
      ["file-limit", "Too many open files"],
      ["resource-limit", "Resource temporarily unavailable"],
      ["check-failed", "Check failed:"],
    ].find(([, text]) => line.includes(text))?.[0] ?? "unclassified";
  const browser = pid === browserPid;
  if (level === "WARNING") {
    return { level, browser, source: file + ":" + (colon ?? parens) };
  }
  if (level === "ERROR") {
    const origin = !pid ? "unknown" : browser ? "browser" : "other";
    return {
      source: safeSource(file, colon ?? parens),
      level,
      browser,
      priority: category === "unclassified" ? 0 : networkError ? 1 : 2,
      label: "origin=" + origin + " reason=" + category,
    };
  }
  return {
    browser,
    level,
    label: `pid=${pid ?? "unknown"} source=${file}:${colon ?? parens} reason=${category}`,
  };
}

// Never echo arbitrary names from stderr, even if a line resembles a native header.
const nativeSources = new Set([
  "cert_verify_proc_builtin.cc", "ssl_client_socket_impl.cc", "ssl_client_socket.cc",
  "service_worker_context_core.cc", "service_worker_registration.cc", "indexed_db_factory.cc",
  "bus.cc", "object_proxy.cc", "network_service_instance_impl.cc",
  "gpu_process_host.cc", "gpu_data_manager_impl_private.cc", "command_buffer_proxy_impl.cc",
  "platform_thread_posix.cc", "zygote_host_impl_linux.cc", "process_singleton_posix.cc",
  "shared_memory_switch.cc", "platform_shared_memory_region_posix.cc", "file_posix.cc",
  "render_process_host_impl.cc", "render_frame_host_impl.cc", "navigation_request.cc",
  "service_worker_version.cc", "web_contents_impl.cc", "child_process_launcher_helper_linux.cc",
]);

function safeSource(file, line) {
  return nativeSources.has(file) ? file + ":" + line : "unknown";
}

function observeStderr(child) {
  if (!child.stderr) return;
  const browserPid = String(child.pid);
  const counts = { bytes: 0, lines: 0, truncated: 0, v8Fatal: 0, signals: 0 };
  const markers = { FATAL: undefined, ERROR: undefined };
  const recentErrors = [];
  let signalSeen = false;
  let stackEnded = false;
  const frames = new Map();
  const sources = new Set();
  let prefix = "";
  let truncated = false;
  function finishLine() {
    counts.lines++;
    if (truncated) counts.truncated++;
    if (/^# Fatal error\b/.test(prefix)) counts.v8Fatal++;
    if (/^Received signal \d+\b/.test(prefix)) counts.signals++;
    const marker = nativeMarker(prefix, browserPid);
    // Never emit native message text, command lines, absolute addresses or paths.
    if (/^Received signal 5\b/.test(prefix)) signalSeen = true;
    if (prefix.startsWith("[end of stack trace]")) stackEnded = true;
    if (signalSeen && !stackEnded && frames.size < 5) {
      const frame =
        /^#(\d{1,3})\s+0x[\da-f]+\s+\((?:[^()\s]+\/)?(?:chrome-headless-shell|chrome|chromium|headless_shell|chrome_headless_shell)\+0x([\da-f]{1,12})\)/i.exec(prefix);
      if (frame) frames.set(frame[1], frame[2]);
    }
    if (marker?.level === "WARNING") {
      if (marker.browser) {
        sources.delete(marker.source);
        sources.add(marker.source);
        if (sources.size > 4) sources.delete(sources.values().next().value);
      }
    } else if (marker) {
      // Keep the final distinct errors as well as the highest priority marker.
      // A startup warning otherwise masks later errors before a silent SIGTRAP.
      if (marker.level === "ERROR") {
        const label = marker.label + " source=" + marker.source;
        if (recentErrors.at(-1) !== label) {
          if (recentErrors.length === 4) recentErrors.shift();
          recentErrors.push(label);
        }
      }
      // Subprocesses share stderr. Prefer the browser's own marker.
      const previous = markers[marker.level];
      if (
        !previous ||
        (!previous.browser && marker.browser) ||
        (marker.browser === previous.browser && marker.priority > previous.priority)
      ) {
        markers[marker.level] = marker;
      }
    }
    prefix = "";
    truncated = false;
  }
  child.stderr.on("data", (chunk) => {
    counts.bytes += chunk.length;
    // Native prefixes are ASCII. One character per byte keeps the cap and
    // truncation counts independent of how UTF-8 sequences were split.
    const data = chunk.toString("latin1");
    for (let start = 0; start < data.length; ) {
      const newline = data.indexOf("\n", start);
      const end = newline < 0 ? data.length : newline;
      const limit = start + 512 - prefix.length;
      if (end > limit) truncated = true;
      prefix += data.slice(start, Math.min(end, limit));
      if (newline < 0) break;
      finishLine();
      start = newline + 1;
    }
  });
  // The last stderr bytes may arrive after the process exit event.
  child.once("close", (code, signal) => {
    if (code === 0 && !signal) return;
    if (prefix) finishLine();
    console.error(
      "[executor-browser]",
      basename(child.spawnfile),
      child.pid,
      markers.FATAL?.label ?? "no-fatal-marker",
      "error-marker",
      markers.ERROR?.label ?? "none",
      JSON.stringify({ ...counts, signalSeen, stackEnded, frames: [...frames], sources: [...sources], recentErrors }),
    );
  });
}

subscribe("child_process", ({ process: child }) => {
  child.once("spawn", () => {
    if (
      !/^(chrome|chromium|chrome-headless-shell|chrome_headless_shell|headless_shell)$/.test(
        basename(child.spawnfile),
      )
    )
      return;
    const report = (event) => {
      console.error(
        "[executor-browser]",
        new Date().toISOString(),
        child.pid,
        event,
        "memory.events",
        counters("memory.events"),
        "pids.events",
        counters("pids.events"),
      );
    };
    report("started");
    observeStderr(child);
    child.once("exit", (code, signal) =>
      report(`exit=${code} signal=${signal}`),
    );
  });
});
