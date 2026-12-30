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

// Chromium's suffix can contain page text, URLs and credentials. Only accept
// native fatal prefixes, never text from console messages or command lines.
function fatalSignature(line) {
  const match =
    /^\[(?:(\d+):\d+:)?\d{4}\/\d{6}(?:\.\d+)?:FATAL:(?:[a-z0-9_.-]+\/)*([a-z0-9_]{1,80}\.(?:cc|cpp|c|h|mm))(?::(\d+)|\((\d+)\))\]/.exec(
      line,
    );
  if (!match) return;
  const category =
    [
      ["out-of-space", "No space left on device"],
      ["out-of-memory", "Cannot allocate memory"],
      ["file-limit", "Too many open files"],
      ["resource-limit", "Resource temporarily unavailable"],
      ["check-failed", "Check failed:"],
    ].find(([, text]) => line.includes(text))?.[0] ?? "fatal";
  return `pid=${match[1] ?? "unknown"} source=${match[2]}:${match[3] ?? match[4]} reason=${category}`;
}

function observeFatal(child) {
  if (!child.stderr) return;
  let prefix = "";
  let failure;
  // Limit each line even when the browser streams a large, unterminated message.
  child.stderr.on("data", (chunk) => {
    if (failure) return;
    const data = chunk.toString();
    for (let start = 0; start < data.length; ) {
      const newline = data.indexOf("\n", start);
      const end = newline < 0 ? data.length : newline;
      prefix += data.slice(start, Math.min(end, start + 512 - prefix.length));
      if (newline < 0) break;
      failure = fatalSignature(prefix);
      prefix = "";
      if (failure) return;
      start = newline + 1;
    }
  });
  // The last stderr bytes may arrive after the process exit event.
  child.once("close", (code, signal) => {
    if (code === 0 && !signal) return;
    console.error(
      "[executor-browser]",
      basename(child.spawnfile),
      child.pid,
      failure ?? fatalSignature(prefix) ?? "no-fatal-marker",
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
    observeFatal(child);
    child.once("exit", (code, signal) =>
      report(`exit=${code} signal=${signal}`),
    );
  });
});
