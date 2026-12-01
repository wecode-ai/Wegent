---
sidebar_position: 66
---

# OpenAI 生图协议与插件适配

Wework 的通用生图入口使用 OpenAI Images 协议。Executor 提供 `wework_images` MCP 工具、原图上传、结果保存和会话图片展示；各插件在自己的仓库中把该协议转换为所连接服务的输入和输出。Wework 不按 Wegent 或其他厂商增加协议分支。

## 对话入口与默认 OpenAI 服务

用户在当前对话中描述出图需求，或附图后描述修改要求。模型调用 `wework_images.generate` / `wework_images.edit`，取得保存后的绝对图片路径，宿主通过会话图片画廊展示产物。正文明确引用同一产物文件时不再重复显示图片，其他图片、文字和链接保留；展示去重不改写原始消息或工具结果。继续改图时传递该会话中的原始文件，不能把缩略图或 Base64 文本当作原图。用户只需描述生图参数；服务地址、认证和模型默认值由已保存的服务或插件配置提供，不要求用户填写 Team、任务 ID 或运行 Shell 命令。

在 **设置 → 个人 → 模型 → 展开接口 → 编辑模型** 中使用现有的 **图片生成** 开关。通过 OpenAI 服务商配置 API Key 和 API Base URL；标准地址为 `https://api.openai.com/v1`。自定义 OpenAI 兼容地址还必须实际提供 Images 接口。配置说明见[模型设置](../user-guide/model-settings.md)。

启用图片生成、使用 OpenAI 兼容协议且具备 API Key 的任务模型会提供默认 `openai` 生图服务。此时任务关闭原生 hosted 生图工具，统一通过 `wework_images` 调用标准 Images 接口。它复用所选接口的地址和 Key，图片模型默认是 `gpt-image-1.5`；工具调用中的 `model` 可以覆盖图片模型，不会切换对话使用的文本模型。

API Key 生图与 ChatGPT / Codex 订阅认证是不同的调用路径。订阅登录仍使用已有 Codex 原生能力；此 Images 服务不会把订阅凭据当作 OpenAI API Key。插件服务通过插件自己的认证访问业务服务，不能借用默认 OpenAI 服务的 Key。

```mermaid
flowchart LR
  A["当前对话与原图"] --> B["wework_images generate / edit"]
  B --> C["通用 OpenAI Images 客户端"]
  C --> D["配置的 OpenAI 兼容接口"]
  C --> E["插件临时 loopback 接口"]
  E --> F["插件内转换与业务服务"]
  D --> G["保存图片并返回绝对路径"]
  F --> E
  E --> G
```

## 工具参数与 HTTP 契约

两个工具都接受 `provider`、`model`、`prompt`。`provider` 是宿主的本地服务选择参数，默认值是 `openai`，不会发给上游 HTTP 接口；使用插件时必须填写其 descriptor 的 `id`。`prompt` 必填，包含完整视觉要求；改图时写清输入顺序、修改目标和需要保留的内容。`model` 省略时使用所选服务的默认图片模型。

- `generate` 不接受输入图片，向 `<baseUrl>/images/generations` 发送 JSON。
- `edit` 必须提供非空 `image` 数组，元素是原始图片的绝对文件路径。宿主保持数组顺序，向 `<baseUrl>/images/edits` 发送 `multipart/form-data`，图片字段为重复的 `image[]`。可选 `mask` 是原始遮罩文件路径。
- 可选参数包括 `size`、`n`、`quality`、`background`、`output_format`、`output_compression`、`moderation`、`input_fidelity`、`response_format`、`user` 和 `safety_identifier`。宿主传递显式参数，具体支持范围由服务和模型决定；插件必须准确转换或明确报错，不能静默忽略。

编辑工具沿用本地执行器的文件读取权限，允许任务工作区外的原图和遮罩，例如附件存储目录中的上传图片或用户选择的截图。任务工作区不是输入读取的隔离边界；调用方应只传用户为本次编辑提供或授权使用的文件，这些文件会上传给所选服务。该工具通过任务的本地 MCP stdio 连接调用，不提供公共文件上传入口；新增输出仍限定保存在当前任务工作区。

工具调用示例：

```json
{
  "provider": "custom-images",
  "prompt": "把第一张图的背景换成雪山，保持人物和衣服不变",
  "image": ["/workspace/reference.png"],
  "size": "2048x1152"
}
```

HTTP 成功响应遵循 OpenAI Images 的 `created` 和 `data[]` 结构。每张图片使用 `b64_json` 或可下载的 HTTP(S) `url`，可带 `revised_prompt`。宿主不向结果下载地址附加服务认证头，也不自动跟随重定向。插件优先返回图片本体的 `b64_json`，避免结果依赖短期 URL。

失败使用非成功 HTTP 状态和 OpenAI 错误结构：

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

当前宿主调用为非流式 Images 请求，产物为位图文件；不声明 Responses 内建 `image_generation` 工具协议、流式 partial images、SVG 或视频兼容性。可读取和保存的位图格式为 PNG、JPEG、WebP、GIF 和 BMP，服务对格式及编辑能力的限制仍需遵守。

## 插件包与发现

在标准 Codex 插件根目录添加可选文件 `wework.image-provider.json`。插件继续使用现有清单、安装、启停和任务选择机制；宿主从当前隔离 Codex Home 的已启用插件及任务明确选择的项目插件中发现生图服务。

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

`version` 为 `1`；`id` 必须非空且无首尾空白，在当前可用服务中唯一，`openai` 为宿主保留。冲突身份不可用；单个 descriptor 损坏不会禁用其他正常服务。`displayName`、`defaultModel` 和 `command` 必须非空。descriptor 不接受未知字段，文件大小不超过 64 KiB，不能通过符号链接指向插件目录外。

`${PLUGIN_ROOT}` 和 `${WEGENT_EXECUTOR_BINARY}` 由宿主展开。示例复用受管 Python runner；`--mcp` 选择 runner 的长期 stdio 进程托管模式，不会把适配器的 HTTP 接口变成 MCP。插件对宿主暴露的业务协议始终是 OpenAI Images。

Skill 负责理解用户需求并选择正确的 `provider`，适配器负责服务认证和协议转换。`provider` 是工具内部的路由字段，用户无需手填。用户明确选择插件时，Skill 必须传入该插件的服务身份；默认服务不可用时不自动换插件或模型。

## 启动握手、认证与退出

宿主在一次插件生图调用期间拥有适配器子进程。适配器按以下约定工作：

1. 监听 `127.0.0.1`，绑定端口 `0` 让操作系统分配空闲端口。
2. 从环境变量 `WEWORK_IMAGE_PROVIDER_TOKEN` 读取本次随机令牌。两个 Images 接口都校验 `Authorization: Bearer <token>`；令牌不写入参数、文件、日志或握手。
3. 接口就绪后向 stdout 写入并刷新一行 JSON。以下端口仅为示例，必须替换为实际监听端口。
4. 保持读取 stdin，收到 EOF 时关闭 HTTP 服务并退出。调用结束、取消或宿主断开后不能遗留后台服务。stdout 仅用于握手；诊断输出使用 stderr 且不得包含凭据。

```json
{
  "type": "wework.image-provider.ready",
  "protocol": "openai-images",
  "baseUrl": "http://127.0.0.1:49152/v1"
}
```

握手等待沿用受管 Python 的准备预算，最多 970 秒，读取大小上限为 64 KiB；普通已就绪插件无需等待该上限。宿主只接受带明确端口的 `http://127.0.0.1:<port>/v1`，不接受地址内凭据、查询参数或 fragment。宿主使用该临时令牌调用插件，业务服务凭据由插件自行管理。

`envVars` 声明插件所需的配置环境变量，宿主向该插件传递其声明的配置，不自动注入其他生图插件或默认 OpenAI 服务的密钥。声明不能覆盖宿主保留的身份凭据、运行时上下文或解释器注入变量。生图模型凭据独立于 Wegent 任务认证；不能把运行时 token、任务 token 或设备连接 token 用作模型密钥，也不能读取个人 Codex 认证文件寻找替代凭据。

## 插件内部的默认模型

默认接口、模型、图片参数和服务认证由插件仓库的维护者预置。普通用户描述需求并提供原图、尺寸、数量等生图参数，无需选择模型或填写服务密钥。这些默认值不属于 Wework 的厂商配置，也不要求新增 Backend API。

宿主只按 descriptor 发现并调用插件的标准 OpenAI Images 接口，不解析插件内部的 Model 配置、厂商协议或身份模板。插件负责将 JSON 生成请求和 multipart 原图编辑转换成对应服务的实际输入，并把结果转回标准 `created` / `data[]`。某些服务要求编辑也使用 JSON、将参考图编码为 data URL，或使用特殊请求路径；这些转换全部留在插件内。

插件必须保留原图顺序和明确参数，不支持的选项准确报错，不通过改写提示词冒充参数生效。输出图片来源交给宿主逐张保存；某张图片失败时保留其他成功产物，不重复生成。

需要身份的插件只能使用已授权、由宿主提供的上下文；缺失时准确提示登录或身份不可用，不猜测操作系统用户、不解析个人认证文件，也不把任务 token 当模型 Key。默认服务缺失或授权失败由维护者修复，不要求终端用户重新选择模型。具体配置格式、默认值来源和服务兼容性证据在对应插件仓库中维护。

## 结果保存、失败和验证

宿主将图片保存到当前任务工作区的 `outputs/generated-images/`，返回 `absolute_path`、`relative_path`、`workspace_path`、`mime_type`、字节大小和实际宽高，保留可用的 `revised_prompt`。工具结果同时记录非敏感的 `provider` / `model`，继续改图时沿用源图服务及原始路径，用户明确要求时再切换服务。保存路径与会话工具输出共同承担图片引用，不另建生图任务数据库或恢复队列。

每个输入或输出图片文件上限为 50 MiB；一次编辑的图片与遮罩总计以及一次 API 响应体上限为 256 MiB。输出必须能被解码为受支持的位图。

生成请求不会自动重试。生成已完成但某张图片保存或下载失败时，工具返回 `generation_completed: true`、已经保存的图片及错误；结果可能不完整，失败图片的原始数据或下载地址不会返还。应先保留已有文件并核对服务端结果，不能通过自动重发生图恢复缺失图片。确实无法恢复且用户仍需要缺失图片时，只有用户明确同意后才提交新的、可能再次计费的生成请求。网络中断且结果未知时明确报告不确定。停止本地工具不代表外部服务已撤单或停止计费。

配置服务或启用插件也授权宿主下载它返回的 HTTP(S) 图片地址，包括本地、内网和 CDN 地址。服务地址及结果地址属于该服务的信任范围；宿主不额外限制下载目标网段。下载不携带生图服务的认证头，不跟随重定向，并校验返回内容的大小和图片格式。

协议验证应覆盖 JSON / multipart、原图顺序、参数和错误转换、握手认证、stdin EOF、取消、结果保存及失败隔离。协议测试不能证明真实 OpenAI / Wegent 模型兼容性或真实 Electron 端到端流程；这些需要独立验证，并遵循仓库的 E2E 执行规则。
