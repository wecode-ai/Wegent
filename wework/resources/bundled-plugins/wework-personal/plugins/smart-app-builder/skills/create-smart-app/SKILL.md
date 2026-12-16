---
name: create-smart-app
description: Build, modify, test and package Smart Apps for Wework desktop DSH or project workbenches shared with Wegent Web.
---

# Create a Wework Smart app

Inspect the existing app and the requested surface before selecting a workflow.
A project workbench can be a single screen, a canvas or a complete routed app.
Reuse the existing app identity and business code where appropriate. Keep the
desktop DSH artifact and the project Web artifact independent. For both targets
run each workflow separately. Never overwrite a user's existing directory.

## Project Web surface

Use the SDK in `<plugin-root>/scripts/project-sdk` from the packaged
assistant or `packages/smart-app-sdk` in a Wegent source checkout.
Read its README and public types. Run the following with Node 22 or newer.

1. Inspect `project-app.json` and existing assets first. Only for a new project
   app, run `node <sdk>/scaffold.mjs <new-directory>`. Keep user sources
   in the selected workspace. Preserve a separate desktop entry if present.
2. Implement the requested interaction under `dist/` or build the app into it.
   Use relative URLs and external modules. Initialize with `await wegent.ready()`
   before using the project context or replacing the handshake fragment.
   The app owns its entire layout, routes and state. Issue integration is optional.
   Use SDK methods and declare only the required and optional capabilities used.
   Keep credentials, non-public data, evaluation criteria and fixtures out of
   released files. Never rely on local Node, Electron IPC or desktop login data.
3. Run `node <sdk>/build.mjs <app-directory> <new-output-directory>`.
   Resolve validation errors and inspect the exact output. Keep DSH verification
   and packaging separate. The project release uses the output directory.
4. Publish and grant project distribution in the app marketplace. Install
   from Project settings → Workbenches → Add workbench. Preserve native approvals. Exercise the real SDK
   handshake, primary path, invalid input, recovery and return to the native
   workbench on both clients. Report unverified clients and missing permissions
   explicitly. A successful static build alone does not verify the live app.

## Desktop DSH contract

A standalone Smart app is an external DeepSeek Harness plugin bundle.
Never modify the DeepSeek Harness source tree to add the app.

- Keep the Smart app in the user's workspace or a directory they explicitly chose.
- When Wework supplies an existing Smart app directory, treat it as the durable
  project. Inspect and edit it in place; never replace it with a new scaffold.
- Pin the DSH version in `plugin-manifest.json` and package dependencies.
- Treat Wework's selected model as the runtime model. Do not bake model credentials
  into the package.
- A distributable ZIP must contain `plugin-manifest.json`, `PLUGIN.md`,
  `INSTALL.zh-CN.md`, the profile bundle `cordis.patch.yml`, source, and built output.
- Installation into Wework always ends with the native preview and model-selection
  confirmation. Do not bypass that confirmation by editing Wework data files.
- For a Wework-linked project, Wework Host is the only authority for Smart app
  inspection, verification, and distributable ZIP creation. Do not replace it with
  local manifest checks, ad-hoc DSH commands, or a fallback packer.

## Desktop DSH workflow

Use this state machine: **inspect → contract → doctor → verify → preview → pack**.

1. Run `inspect` first. If it returns `stale`, `failed`, or no report, read the
   structured error code and fix that exact boundary; do not guess from UI text.
2. Read `plugin-manifest.json`, `smart-app.verify.json`, the package declarations,
   source, built output, and `cordis.patch.yml`. Keep capabilities minimal and
   declare each new Host, Client, or Remote capability in the contract.
3. Run `doctor`, then use `search` only when an additional DSH plugin is needed.
   Record chosen package names and exact compatible versions.
4. Implement the smallest capability-specific change. Do not inject `harness`,
   `llm`, filesystem, or network services unless the app declares and uses them.
5. Run `verify` after every meaningful edit. It performs the managed project checks,
   artifact checks, isolated DSH cold start, ready-selector probe, and Remote probe
   when declared. Fix the structured error code, then verify again until `passed`.
6. Use the Wework built-in preview for the primary path, one invalid-input path,
   and recovery. Save screenshots only when the user requests evidence.
7. Run `pack` only after the current report passes. It creates and re-verifies the
   ZIP; it excludes credentials, `.env`, `node_modules`, VCS metadata, test output,
   and the development verification contract.
8. For a linked directory, refresh **应用 → 智能工作台 → 我的**. For ZIP-only
   delivery, use the native preview and model-selection confirmation before install.

## Desktop DSH commands

Resolve this plugin root from the selected skill path, then run:

```bash
node <plugin-root>/scripts/smart-app-tool.mjs doctor
node <plugin-root>/scripts/smart-app-tool.mjs search "<keywords>"
node <plugin-root>/scripts/smart-app-tool.mjs inspect <smart-app-directory>
node <plugin-root>/scripts/smart-app-tool.mjs verify <smart-app-directory>
node <plugin-root>/scripts/smart-app-tool.mjs pack <smart-app-directory> [output.zip]
```

If the Host returns a DSH or plugin compatibility error, show its exact structured
error code. Do not silently widen version ranges, bypass verification, or copy code
from the DSH source tree.
