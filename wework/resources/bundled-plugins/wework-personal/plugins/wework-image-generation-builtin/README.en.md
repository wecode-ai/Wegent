# Image generation

A default bundled Skill and stdio MCP plugin for generating and editing images with OpenAI Images, Seedream, and configured synchronous JSON gateways. Wework provides a generic plugin configuration action; provider protocols, defaults, forms, and persistence belong to the plugin.

The bundled package ID is `wework-image-generation-builtin`; its display name remains Image generation. Its separate identity avoids merging with or replacing a previously imported `wework-image-generation` plugin. The local settings directory remains unchanged.

The agent defaults to the native image tool actually exposed in the current task and uses the plugin only when that tool is absent. An explicit user choice of this plugin or a configured plugin provider takes precedence; installation, enablement, or automatic Skill activation is not an explicit choice. Determine availability from the actual tool list, not model names or configuration switches. The native path does not check plugin configuration. This is an agent tool-selection rule, not host-enforced routing.

Failures, timeouts, quota limits, partial results, and unknown outcomes must never trigger automatic resubmission through native tools, the plugin, MCP, or another provider. Report the current result and require explicit user authorization for another generation to avoid duplicate charges.

## Installation and local configuration

Requires Node.js 18 or newer, with no npm dependencies. The current Wework installation places an Electron-based `node` launcher on the task PATH, so the task CLI needs no separate system Node installation. Commands run outside a Wework task shell need `node` available in that terminal. Open the **Image generation** plugin details, find **Plugin configuration**, and click **Default configuration**. The same button can reopen settings after configuration. A local browser page lets you save provider profiles, their model, Base URL, API key, and default image parameters. Select a default profile once; ordinary requests can then describe the desired image without choosing a model or entering credentials in chat.

The root `wework.configuration.json` declares the configuration command and metadata. Wework places its independent configuration section after application authorization and before included capabilities. This plugin declares no login source. For local debugging, run this command from the plugin directory:

```sh
node scripts/settings.mjs start
```

The settings file normally lives at `~/.config/wework-image-generation/config.json`. `WEWORK_IMAGE_CONFIG` selects another local file. Configuration precedence is:

1. An existing selected local file supplies the complete configuration; it is not merged with packaged profiles.
2. Without a local file, `config/defaults.json` supplies the public template. A private distribution can replace this JSON without modifying the generic implementation.
3. If `WEWORK_IMAGE_CONFIG` explicitly selects a missing file, generation stops with `configuration_required`. Settings may display the template to initialize that file, but generation does not silently switch to a public service.

MCP reloads local configuration for each call. The bundled public profiles use OpenAI `https://api.openai.com/v1` with `gpt-image-2.6-flare`, and Volcano Ark `https://ark.cn-beijing.volces.com/api/v3` with `doubao-seedream-5-0-pro-260628`. Service access, model availability, and billing require your own provider account. API access is separate from ChatGPT subscription authentication.

The browser setup stores API keys in separate private local files referenced through `api_key_file`. `api_key_env` is also supported, but a desktop application may not inherit terminal environment variables. New POSIX configuration directories and credential files use modes 0700 and 0600; Windows uses the account directory's system ACL. These files are local credentials, not a system keychain or host account synchronization. Uninstalling retains local settings and credentials. Never paste keys into a prompt or include private configuration in the plugin package.

The settings page supports Bearer keys or explicit custom-header/no-Bearer authentication. Advanced fields edit `headers` and `header_env`; saved non-sensitive headers and environment variable name bindings are shown for editing. A header group containing credentials remains hidden and is retained when unchanged. Entered JSON replaces the group, and `{}` clears it. API keys and resolved environment values are never shown. Private gateway addresses and identity headers remain local.

Save the service before choosing Finish setup. If default-provider validation fails, the page identifies its service ID and reason and focuses the Default provider selector. Correct and save that service, or select a configured default provider, then finish again. Failed save or completion validation preserves unsaved input.

Like `smart-app-builder`, the plugin uses the bundled marketplace `INSTALLED_BY_DEFAULT` policy and remains disableable and uninstallable. Its configuration section requires a Wework version implementing the generic action; importing the plugin cannot change an older installed host UI.

## Providers and tools

`image_generation_config` and the `config` command return each profile's `id` and `configured` flag in `providers` without making a paid model request or returning credentials. When a profile is unavailable, check its `error.message` and, when present, `error.field` and `error.reason` to diagnose local settings. Keep credentials out of chat. Readiness does not prove model entitlement, balance, or live provider compatibility.

`generate_image` takes `prompt`, optional `provider`, `options`, and `output_directory`. `edit_image` additionally requires ordered absolute local `images` paths and optionally accepts an absolute local `mask` path. Originals remain unchanged. The selected profile owns the model and connection settings. Parameters explicitly requested by the user for this call go in `options` and override that provider's `defaults`. Unspecified parameters retain their defaults, without changing persistent configuration. Connection settings and source image paths do not belong in `options`.

For background removal or transparent output, explicitly set `options.background: "transparent"` and `options.output_format: "png"` when the provider supports them, or use user-requested `webp` when supported. A prompt alone does not guarantee transparency. A JSON gateway's request mapping must forward these parameters; saved configuration or API compatibility does not establish transparent-background support.

- `openai-images`: JSON `/images/generations`; multipart `/images/edits` with ordered `image[]` files and an optional mask. `edit_encoding: "json"` uses `images[].image_url` and an optional `mask.image_url`. `response_format` is not forced. Compatible gateways can configure `base_url`, `model`, `paths.generate`, `paths.edit`, `headers`, and `header_env`.
- `minimax-h3`: generates images at `/images/generations` with `MiniMax-H3-Image`. Select MiniMax H3 in image settings to add it to an existing configuration. Use `https://api.minimax.io/v1` globally or `https://api.minimax.cn/v1` in China. Set the model to `MiniMax-H3-Image-Highspeed` for the high-speed variant. The profile accepts URL or base64 image responses and rejects edit requests.
- `seedream`: generation and reference-image editing use `/images/generations`. Reference images become an `image` string or ordered array. Masks are rejected before generation. `n > 1` becomes `sequential_image_generation: "auto"` with `sequential_image_generation_options.max_images`; the model determines the actual count. Explicit `n: 1` disables a configured automatic group mode, and does not add group fields to a profile that has none. Group support, dimensions, and output format depend on the selected model.
- `json`: a configured request/response mapping supports other synchronous JSON services. A profile can implement generation, editing, or both. An unconfigured operation fails explicitly. Asynchronous task polling and proprietary request signing need an additional plugin adapter.

Protocol details follow the [OpenAI Images edit reference](https://developers.openai.com/api/reference/resources/images/methods/edit) and [Volcano Ark image API](https://docs.volcengine.com/docs/ark/image-generation-api). Provider-specific parameters are passed through; unsupported model parameters may be rejected by that service.

## JSON gateway mapping

This is a synthetic public configuration example, without a company endpoint or credential:

```json
{
  "adapter": "json",
  "base_url": "https://images.example.com/api",
  "model": "your-image-model",
  "api_key_env": "PRIVATE_IMAGE_KEY",
  "mapping": {
    "generate": {
      "path": "/render",
      "body": { "engine": "{{model}}", "text": "{{prompt}}", "settings": "{{options}}" }
    },
    "edit": {
      "path": "/render",
      "body": { "engine": "{{model}}", "text": "{{prompt}}", "references": "{{images}}" }
    },
    "response": {
      "items": "result.images",
      "b64": "bytes",
      "url": "download",
      "revised_prompt": "metadata.revised_prompt"
    }
  }
}
```

References replace an entire string value and preserve its JSON type. They never evaluate code. Context includes `model`, `prompt`, `operation`, `images` as data URLs, `image` as the first reference, `mask`, `options`, and individual option fields. Dot paths use owned object properties. Missing optional values are omitted. Response field paths address each item; successful items remain available when another item contains an error. Optional `response.revised_prompt` maps a provider-reported prompt within each item. Without an explicit mapping, the adapter reads the item's `revised_prompt` or `revisedPrompt`. Missing or blank values use the request prompt.

`header_env` maps header names to local environment variable names. `auth: "none"` supports a deliberately unauthenticated service or authentication supplied through configured headers. Keep private endpoints and authentication in local configuration or a private distribution. Service URLs require HTTPS, with HTTP permitted for loopback development. API requests and image downloads do not follow redirects. Signed download URLs are supported, and downloads never receive provider authentication headers. HTTP downloads must share the configured provider's loopback origin, so provider-returned HTTP URLs cannot access other local services.

For a gateway requiring the current Wework task username, use `"headers": { "X-Task-User": "{{user.name}}" }`. Headers and request bodies share the `{{...}}` syntax; headers allow only the `user.name` identity reference, while bodies retain business context such as `{{model}}` and `{{prompt}}` without identity context. `X-Task-User` is only an example header name. Advanced bindings can still use `"header_env": { "X-Task-User": "WEGENT_SKILL_USER_NAME" }`. Legacy username aliases are normalized to `{{user.name}}` when existing configuration is read or saved, solely to preserve previously entered values. Use the canonical form for new configuration; no expressions are evaluated.

Settings can save a binding without task identity and never persist the resolved username. When the plugin path is selected, the Skill uses the task CLI, which validates required identity before sending a request. Missing context is rejected without asking for a username in chat or substituting an OS username, a manually entered value, or a global environment variable. Restricted tasks may intentionally lack identity; standalone MCP clients do not automatically inherit task context. Do not resubmit a failed CLI operation through MCP. Standard API key providers require no task identity, and a username header alone does not replace gateway authentication and authorization.

## Files, cancellation, and verification

Each saved image contains `path`, `mime_type`, `bytes`, `prompt`, `prompt_source`, and `markdown`. A nonblank provider-reported revised prompt has source `provider_revised`; otherwise the prompt sent in this call has source `request`, without claiming it was revised. Saved images in partial results retain the same metadata.

The `markdown` field is a standard `![Generated image](<file:///absolute/path> "prompt")` image with an absolute local file URI and its actual `prompt` as the title. Special path characters use file URL encoding; quotes, backslashes and line breaks in the title are preserved as HTML entities. The Skill copies each saved image's `markdown` verbatim into its final response once. Wework merges readable local images into the native image gallery without a second inline copy. Other clients can render the same standard Markdown directly; no host-specific image protocol is required. Output uses `output_directory`, the configured top-level directory, or `~/Pictures/WeWork`; names are random and files are created exclusively with mode 0600.

The plugin checks PNG, JPEG, WebP, and GIF format signatures, with a 50 MiB limit per image. This is not a complete image decoder. Streaming output and SVG results are unsupported; explicit SVG output requests to built-in adapters fail before a paid request. Each provider can set `timeout_seconds` (default 180). The `minimax-h3` profile allows at least 600 seconds per request.

Cancellation, timeout, failed downloads, and lost responses do not automatically resubmit generation. Successfully saved files remain in partial results. Result metadata distinguishes `not_started`, `unknown`, and `completed` generation state. Partial processing errors include a fixed first-failure category without exposing a signed URL or upstream response. Inspect saved images and the generation state before deciding whether to submit another paid request.

When an execution tool returns `session_id` without `exit_code`, the CLI is still running. Continue reading that same process with `write_stdin`, accumulate stdout, and parse the result JSON after the process exits. Empty intermediate output does not mean completion. Do not substitute a directory listing for the final result, resubmit the request, or replace background removal with unrequested Python color-key processing.

Only when `background` equals `"transparent"` after merging defaults and per-call `options`, each saved image includes `transparency`. Its `status` is `present` (actual pixels with alpha below 255), `absent` (confirmed to have no transparent pixels), or `unverified` (cannot be checked reliably). Optional fields are `width`, `height`, `transparent_pixels`, `pixel_count`, and `reason`. The bounded check supports common non-interlaced 8-bit PNGs. Unsupported bit depths, interlacing, animation, WebP/GIF, or malformed data produce `unverified`; JPEG and confirmed opaque RGB images produce `absent`. Calls not requesting transparency are unaffected.

Without other download or save errors, a transparency check other than `present` returns `status: "partial"`, `generation_state: "completed"`, and `error.code: "transparency_not_confirmed"`. Mixed failures retain the original error code. Saved images and their `transparency` metadata remain available, without deletion or automatic resubmission. `present` confirms only that transparent pixels exist, not complete background removal or an intact foreground; inspect the actual image for those requirements. PNG format, RGBA channels, or a checkerboard preview are insufficient. The protocol tests below do not verify transparent output or background-removal quality from real providers or internal gateways.

Protocol integration tests use real Node MCP processes, local files, a loopback model HTTP test service, and the real local settings server. Model services are simulated. These checks do not establish live provider entitlement, real external model compatibility, or installed Wework acceptance.

```sh
node --test tests/runtime.test.mjs scripts/settings.test.mjs
```

The plugin is licensed under Apache-2.0. See [LICENSE](LICENSE) and [plugin-risk.json](plugin-risk.json) for the license and declared access.
