---
sidebar_position: 66
---

# OpenAI Images Protocol and Plugin Adapters

Wework uses the OpenAI Images protocol for its common image-generation entry point. The Executor provides the `wework_images` MCP tools, original-image uploads, saved artifacts, and conversation previews. Each plugin converts this protocol to its service's inputs and outputs inside its own repository. Wework does not add protocol branches for Wegent or other vendors.

## Conversation Entry Point and Default OpenAI Provider

Users describe an image in the current conversation, or attach an image and describe an edit. The model calls `wework_images.generate` / `wework_images.edit` and receives saved absolute image paths. The host displays artifacts in the conversation gallery and suppresses Markdown images that clearly reference those same artifact files, preserving other images, text, and links. This presentation rule leaves original messages and tool results unchanged. Further edits use the original files from that conversation, rather than thumbnails or Base64 text in the prompt. Users provide image parameters; saved service or plugin configuration supplies the endpoint, credentials, and default model. No Team, task ID, or Shell command is required.

Use the existing **Image generation** switch under **Settings → Personal → Models → Expand an interface → Edit model**. Configure an API key and API base URL through the OpenAI provider; the standard address is `https://api.openai.com/v1`. A custom OpenAI-compatible address must also implement the Images endpoints. See [Model settings](../user-guide/model-settings.md).

A task model with image generation enabled, an OpenAI-compatible protocol, and an API key exposes the default `openai` image provider. That task disables the native hosted image tool and consistently calls the standard Images endpoints through `wework_images`. It reuses the selected interface's address and key. The default image model is `gpt-image-1.5`; a tool call's `model` overrides the image model without changing the conversation's text model.

API-key image generation and ChatGPT / Codex subscription authentication use separate paths. Subscription login retains the existing native Codex capabilities; this Images provider does not treat subscription credentials as an OpenAI API key. Plugin providers authenticate to their own services and cannot borrow the default OpenAI provider's key.

```mermaid
flowchart LR
  A["Current conversation and original images"] --> B["wework_images generate / edit"]
  B --> C["Common OpenAI Images client"]
  C --> D["Configured OpenAI-compatible endpoint"]
  C --> E["Temporary plugin loopback endpoint"]
  E --> F["Plugin conversion and service"]
  D --> G["Save images and return absolute paths"]
  F --> E
  E --> G
```

## Tool Arguments and HTTP Contract

Both tools accept `provider`, `model`, and `prompt`. `provider` is the host's local provider selector, defaults to `openai`, and is not sent to the upstream HTTP endpoint. Plugin calls must use the descriptor's `id`. `prompt` is required and contains the complete visual requirements; edits must describe input order, the edit target, and what to preserve. Omitting `model` uses the selected provider's default image model.

- `generate` accepts no input images and sends JSON to `<baseUrl>/images/generations`.
- `edit` requires a nonempty `image` array of absolute original-image file paths. The host preserves their order and sends `multipart/form-data` to `<baseUrl>/images/edits`, using repeated `image[]` parts. Optional `mask` is an original mask-file path.
- Optional arguments include `size`, `n`, `quality`, `background`, `output_format`, `output_compression`, `moderation`, `input_fidelity`, `response_format`, `user`, and `safety_identifier`. The host forwards explicit values. Actual support depends on the provider and model; plugins must translate them correctly or return an explicit error, rather than silently ignore them.

Editing uses the local executor's file-read authority and accepts originals and masks outside the task workspace, such as uploaded images in the attachment store or user-selected screenshots. The workspace is not an input-read isolation boundary; callers must use files the user supplied or authorized for this edit, and these files are uploaded to the selected provider. The tool is called through the task's local MCP stdio connection, rather than a public file-upload endpoint. New output files remain confined to the current task workspace.

Example tool arguments:

```json
{
  "provider": "custom-images",
  "prompt": "Replace the first image's background with snowy mountains; preserve the person and clothing",
  "image": ["/workspace/reference.png"],
  "size": "2048x1152"
}
```

A successful HTTP response uses the OpenAI Images `created` and `data[]` structure. Each image contains `b64_json` or a downloadable HTTP(S) `url`, and may include `revised_prompt`. The host does not attach provider authentication to download URLs or automatically follow redirects. Plugins should prefer original-image `b64_json` to avoid depending on temporary URLs.

Failures use an unsuccessful HTTP status and an OpenAI error envelope:

```json
{
  "error": {
    "message": "The selected model does not support quality",
    "type": "invalid_request_error",
    "param": "quality",
    "code": "unsupported_parameter"
  }
}
```

The current host sends non-streaming Images requests and produces raster files. It does not declare compatibility with the Responses built-in `image_generation` tool protocol, streaming partial images, SVG, or video. Supported readable and saved raster formats are PNG, JPEG, WebP, GIF, and BMP; provider-specific format and editing restrictions still apply.

## Plugin Package and Discovery

Add the optional `wework.image-provider.json` file at the standard Codex plugin root. Plugins retain the existing manifest, installation, enablement, and task-selection mechanisms. The host discovers image providers from enabled plugins in the current isolated Codex Home and explicitly selected project plugins for the task.

```json
{
  "version": 1,
  "id": "custom-images",
  "displayName": "Custom Images",
  "defaultModel": "default",
  "command": "${WEGENT_EXECUTOR_BINARY}",
  "args": [
    "plugin-python",
    "--mcp",
    "${PLUGIN_ROOT}/scripts/openai_image_adapter.py"
  ],
  "envVars": ["IMAGE_PLUGIN_CONFIG", "IMAGE_PLUGIN_API_KEY"]
}
```

`version` is `1`. `id` must be nonempty, have no surrounding whitespace, and be unique among currently available providers. `openai` is reserved by the host. Conflicting identities are unavailable; a malformed descriptor does not disable other valid providers. `displayName`, `defaultModel`, and `command` must be nonempty. The descriptor rejects unknown fields, has a 64 KiB size limit, and cannot be a symlink outside the plugin directory.

The host expands `${PLUGIN_ROOT}` and `${WEGENT_EXECUTOR_BINARY}`. This example reuses the managed Python runner. `--mcp` selects the runner's long-lived stdio process-management mode; it does not turn the adapter's HTTP interface into MCP. The adapter's service protocol facing the host remains OpenAI Images.

The Skill interprets the user's request and selects `provider`; the adapter handles service authentication and protocol conversion. `provider` is internal tool routing and does not require user input. When the user explicitly selects a plugin, its Skill must pass that plugin's provider identity. An unavailable default provider does not automatically select another plugin or model.

## Ready Handshake, Authentication, and Exit

The host owns the adapter process for the duration of one plugin image call. The adapter follows this lifecycle:

1. Listen on `127.0.0.1` and bind port `0` so the operating system assigns a free port.
2. Read the per-call random token from `WEWORK_IMAGE_PROVIDER_TOKEN`. Both Images endpoints verify `Authorization: Bearer <token>`. Never put this token in arguments, files, logs, or the handshake.
3. Once the endpoints are ready, write and flush one JSON line to stdout. The following port is illustrative and must be replaced with the actual listening port.
4. Keep reading stdin and close the HTTP server and exit on EOF. Completion, cancellation, or host disconnect must not leave a background service. Use stdout only for the handshake and credential-free stderr for diagnostics.

```json
{
  "type": "wework.image-provider.ready",
  "protocol": "openai-images",
  "baseUrl": "http://127.0.0.1:49152/v1"
}
```

The handshake reuses the managed Python preparation budget, up to 970 seconds, with a 64 KiB read limit; already prepared plugins do not wait for that deadline. The host accepts only `http://127.0.0.1:<port>/v1` with an explicit port and no URL credentials, query, or fragment. It calls the plugin with the temporary token; the plugin manages its business-service credentials separately.

`envVars` declares the plugin's configuration environment variables. The host passes the declared configuration to that plugin without automatically injecting other image plugins' credentials or the default OpenAI provider's key. Declarations cannot override reserved host identities, runtime context, or interpreter injection variables. Image-model authentication is independent of Wegent task authentication. Do not use runtime, task, or device-connection tokens as model keys, or read personal Codex authentication files for substitute credentials.

## Plugin-Owned Default Models

The plugin repository's maintainer prepares the default endpoint, model, image settings, and service authentication. Users describe their request and provide originals, dimensions, counts, and other image parameters without selecting a model or supplying a service key. These defaults are not vendor configuration in Wework and do not require new Backend APIs.

The host discovers the plugin through its descriptor and calls its standard OpenAI Images endpoints. It does not parse internal Model configurations, vendor protocols, or identity templates. The plugin converts JSON generation and multipart original-image edits into its service's actual input, then returns standard `created` / `data[]`. Some services require JSON edits, data URL references, or custom request paths; all such conversion stays inside the plugin.

Plugins preserve original-image order and explicit parameters, and accurately reject unsupported options instead of substituting prompt text. Output sources are saved individually by the host. A failed image preserves other successful artifacts without submitting generation again.

Plugins requiring identity use only authorized host-provided context. Missing identity accurately requires sign-in or repair, without guessing OS users, parsing personal authentication files, or treating task tokens as model keys. Maintainers repair unavailable defaults or authorization instead of asking end users to select another model. Each plugin repository owns its configuration format, default-value provenance, and service compatibility evidence.

## Saved Results, Failures, and Verification

The host saves images under `outputs/generated-images/` in the current task workspace. It returns `absolute_path`, `relative_path`, `workspace_path`, `mime_type`, byte size, and actual width and height, preserving any available `revised_prompt`. Tool results also record nonsecret `provider` / `model` provenance. Further edits reuse the original paths and provider unless the user explicitly requests another service. Saved paths and conversation tool output provide image references without a separate image-job database or recovery queue.

Each input or output image file has a 50 MiB limit. Combined edit images and masks, and a single API response body, have a 256 MiB limit. Outputs must decode as a supported raster format.

Generation requests are not retried automatically. If generation completed but an image could not be saved or downloaded, the tool returns `generation_completed: true`, already saved images, and the error. The result may be incomplete; failed images' original data or download URLs are not returned. Preserve existing files and inspect the provider's result before attempting recovery. Do not automatically resubmit generation to recover missing images. If recovery is impossible and the user still needs missing images, obtain their explicit agreement before making a new request that may incur another charge. A network interruption with an unknown outcome is reported as uncertain. Stopping the local tool does not prove that an external service cancelled generation or billing.

Configuring a provider or enabling a plugin also authorizes downloading its HTTP(S) image-result URLs, including local, intranet, and CDN destinations. The endpoint and result URLs share the configured provider's trust boundary; the host adds no separate destination-network restriction. Downloads omit provider authentication headers, disable redirects, and validate response size and image format.

Protocol verification should cover JSON / multipart, original-image order, parameter and error conversion, handshake authentication, stdin EOF, cancellation, saved artifacts, and failure isolation. Protocol tests do not prove real OpenAI / Wegent model compatibility or a real Electron end-to-end flow. Verify those separately and follow the repository's E2E execution policy.
