---
name: image-generation
description: Generate or edit images with the configured OpenAI Images, Seedream or custom image service. Use for image creation, reference-based edits and iterative revisions.
---

# Image generation and editing

Use this plugin's `generate_image` or `edit_image` MCP tool when the user requests an image. Use the configured default provider unless the user explicitly selects another configured profile. The text/chat model does not need to match the image provider.

1. Call `image_generation_config` to check the default provider is configured. If configuration is missing, direct the user to this plugin's **插件配置 → 默认配置 / Plugin configuration → Default configuration** button. They can also run `node scripts/settings.mjs start` from this plugin's installed directory. Do not request API keys in chat, read credential files, inspect environment values, or configure credentials through shell tool arguments.
2. Translate the user's request into a clear image prompt. For one requested image set `options.n` to `1`. Keep provider-specific image parameters in `options`; omit unspecified settings so the configured defaults apply. Do not send model, URL, headers or credentials as generation parameters.
3. When revising an image, use `edit_image` with the actual absolute source image paths. Use a previously saved result or the user's attachments. Preserve reference order. Pass a mask only for a provider/model that supports it. Do not substitute a new text-only generation for an edit.
4. If the active task workspace path is known, set `output_directory` to its `generated-images` subdirectory. Otherwise omit it: the plugin uses its configured output directory or `~/Pictures/WeWork`. Never save outputs inside the installed plugin directory. Source files are preserved.
5. Display every returned saved image **once**, using Markdown `![description](</absolute/path/to/image.png>)` in the final response. The tool returns text metadata only and does not display an image itself. Do not also embed data URLs or emit a second copy as an attachment. Show only files actually returned as saved.
6. For `partial`, show the saved images and explain that some results could not be saved. For failed, timed-out or cancelled calls, report the result without claiming an image was generated. Never automatically retry a generation: `generation_state: unknown` means the provider may already have accepted or charged for it. A separate user request can authorize another generation.

Provider capability differences are deliberate: OpenAI edits accept multiple files and optional masks; Seedream uses its image-generation endpoint with image references and has no mask field in this adapter. Seedream `n > 1` requests a group with an upper bound, not an exact count. Streaming is not implemented. Parameters unsupported by the selected model can be rejected by its API; do not silently change providers to conceal errors.

Configuration is plugin-owned. It requires no Wework backend, Team, internal gateway, employee identity or host image-provider extension. For configuration and custom gateway mapping, see [the plugin README](../../README.md).
