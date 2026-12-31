# 图片生成

Wework 默认内置的 Skill + 任务 CLI + stdio MCP 插件，支持 **OpenAI Images、Seedream 生图和改图**。宿主通过通用的“插件配置”入口打开插件自带页面；图片协议适配、默认模型和参数仍由插件负责。代码采用 Apache-2.0；包内没有公司接口、密钥、员工身份或 Wegent Team 配置。

内置包标识为 `wework-image-generation-builtin`，界面名称仍为“图片生成”。独立标识避免与用户已导入的 `wework-image-generation` 测试插件按名称合并或覆盖其源目录；本机配置目录保持不变。

智能体默认优先使用当前任务实际暴露的原生生图工具；原生工具缺席时才使用插件。用户明确选择本插件或某个已配置的插件供应商时，以用户选择为准；安装、启用插件或自动触发 Skill 不算明确选择。能力以实际工具列表为准，不根据模型型号或配置开关推断；选择原生时不检查插件配置。这是智能体的工具选用规则，不是宿主强制路由。

调用失败、超时、额度不足、部分成功或结果未知时，均不得自动切换原生、插件、MCP 或其他供应商重发，以免重复计费；应报告当前结果，等待用户明确授权再次生成。

## 安装与配置

运行时需要 Node.js 18+，没有 npm 依赖。当前 Wework 安装版会将基于 Electron 的 `node` 启动器放入任务 PATH，任务 CLI 无需另装系统 Node；脱离 Wework 任务 shell 手动执行时，需要该终端能找到 `node`。打开“插件”中的“图片生成”详情，在“插件配置”区域点击“默认配置”，浏览器会打开本机设置页。配置完成后可以再次点击同一按钮修改。选择供应商，配置默认模型、Base URL、API Key 和默认生图参数，保存即可。可以先后保存多个供应商，并选择默认供应商。日常对话只需描述图片或编辑要求，无须选模型或再次填写密钥。

插件根目录的 `wework.configuration.json` 声明页面打开命令及标题。宿主在“应用授权”之后、“包含能力”之前显示独立配置区域，执行当前已安装插件声明的命令；配置表单、持久化和供应商适配全部由插件实现。本插件不声明登录来源，配置入口不会变为“退出登录”。

配置默认保存至 `~/.config/wework-image-generation/config.json`。密钥单独保存在同目录私有文件，配置仅引用 `api_key_file`；POSIX 创建权限为目录 0700、文件 0600，不会提交到仓库，也不返回给模型。它们是本机文件，不是系统钥匙串或宿主账号同步。共享电脑应使用独立系统账号；Windows 使用账号目录的系统 ACL。卸载不会删除配置。不要把密钥发到聊天中。

本机调试时，也可在插件目录执行：

```sh
node scripts/settings.mjs start
```

可以通过 `WEWORK_IMAGE_CONFIG` 指定另一份配置文件。配置优先级为：指定路径的文件，或上述本机文件；没有本机文件时使用包内 `config/defaults.json`。用户配置整份覆盖包内默认值。显式指定的配置文件缺失时，生成请求会报错，不会转向公共服务；设置页仍可用默认模板初始化该文件。CLI 和 MCP 每次调用重新加载配置，无需重装插件。也支持 `api_key_env`，但桌面应用未必继承终端的环境变量，因此安装版推荐用本地设置页。

内置公共示例为 OpenAI `https://api.openai.com/v1` / `gpt-image-2.6-flare` 与火山方舟 `https://ark.cn-beijing.volces.com/api/v3` / `doubao-seedream-5-0-pro-260628`；需要自行开通对应服务和密钥，模型可在设置页更改。**安装本身不会提供免费额度或公司认证。** 默认选择 OpenAI，Seedream 使用独立密钥。接口以 [OpenAI Images](https://developers.openai.com/api/reference/resources/images/methods/edit) 和 [火山方舟图片生成 API](https://docs.volcengine.com/docs/ark/image-generation-api) 为准。

## 供应商与默认参数

配置结构示例（不含密钥）：

```json
{
  "version": 1,
  "default_provider": "openai",
  "providers": {
    "openai": {
      "adapter": "openai-images",
      "base_url": "https://api.openai.com/v1",
      "model": "gpt-image-2.6-flare",
      "api_key_env": "OPENAI_API_KEY",
      "defaults": { "n": 1, "size": "auto" }
    },
    "seedream": {
      "adapter": "seedream",
      "base_url": "https://ark.cn-beijing.volces.com/api/v3",
      "model": "doubao-seedream-5-0-pro-260628",
      "api_key_env": "ARK_API_KEY",
      "defaults": { "size": "2K", "watermark": true }
    }
  }
}
```

设置页支持 Bearer API Key 或“不使用 Bearer Key”认证方式。高级区域可配置 `headers` 和 `header_env`，用于网关路由和环境变量绑定；已保存的非敏感请求头和环境变量名绑定会回显，可直接编辑。含凭据请求头时，该组整体隐藏，未修改时保留原值；输入 JSON 替换该组，输入 `{}` 清空。API Key 和环境变量的实际值仍不回显。公司网关可使用 `json` 适配器配置请求/返回映射，私有地址和请求头保留在本机。

先保存服务，再点击“完成设置”。默认服务校验失败时，页面会指出服务 ID 和原因，并聚焦“默认服务 → 对话使用”选择器；按提示补齐该服务配置并保存，或选择已配置的默认服务后，再完成设置。保存或完成校验失败不会清空未保存的输入。

`defaults` 保存模型支持的图片参数，如 `size`、`quality`、`output_format`、`watermark`。用户本次明确要求的参数写入 `options`，覆盖所选供应商的 `defaults`；未指定的参数保留默认值，不修改持久配置。连接参数不放在 `options`。可选的顶层 `output_directory` 指定图片保存目录；否则使用任务指定目录或 `~/Pictures/WeWork`。`timeout_seconds` 可在各供应商配置，默认 180 秒。

用户要求去背景或透明底时，在供应商支持的前提下，显式传入 `options.background: "transparent"` 和 `options.output_format: "png"`，或用户指定且供应商支持的 `webp`。只在提示词中要求透明不能保证透明输出。JSON 网关的请求映射必须传递相应参数；不能因为配置能保存或接口兼容就推断支持透明背景。

- `openai-images`：生成请求为 JSON `/images/generations`；编辑默认使用 multipart `/images/edits`（多张 `image[]` 和可选 `mask`）。也可配置 `edit_encoding: "json"` 使用 `images[].image_url`。兼容网关可改 `base_url`、`model`、`paths.generate` / `paths.edit`、`headers` 和 `header_env`（请求头名到环境变量名）。
- `seedream`：生成和编辑均使用 `/images/generations`，编辑传 `image` 单图或数组。不支持 mask；`n > 1` 转成组图模式及 `max_images` 上限，实际数量由模型决定，新模型是否支持组图以供应商为准。输出格式和尺寸取决于所选模型。
- `json`：同步 JSON 网关可通过下述模板转换请求和返回字段。异步任务轮询、专有签名等机制需要在插件里增加适配器，无须改 Wework。

## 私有网关扩展

公司私有发行包可替换 `config/defaults.json`，或由部署方提供 `WEWORK_IMAGE_CONFIG`，通用实现不需要改动。标准 OpenAI 兼容网关通常只需另建一个 `openai-images` 配置。请求体不同的同步 JSON 网关可以使用以下配置；这是公开的合成示例，不是公司地址或真实接口：

```json
{
  "adapter": "json",
  "base_url": "https://images.example.com/api",
  "model": "your-image-model",
  "api_key_env": "PRIVATE_IMAGE_KEY",
  "header_env": { "X-Project": "IMAGE_PROJECT" },
  "defaults": { "size": "1024x1024", "n": 1 },
  "mapping": {
    "generate": {
      "path": "/render",
      "body": { "engine": "{{model}}", "text": "{{prompt}}", "settings": "{{options}}" }
    },
    "edit": {
      "path": "/render",
      "body": {
        "engine": "{{model}}",
        "text": "{{prompt}}",
        "references": "{{images}}",
        "settings": "{{options}}"
      }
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

`{{...}}` 仅替换整个值，保持 JSON 类型，不执行代码。上下文包括 `model`、`prompt`、`operation`、`images`（data URL 数组）、`image`（首张）、`mask`、`options` 和各默认/调用参数；支持对象字段点路径，缺失值会省略。响应 `items` 指向图片数组，`b64` / `url` 是每条结果内的字段路径；同时存在时优先保存 base64。可选 `response.revised_prompt` 指向每条结果内供应商返回的实际提示词；未配置映射时读取该条结果的 `revised_prompt` 或 `revisedPrompt`。缺失或空白时使用本次请求的提示词。`auth: "none"` 可用于明确无需认证的网关。API 请求禁止跨地址重定向；服务地址使用 HTTPS，本机回环调试允许 HTTP。图片下载支持签名 URL，不携带 API 认证头，不跟随重定向；HTTP 下载仅允许已配置服务的同源回环地址，供应商返回的 HTTP URL 不能访问其他本机服务。

新增协议时，在 `mcp/providers.mjs` 实现请求构建和响应归一化，并在 `mcp/config.mjs` 注册适配器。共用的传输、取消、输出保存和 MCP 工具保持不变。公司适配应保留在私有配置或私有适配器中，不把公司认证、地址和员工身份写入通用版。

私有网关如需当前任务的 Wework 用户名，推荐在本机供应商配置中设置 `"headers": { "X-Task-User": "{{user.name}}" }`。请求头与请求体统一使用 `{{...}}` 语法；请求头仅允许 `user.name` 这一身份引用，请求体保持 `{{model}}`、`{{prompt}}` 等业务上下文，不提供身份上下文。`X-Task-User` 仅为中性示例，请按网关要求填写请求头名称。高级环境变量绑定仍可使用 `"header_env": { "X-Task-User": "WEGENT_SKILL_USER_NAME" }`。Wework 将任务身份注入任务 shell，CLI 在内部读取并绑定，不需要把用户名交给模型填写。所需变量缺失时拒绝生成，不发送占位字符串，也不使用系统 `USER` / `USERNAME`、手填用户名或全局环境变量回退。受限任务可能有意不提供身份；独立终端或标准 MCP 客户端也不自动具有 Wework 任务身份。用户名请求头本身不替代网关的身份校验和授权。

读取或保存已有配置时，旧用户名别名会归一化为 `{{user.name}}`，仅用于兼容已填写的值；新配置统一使用上述写法，不执行表达式。设置页可以在没有任务身份时保存绑定并完成配置，实际生图、改图和严格配置检查仍要求调用进程具备该身份。设置页不会持久化解析出的用户名。

## 任务 CLI 与 MCP

使用插件通道时，Skill 在当前任务 shell 中统一调用 `scripts/image-generation.mjs`，生成、改图和配置检查复用 MCP 的配置及引擎。CLI 不接受连接设置、身份或凭据参数。以下命令从已安装插件目录执行；也可使用脚本的绝对路径。

```sh
node scripts/image-generation.mjs config
node scripts/image-generation.mjs generate <<'JSON'
{"prompt":"一只坐在窗边的橘猫","options":{"n":1}}
JSON
node scripts/image-generation.mjs edit <<'JSON'
{"prompt":"将背景改为浅蓝色","images":["/absolute/path/source.png"],"options":{"n":1}}
JSON
```

生成和编辑只从标准输入读取一个 JSON 对象，最大 1 MiB，不创建请求临时文件。参数为 `prompt`、可选 `provider`、`output_directory`、`options`；编辑另接受有序 `images` 和可选 `mask`。`config` 只检查本机配置，不调用模型。CLI 向标准输出写一份 JSON；`failed` / `partial` 返回非零退出码，调用方仍应读取 JSON 并展示已保存图片。SIGINT / SIGTERM 会取消当前操作并保留引擎返回的 `unknown` 或部分结果，不自动重试。

执行工具返回 `session_id` 且没有 `exit_code` 时，CLI 仍在运行。继续用 `write_stdin` 读取同一进程，累计标准输出，直到进程退出后再解析结果 JSON；中间输出为空不代表完成。不能以列目录代替最终结果、重复提交请求，或擅自用 Python 色键处理替代去背景编辑。

`config` 和 `image_generation_config` 在 `providers` 中返回服务的 `id` 和 `configured`。服务未就绪时，查看该项的 `error.message`。如果提供了 `error.field` 和 `error.reason`，可据此定位本机配置问题。不要在对话中传递凭据。

原有 `image_generation_config`、`generate_image`、`edit_image` 标准 MCP 工具继续供外部客户端使用。Skill 不会因 CLI 失败而换 MCP 或供应商再次提交；共享的 MCP 进程不能当作当前任务 shell 身份的来源。

## 结果与验证边界

每张已保存图片返回 `path`、`mime_type`、`bytes`、`prompt`、`prompt_source` 和 `markdown`。供应商返回非空修订提示词时，`prompt_source` 为 `provider_revised`；否则 `prompt` 保留本次请求文本，来源为 `request`，不声称经过修订。部分成功结果中的已保存图片也包含这些字段。

`markdown` 是标准图片语法 `![Generated image](<file:///absolute/path> "提示词")`，使用本地文件的绝对 URI 和实际 `prompt` 作为 title；路径中的特殊字符按文件 URL 编码，title 中的引号、反斜杠和换行使用 HTML 实体保留。Skill 在最终正文原样输出每张图片的 `markdown` 一次，不再附加另一份图片。Wework 会将可读取的本地图片与原生结果合并到同一画廊，正文不重复显示；其他客户端可直接显示这段标准 Markdown，不依赖宿主专用生图协议。原图不覆盖，输出文件使用新随机名称。支持 PNG/JPEG/WebP/GIF 的格式标识检查（不是完整解码器），每张最多 50 MiB。暂不接收 SVG 结果或流式输出。

超时、取消、网络断开不会自动重发付费生成请求。已保存的部分结果会保留；状态不明时提示用户决定是否重试。配置检查不调用付费接口，仅验证本地配置与凭据存在，不能证明模型权限或余额。

仅当合并默认值和本次 `options` 后的 `background` 为 `"transparent"` 时，每张已保存图片增加 `transparency`：`status` 为 `present`（实际存在 alpha 小于 255 的像素）、`absent`（已确认没有透明像素）或 `unverified`（无法可靠检查），并可包含 `width`、`height`、`transparent_pixels`、`pixel_count` 和 `reason`。检查支持大小受限、非隔行的常见 8 位 PNG；不支持的位深、隔行、动画、WebP/GIF 或损坏数据会标为 `unverified`，JPEG 及已确认不透明的 RGB 图片标为 `absent`。未请求透明背景的生成不受影响。

没有其他下载或保存错误时，透明检查不是 `present` 会返回 `status: "partial"`、`generation_state: "completed"` 和 `error.code: "transparency_not_confirmed"`；混合错误保留原错误码。已保存图片及逐图 `transparency` 均保留，不删除图片，也不自动重发。`present` 只确认存在透明像素，不证明背景已完整移除或主体完整保留；这些效果仍需检查实际图片。PNG 格式、RGBA 通道或预览器棋盘格都不是成功证据。下述协议测试不代表真实供应商或内部网关的透明输出及去背景效果已经验证。

测试使用真实 Node MCP 进程、真实本地文件与本地 HTTP 模型替身，覆盖生成、编辑、配置、取消与失败路径；不代表真实供应商或 Wework 安装版已验收。运行：

```sh
node --test tests/runtime.test.mjs scripts/settings.test.mjs
```

与 `smart-app-builder` 一样，通过内置 marketplace 的 `INSTALLED_BY_DEFAULT` 策略安装；可以按现有插件流程停用或卸载。配置入口需要包含该通用能力的 Wework 版本，单独导入插件不能修改旧安装版的界面。
