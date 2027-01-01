#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCiImage } from "./resolve-ci-image.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const definitions = {
  "executor-deps": {
    dockerfile: "frontend/e2e/fixtures/claudecode-executor/Dockerfile",
    target: "builder-deps",
    inputs: [
      "executor/Cargo.toml",
      "executor/Cargo.lock",
      "executor/crates",
      "shared/rust",
      "executor/vendor",
      ".github/ci/rust-toolchain",
    ],
  },
  "backend-rs-deps": {
    dockerfile: ".github/runtime-images/backend-rs-builder.Dockerfile",
    target: "dependencies",
    inputs: [
      "backend-rs/Cargo.toml",
      "backend-rs/Cargo.lock",
      "backend-rs/be-server/Cargo.toml",
      "backend-rs/src/task_export_docx/templates/thumbnail.jpeg",
      "shared/rust",
      "shared/assets/calendars",
      "shared/assets/codex-models",
      "shared/data/builtin-connector-apps.json",
      "shared/protocol/wework_space_tools_v2.json",
      "shared/data/collaboration-team.sql",
      "packages/smart-app-sdk/wegent.js",
      "wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json",
      ".github/ci/rust-toolchain",
    ],
  },
  downloads: {
    dockerfile: ".github/runtime-images/ci-downloads.Dockerfile",
    target: "",
    inputs: [
      "wework/electron/package.json",
      "wework/electron/pnpm-lock.yaml",
      "wework/codex-binaries.lock.json",
      "LICENSES/Apache-2.0.txt",
      "wework/third_party/codex",
      "wework/scripts/prepare-codex-binary.mjs",
      "wework/scripts/lib/process-lock.mjs",
      "wework/scripts/lib/electron-zip-cache.mjs",
    ],
  },
};

function files(directory, input) {
  const path = resolve(directory, input);
  try {
    return readdirSync(path, { withFileTypes: true })
      .flatMap((entry) =>
        entry.isDirectory()
          ? files(directory, `${input}/${entry.name}`)
          : [`${input}/${entry.name}`],
      )
      .sort();
  } catch (error) {
    if (error.code !== "ENOTDIR") throw error;
    return [input];
  }
}

function backendLibraries(directory) {
  const workspace = resolve(directory, "backend-rs");
  return readdirSync(workspace, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== "be-server" &&
        existsSync(resolve(workspace, entry.name, "Cargo.toml")),
    )
    .map((entry) => `backend-rs/${entry.name}`);
}

// A PR can consume the published base recipe only if every dependency stage
// matches byte-for-byte. All manifests and the pinned base image still come
// from the current checkout.
function executorRecipe(current, base) {
  const boundary = "\nFROM ${DEPS_IMAGE} AS builder\n";
  const end = current.indexOf(boundary);
  if (end > 0 && base.indexOf(boundary) === end &&
      current.subarray(0, end).equals(base.subarray(0, end))) return base;
  return current;
}

export function prebuiltImage(kind, owner, baseImage = "", directory = root, baseRecipe) {
  const definition = definitions[kind];
  if (!definition) throw new Error(`Unsupported prebuilt image: ${kind}`);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(owner))
    throw new Error("Invalid registry owner");
  if (kind === "executor-deps" && !/@sha256:[a-f0-9]{64}$/.test(baseImage)) {
    throw new Error("Executor dependencies require an immutable base image");
  }
  const hash = createHash("sha256").update("linux-amd64-v1\n");
  if (kind === "executor-deps") hash.update(baseImage);
  const paths = kind === "backend-rs-deps"
    ? [...definition.inputs, ...backendLibraries(directory)]
    : definition.inputs;
  let inputs = [definition.dockerfile, ...paths].flatMap(
    (input) => files(directory, input),
  );
  if (kind === "executor-deps") {
    // Match the source exclusions in the Executor dependency build stage.
    inputs = inputs.filter(
      (input) =>
        !/^(executor\/crates|shared\/rust)\/[^/]+\/(src|tests|examples)\//.test(input),
    );
  }
  for (const input of [...new Set(inputs)].sort()) {
    const bytes = readFileSync(resolve(directory, input));
    hash
      .update(input)
      .update("\0")
      .update(kind === "executor-deps" && input === definition.dockerfile && baseRecipe
        ? executorRecipe(bytes, baseRecipe)
        : bytes)
      .update("\0");
  }
  const image = `ghcr.io/${owner.toLowerCase()}/wegent-ci-${kind}:v1-${hash.digest("hex")}`;
  return {
    kind,
    ...definition,
    inputs: paths,
    image,
    restoreImage: resolveCiImage(image, directory),
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [kind, owner = process.env.GITHUB_REPOSITORY_OWNER, baseImage = ""] =
    process.argv.slice(2);
  const baseRecipe = process.env.EXECUTOR_BASE_RECIPE
    ? Buffer.from(process.env.EXECUTOR_BASE_RECIPE, "base64")
    : undefined;
  console.log(JSON.stringify(prebuiltImage(kind, owner, baseImage, root, baseRecipe)));
}
