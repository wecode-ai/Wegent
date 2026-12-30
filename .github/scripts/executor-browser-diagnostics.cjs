// Observe the browser process without logging launch arguments or browser stderr.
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

// Keep only the first Chromium fatal source location. Launch arguments and
// free-form diagnostics can contain URLs or credentials. A header may span reads.
function watchFatal(child) {
  let tail = "";
  const observe = (chunk) => {
    const text = tail + chunk.toString();
    const match =
      /^\[[\d:./-]+:FATAL:(?:[\w./-]+\/)?([\w-]{1,96}\.(?:cc|cpp|h))(?::(\d{1,7})|\((\d{1,7})\))\]/m.exec(text);
    if (!match) {
      tail = text.slice(-256);
      return;
    }
    child.stderr.off("data", observe);
    const [, file, line, legacyLine] = match;
    console.error("[executor-browser]", child.pid, "fatal", `${file}:${line || legacyLine}`);
  };
  child.stderr?.on("data", observe);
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
    watchFatal(child);
    report("started");
    child.once("exit", (code, signal) =>
      report(`exit=${code} signal=${signal}`),
    );
  });
});
