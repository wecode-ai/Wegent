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
    child.once("exit", (code, signal) =>
      report(`exit=${code} signal=${signal}`),
    );
  });
});
