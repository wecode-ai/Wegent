import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { runtimeArtifact } from "./runtime-artifact.mjs";

const repository = "wecode-ai/Wegent";
const manifest = "backend-rs-runtime-manifest.json";
const bundles = [
  ["backend-rs-e2e-runtime", ["wegent-backend-rs"]],
  [
    "backend-rs-e2e-attachments",
    ["attachment-s3-e2e", "attachment-hosting-e2e"],
  ],
];

async function github(path) {
  assert(process.env.GITHUB_TOKEN);
  return fetch(`https://api.github.com/repos/${repository}/actions/${path}`, {
    headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
    signal: AbortSignal.timeout(path.endsWith("/zip") ? 120000 : 15000),
  });
}

// Transport errors make the cache unavailable. Invalid metadata, local I/O
// errors and integrity failures must still fail the job.
async function optionalTransfer(operation) {
  try {
    return await operation();
  } catch (error) {
    if (
      error.name !== "TimeoutError" &&
      error.name !== "AbortError" &&
      !(error instanceof TypeError && error.cause)
    )
      throw error;
    console.warn("GitHub artifact transfer interrupted, building from source");
    return null;
  }
}

async function lookup(request, path) {
  const response = await request(path);
  if (
    !response ||
    [404, 410, 429].includes(response.status) ||
    response.status >= 500
  )
    return null;
  assert(response.ok, `GitHub Actions returned ${response.status}`);
  return response;
}

async function candidates(event, request, required) {
  const { head, base, number } = event.pull_request;
  const { before } = event;
  assert.equal(event.repository.full_name, repository);
  assert.equal(event.repository.id, base.repo.id);
  assert.equal(head.repo.fork, true);
  assert.notEqual(head.repo.id, base.repo.id);
  assert.equal(event.action, "synchronize");
  assert.equal(event.after, head.sha);
  assert.notEqual(before, head.sha);
  assert.match(before, /^[a-f0-9]{40}$/);
  const response = await lookup(
    request,
    `workflows/e2e-tests.yml/runs?event=pull_request&head_sha=${before}&per_page=10`,
  );
  if (!response) return null;
  const { workflow_runs } = await response.json();
  const run = workflow_runs.find(
    (r) =>
      r.head_sha === before &&
      r.head_repository?.id === head.repo.id &&
      r.repository.id === base.repo.id &&
      r.head_branch === head.ref &&
      ["opened", "ready_for_review", "reopened", "synchronize"].some(
        (action) => r.display_title === `E2E Tests · PR #${number} · ${action}`,
      ) &&
      r.path === ".github/workflows/e2e-tests.yml" &&
      r.event === "pull_request" &&
      r.run_attempt === 1 &&
      r.status === "completed" &&
      r.conclusion === "success",
  );
  if (!run) return null;
  assert(Number.isSafeInteger(run.id) && run.id > 0);
  const [jobs, artifacts] = await Promise.all([
    lookup(request, `runs/${run.id}/attempts/1/jobs?per_page=100`),
    lookup(request, `runs/${run.id}/artifacts?per_page=100`),
  ]);
  if (!jobs || !artifacts) return null;
  const job = (await jobs.json()).jobs.find(
    (j) => j.name === "Build Backend Rust E2E Runtime",
  );
  if (
    !job ||
    job.run_id !== run.id ||
    job.head_sha !== before ||
    job.conclusion !== "success"
  )
    return null;
  const passed = (name) =>
    job.steps.some((s) => s.name === name && s.conclusion === "success");
  if (
    !passed("Describe Backend Rust E2E artifact") ||
    !passed("Upload Backend Rust E2E runtime") ||
    (required.length > 1 &&
      !passed("Upload Backend Rust attachment E2E binaries"))
  )
    return null;
  const list = (await artifacts.json()).artifacts;
  const selected = required.map(([name]) =>
    list.find(
      (a) =>
        a.name === name &&
        a.expired === false &&
        a.workflow_run?.id === run.id &&
        a.workflow_run.head_sha === before &&
        a.workflow_run.head_branch === head.ref &&
        a.workflow_run.repository_id === base.repo.id &&
        a.workflow_run.head_repository_id === head.repo.id,
    ),
  );
  return selected.every(Boolean) ? selected : null;
}

async function unpack(artifact, files, stage, before, image, request) {
  assert(Number.isSafeInteger(artifact.id) && artifact.id > 0);
  assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/);
  const response = await lookup(request, `artifacts/${artifact.id}/zip`);
  if (!response) return false;
  const dir = join(stage, artifact.name);
  mkdirSync(dir);
  const zip = join(dir, "bundle.zip");
  const hash = createHash("sha256");
  await pipeline(
    response.body,
    async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(zip, { flags: "wx" }),
  );
  assert.equal(
    "sha256:" + hash.digest("hex"),
    artifact.digest,
    "Archive digest mismatch",
  );

  // Read only the expected flat entries, never use archive paths as destinations.
  const entries = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" })
    .trimEnd()
    .split("\n");
  assert.deepEqual(entries.sort(), [manifest, ...files].sort());
  const raw = execFileSync("unzip", ["-p", zip, manifest], {
    maxBuffer: 16384,
  });
  const identity = JSON.parse(raw);
  if (identity.sourceRef !== image) return false;
  assert.deepEqual(identity.files.map((f) => f.name).sort(), [...files].sort());
  writeFileSync(join(dir, manifest), raw, { flag: "wx" });
  for (const name of files) {
    const fd = openSync(join(dir, name), "wx", 0o755);
    try {
      execFileSync("unzip", ["-p", zip, name], {
        stdio: ["ignore", fd, "inherit"],
      });
    } finally {
      closeSync(fd);
    }
  }
  runtimeArtifact("verify", dir, "backend-rs", image, files, before);
  return true;
}

export async function restoreForkBackend(
  event,
  image,
  destination,
  request = github,
  platform = true,
) {
  assert.match(
    image,
    /^ghcr\.io\/wecode-ai\/wegent-backend-rs-e2e:v3-noble-[a-f0-9]{64}$/,
  );
  const required = platform ? bundles : bundles.slice(0, 1);
  const pair = await optionalTransfer(() =>
    candidates(event, request, required),
  );
  if (!pair) return false;
  mkdirSync(destination, { recursive: true });
  const stage = mkdtempSync(join(destination, ".backend-"));
  try {
    // Wait for both transfers to settle before deleting their staging area.
    const results = await Promise.allSettled(
      pair.map((a, i) =>
        optionalTransfer(() =>
          unpack(a, required[i][1], stage, event.before, image, request),
        ),
      ),
    );
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
    if (results.some((r) => !r.value)) return false;
    for (const [bundle, files] of required)
      for (const file of files)
        renameSync(join(stage, bundle, file), join(destination, file));
    console.log(
      `Verified Linux backend from run ${pair[0].workflow_run.id}, revision ${event.before}`,
    );
    return true;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  assert.equal(process.env.GITHUB_EVENT_NAME, "pull_request");
  assert.equal(event.before, process.env.PREVIOUS_HEAD);
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    event.after,
  );
  assert(["true", "false"].includes(process.env.PLATFORM_E2E));
  const hit = await restoreForkBackend(
    event,
    process.env.IMAGE,
    ".ci-artifacts",
    github,
    process.env.PLATFORM_E2E === "true",
  );
  appendFileSync(process.env.GITHUB_OUTPUT, `hit=${hit}\n`);
}
