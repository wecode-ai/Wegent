import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copyBundledPluginResources } from "../wework/scripts/lib/bundled-plugin-resources.mjs";
import { hashComponentPath } from "../wework/scripts/lib/component-content-hash.mjs";

/** Materialize portable official sources without desktop-specific native binaries. */
export async function stageCloudBuiltinPlugins(
  workspaceRoot = fileURLToPath(new URL("../", import.meta.url)),
  destination = resolve(workspaceRoot, "backend-rs/init_data/bundled-plugins"),
) {
  const sourceRevision = cloudSourceRevision(workspaceRoot);
  await copyBundledPluginResources(
    resolve(workspaceRoot, "wework"),
    destination,
  );
  const marketplace = JSON.parse(
    await readFile(
      resolve(destination, "wework-personal/.agents/plugins/marketplace.json"),
      "utf8",
    ),
  );
  const plugins = [];
  for (const plugin of marketplace.plugins) {
    if (plugin.policy?.installation !== "INSTALLED_BY_DEFAULT") continue;
    for (const format of [".codex-plugin"]) {
      const path = resolve(
        destination,
        "wework-personal/plugins",
        plugin.name,
        format,
        "plugin.json",
      );
      const manifest = JSON.parse(await readFile(path, "utf8"));
      await writeFile(
        path,
        `${JSON.stringify({ ...manifest, weworkBuiltin: true }, null, 2)}\n`,
      );
    }
    plugins.push({
      name: plugin.name,
      sourceHash: await hashComponentPath(
        resolve(destination, "wework-personal/plugins", plugin.name),
      ),
    });
  }
  await writeFile(
    resolve(destination, "build.json"),
    `${JSON.stringify({ sourceRevision, plugins })}\n`,
  );
  return destination;
}

function cloudSourceRevision(workspaceRoot) {
  const revision = (
    process.env.WEWORK_SOURCE_SHA ||
    process.env.GITHUB_SHA ||
    process.env.CI_COMMIT_SHA ||
    (existsSync(resolve(workspaceRoot, ".git"))
      ? execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: workspaceRoot,
          encoding: "utf8",
        })
      : "")
  )
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{40,64}$/.test(revision)) {
    throw new Error(
      "WEWORK_SOURCE_SHA must identify a 40-64 character hexadecimal source revision",
    );
  }
  return revision;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  console.log(await stageCloudBuiltinPlugins());
}
