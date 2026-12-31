---
sidebar_position: 39
---

# Wework 云端模型代理网关

Wework 桌面端与 Wegent 后端可能运行在不同机器上。当桌面端使用配置了真实云端 provider 凭证的 Model CRD 时，必须避免把 provider `api_key` 明文下发到本地，同时保证 Codex 能够正常调用云端模型。

## 解决方案

Wework 使用已配置的云端地址和登录 token 直接构造代理模型配置，由 Wegent 代替 Wework 调用真实 provider。

### 核心组件

- `app/services/llm_proxy_service.py`：解析模型身份、校验权限并转发 provider 请求。
- `POST /api/runtime-work/llm-responses-proxy/responses`：使用用户登录 token 鉴权的代理端点。
- `/models/unified`：下发模型名称、类型、namespace 和资源 owner ID，供代理精确定位 Model CRD。

### 云端模型预设的默认位置

Model CRD 的 `spec.modelConfig.ui.defaultModel: true` 标记默认模型，
`sliderModelsConfig.defaultPreset` 指定默认滑条预设。选择该预设时，Wework
优先定位到拥有预设配置的模型，即使它位于 `presets[].models` 的第二项或更后面。
未填写 `reasoningEffort` 的预设项表示只选择模型，同样可以作为默认位置；
填写推理等级时，优先匹配该模型的默认推理等级。没有匹配项时才选择预设中的第一项。

### 请求流程

1. Wework 从 `/models/unified` 获取不含 provider 凭证的模型元数据。
2. Wework 直接构造代理配置：`base_url` 为所配置云端地址下的 `/api/runtime-work/llm-responses-proxy`，`api_key` 为当前云端登录 token。
3. executor 的 Codex compat proxy 使用登录 token 请求 backend，并携带模型类型、namespace 和资源 owner ID。
4. backend 验证登录 token 和模型访问权限，按 `user_id + namespace + name` 精确解析 Model CRD。
5. backend 取出真实 provider 配置，将请求中的模型名称改写为 provider `model_id`，再流式转发请求和响应。

### 协议与端点解析

代理网关支持 OpenAI Responses、OpenAI Chat Completions 和 Anthropic Messages。Model CRD 的 `protocol`、`apiFormat` 和 `wire_api` 决定实际请求协议；配置互相冲突或无法确定协议时，backend 会直接返回配置错误，不会静默回退到其他协议。

provider `base_url` 可以是服务根地址、带版本前缀的 API base，或已经包含协议端点的完整地址。网关按路径段合并协议端点并去除重叠部分，例如：

- `https://api.anthropic.com` 和 Anthropic Messages 解析为 `/v1/messages`。
- `https://proxy.example.com/v1` 和 Anthropic Messages 仍解析为 `/v1/messages`，不会生成 `/v1/v1/messages`。
- 已包含 `/responses`、`/chat/completions` 或 `/v1/messages` 的地址不会重复追加端点。

#### Responses 思考配置与请求模式

Model CRD 的 `modelConfig.env.thinking_config.reasoning`（也接受 `thinkingConfig`）作为 Wework 的默认思考设置。模型目录只下发受支持的 `effort` 和 `summary`，不会下发完整 env 或 provider 凭证。选择器采用配置的默认强度；用户显式调整的字段覆盖默认值，同时保留其他默认字段，例如调整 effort 后仍保留 `summary: "detailed"`。

`modelConfig.codex_request_mode` 控制完整的 Codex Responses 请求策略：

| 值              | 行为                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto` 或未配置 | 默认将 custom、namespace 和 `tool_search` 转换为普通 function 工具；原生能力须通过已有开关显式开启，不根据厂商、模型名或 Responses 协议推断。                       |
| `standard`      | 使用标准 function 工具格式，转换 `tool_search`、namespace 和 custom tools，并恢复返回给 Codex 的工具身份。适用于不支持 Codex 原生工具类型的 Kimi Responses 等服务。 |
| `passthrough`   | 仅替换路由所需的模型 ID 和鉴权信息；其余请求业务字段原样保留，响应流也不做协议改写。仅适用于 OpenAI Responses 上游。                                                |

OpenAI Responses 上游在 `auto` 和 `standard` 模式下会收到 `type: "message"`、`role: "developer"` 形式的 Codex 子代理消息。出站条目只发送标准消息字段，发送者和接收者保留在 Codex 的消息正文中。

透传模式保留思考、历史、原始调用 ID、加密内容、`previous_response_id`、`include`、`store` 和扩展字段。它也跳过图片预算裁剪、视觉副模型替换、历史增强、fork/模型切换清理及输出上限注入；配置的 `max_output_tokens` 不会由代理添加到请求中。上游需要直接支持这些 Codex 请求内容。

本机路由和云端网关在转发前映射顶层 `model`。显式透传保留其余 JSON 字节，包括工具说明、历史 ID、数字格式和空白。内置 ChatGPT 订阅会单独转换其他供应商的推理历史，使切换模型后仍可继续会话。

例如，Kimi Responses 可配置为：

```json
{
  "modelConfig": {
    "codex_request_mode": "standard",
    "env": {
      "model": "openai",
      "model_id": "moonshot-kimi-k3",
      "thinking_config": {
        "reasoning": { "summary": "detailed" }
      }
    }
  }
}
```

完整兼容 Codex 请求的 Responses 服务可将该字段改为 `"passthrough"`。模式配置优先于 `native_tool_search`、`native_namespace_tools` 等单项工具设置；不合法的模式或非 Responses 透传配置会在执行前报错。

转换到 Anthropic Messages 且模型为 GLM-5.3 及更新版本时，代理把 Codex 的 `reasoning.effort` 映射为上游的 `thinking: {"type": "adaptive"}` 和 `output_config.effort`。GLM 系列按上游支持的 `low`、`high`、`max` 归一化（`medium`/`high` 为 `high`，`xhigh`/`max`/`ultra`/`persistent` 为 `max`）；`none`、`off` 或 `disabled` 不发送思考字段。历史中的 `reasoning_content` 会在启用思考且内容非空时作为 assistant `thinking` 块回传；GLM 路径不使用 Claude 的 thinking 签名校验，需在灰度中确认上游实际行为。执行器在模型目录未声明推理支持时仍可能发送默认的 `medium` effort，因此代理以收到的非禁用 effort 作为启用信号；不需要思考的 GLM-5.3 条目应显式把 effort 设为 `none`，灰度时还需确认该目录条目确实支持 adaptive thinking。

模型目录遇到不合法的 `codex_request_mode` 时会忽略该字段，保留模型的其他有效信息，避免一个错误配置导致整个模型列表不可用。目录读取不会修改存储的 Model CRD；实际调用仍校验原始配置，本机和云端执行都会在请求发送至模型服务前返回 HTTP 400。

透传响应保留上游正常数据块的原始字节。若发生读取错误或流在 Responses 终态之前结束，仅追加 `response.failed`；已有 `response.completed`、`response.failed` 或 `response.incomplete` 后不会重复追加。独立的 `[DONE]` 不能代替 Responses 终态。

`standard` 模式只向上游提供客户端可执行的 function tools，不提供 `web_search`、`image_generation` 等服务端内置工具。若请求通过 `tool_choice` 强制选择服务端工具，代理返回 HTTP 400；`auto` 和 `passthrough` 继续保留这些工具。

#### 通用 Responses 工具兼容

Responses 转为普通 function 工具、转为 Chat Completions 或转为 Anthropic Messages 时，代理将服务端工具搜索结果合并到出站工具目录，并从会话历史中省略没有 `call_id` 的服务端搜索调用与结果。已配对的常规工具调用和结果保留原有 ID 和顺序。原生 Responses 透传保留完整搜索历史。

普通 Responses 与工具桥接共用已完成函数调用的校验。工具名或 `call_id` 缺失时，代理在转发该调用前返回 `response.failed`，日志只记录缺失字段的计数。续轮请求也会清理历史中的空名函数调用及其失败结果，并保留独立上下文。显式透传使用独立的转发路径。

协议适配前，代理移除 assistant 消息中的空 `output_text` 文本块。若该消息因此没有剩余内容，代理会省略整条消息。若完整的工具调用及其结果之间夹有 assistant 消息，代理将这些消息移到该组工具调用之前。

所有模型流共用 executor 的 SSE 分帧和数据解析模块，包括 Responses 工具桥接、普通 Responses、透传检查、Chat Completions、Anthropic Messages、工具历史记录和 Harness 适配器。解析按流中的先后顺序处理 LF、CRLF 和 CR 边界，跨块 CRLF 仍作为一个换行；拼接同一事件的全部 `data:` 行，并在网络块之间保留未完整接收的 UTF-8 字符。Responses 的工具分发和终态识别以 JSON `type` 为准，不依赖可选的 SSE `event:` 字段；重写事件时替换全部旧数据行，同时保留事件元数据。透传检查和历史记录不会修改转发的数据块。

`model-sse-parsing` 桌面 E2E 复用真实 Electron、executor 和 Codex，仅模拟模型服务，覆盖 Responses function 桥接、原生 Responses、Chat Completions 和 Anthropic Messages。场景发送多行 JSON、混合换行、跨块中文和误导性事件头，要求真实 Code Mode 工具写入文件、读取文件，并将成功结果传入下一轮模型历史。Responses 工具响应在收到真实工具结果前保持 HTTP 流开启，验证完整 CR 终止帧无需等待 EOF 就能触发工具执行。这是模型协议回归测试，不代表真实厂商服务兼容性已经验证。

本机模型接口、云端模型、助理和配置的 Codex provider 使用相同默认策略：`tool_profile: "function"`，原生 `tool_search` 和 namespace 默认关闭。没有 profile 或工具能力字段的已有配置同样生效，无需重建模型。显式 `tool_profile: "custom"` 保留原生 custom 工具；本机 `codex_tool_compatibility: "native"` 或云端单项能力开关开启原生 namespace 和工具搜索。云端 `codex_request_mode: "passthrough"` 保留完整原生请求，`standard` 始终转换为 function 工具。

`tool_profile: "function"` 同样适用于原生 namespace 内的 custom 工具。开启 `native_namespace_tools` 时，代理保留 namespace 及其描述，将内部的 `exec` 等 custom 工具转换为带字符串 `input` 参数的 function 工具；历史调用、工具结果和强制工具选择使用同一协议。关闭原生 namespace 时，代理展开 namespace，并为其中的 custom 工具保留相同的输入包装。返回给 Codex 的 SSE 恢复原始工具名、namespace 和原始输入，避免同名工具串线。

namespace 内的内置工具类型会返回请求校验错误，避免错误定义导致代理崩溃；省略类型的既有 function 定义仍按原有规则转换。

`responses-tool-compatibility` 桌面 E2E 使用真实 Electron、Backend、executor 和 Codex，只模拟模型服务。模拟服务拒绝未转换的 custom `exec`，校验 function 参数，并要求本机和云端模型真实执行命令、重载后读取文件以及保留工具历史，同时验证显式原生配置。这是模型协议回归测试，不代表真实厂商服务兼容性已经验证。

#### 旧 DeepSeek 配置

旧配置已保存 `tool_profile: "custom"` 时，仅更改默认值不能修复 `exec` 被拒绝的问题。
直接调用 `api.deepseek.com` Responses 且模式为 `auto` 时，仍遵循其实际工具能力：
保留原生 `apply_patch`，将其他 custom 工具、namespace 和客户端工具搜索转换为可逆
function 协议。没有旧 profile 的配置使用上述通用 function 默认策略。
规则按实际端点匹配，不猜测模型名称，也不失败后重试。显式 `standard` 和 `passthrough`
模式仍各自优先；其他网关使用通用策略。

#### Kimi K3 Chat Completions 兼容

云端 Model CRD 配置为 OpenAI Chat Completions，且 provider 模型名称包含不区分大小写的 `kimi-k3`（例如 `moonshot-kimi-k3`）时，如果 Model CRD 未配置 `codex_catalog_model_id` 或 `codexCatalogModelId`，Wework 会自动选择上下文窗口为 1,048,576 tokens 的 `wework-kimi-k3` Codex 模型目录。显式配置的模型目录始终优先于 Kimi K3 自动选择。Codex 内部仍使用 Responses 协议，executor 在边界将请求转换为 Chat Completions，并为 Kimi K3 进行以下兼容处理：

- 使用 Kimi 支持的 `thinking` 字段，而不是通用的 `reasoning_effort`。
- 在多轮消息和工具调用中保留 `reasoning_content`。
- 可逆地保留 namespace tool 的身份，确保同名工具仍能路由到正确的执行器。
- 保留 function parameters 顶层的 `type: "object"`，将顶层 `anyOf` 约束等价地下沉到 `allOf`，并为 `anyOf` 对象分支补齐类型，满足 Kimi 的工具 schema 校验。

显式配置的 Anthropic Messages 不会被自动改写。运维人员必须在 Model CRD 中通过 `protocol` 或 `apiFormat` 明确选择 OpenAI Chat Completions；如果只保留 `env.model=claude` 且没有协议元数据，请求仍会按 Anthropic Messages 路由到 `/v1/messages`。

云端或远端设备执行任务时，模型选择器同时展示当前桌面端配置的本地模型。首次使用或配置变化后，Wework 会要求用户确认，将自定义 Codex 模型目录同步到目标 Executor，并在设备空闲时重启其 Codex app-server、校验模型已加载，然后再发送任务。Codex 内置模型和云端 Model CRD 仍可直接用于本机或云端执行。

通用云端模型使用 `wework-gpt-6.1-sol` 共享兼容目录作为能力基线，沿用原来 `wework-gpt-5.6-sol` 的目录获取与云端模型调用链路，无需登录官方账号。共享目录保留原有的协议能力，不强制添加推理档位，不启用官方专用的 code mode 或 Responses Lite。云端模型元数据可以覆盖上下文窗口；兼容目录的 `max_context_window` 保持为空，不固定限制云端模型的有效窗口。Codex 官方模型仍保留各自的能力和窗口限制。

### 模型限流重试

executor 的 Codex compat proxy 在上游尚未开始返回响应流、且模型服务返回 HTTP `429 Too Many Requests` 时，会自动重发同一模型请求。默认最多重试 5 次，退避等待依次为 1 秒、5 秒、10 秒、30 秒和 60 秒。

如果上游返回标准 `Retry-After` 响应头，proxy 会优先采用该等待时间，并将单次等待限制在 60 秒以内。非 429 响应不会触发这项策略；重试耗尽后，proxy 会把最后一次 429 状态和错误正文返回给 Codex。已经开始输出的流不会通过这项机制重放，避免重复生成或重复执行工具。

### 重试状态展示

收到 Codex 或模型代理的重试事件后，会话顶部立即显示“正在自动重试…”，
不再只显示思考状态。限流等待保留“模型限流，等待自动重试…”提示。
恢复输出或任务结束后，重试状态自动清除。持续中断时仍会展示详细的重连提示，
ChatGPT 模型同时提供代理设置入口。

该状态以运行时事件为依据；Codex 内部未上报的请求层重试或被隐藏的首次
WebSocket 重试，暂时无法由界面识别。

### Codex 直连模型过载恢复

用户配置的原生 Codex provider 在未选择 Wework 兼容路由时仍可直连模型，请求不经过 compat proxy。Codex
app-server 报告结构化 `serverOverloaded` 错误后，executor 会等待该轮
`turn/completed` 确认失败轮次已经结束，再在同一 thread、同一模型下恢复。
最多恢复 5 次，等待时间依次为 5、10、20、40 和 60 秒。

恢复使用原生 `turn/start` 的空 `input`，继续已保存的会话历史，不重发原任务、
附件、用户消息 ID 或已合并的 additional context。已经完成的工具结果仍留在
历史中。等待期间任务保持运行并显示重连状态；在重试请求发出前，executor 会
发送恢复事件，让已打开的界面立即清除该轮次的终止错误状态，而不是继续显示
过期的失败卡片。用户取消会立即终止等待，恢复耗尽后才向用户返回最终失败。
额度不足、认证错误、上下文超限、子智能体失败，以及 Codex 自己正在重试的
错误不会触发这项恢复。

executor 持久化已进入恢复的失败轮次 ID。读取原生或缓存历史时，仅清除这些
轮次的终止错误状态，保留用户消息和工具输出，避免重新打开任务后出现已处理
的失败提示。最终耗尽恢复的轮次及其他错误不受影响。

诊断日志 `codex overloaded turn recovery` 记录 thread、重试序号、上限和等待
毫秒数。桌面检查点 `model-overload-recovery` 使用真实 Electron、Codex 和
executor 验证工具结果保留、无重复用户消息、自动恢复与取消。

### Codex 外部上下文转换

Codex 在延续会话时可能把外部上下文写成没有有效 `call_id` 的 `function_call_output`。executor 为 Responses、Chat Completions 和 Anthropic Messages 转换请求时，会在工具 ID 正规化之前将这些记录转为用户内容。带有效 ID 的工具结果仍通过各自协议的调用 ID 与原调用配对。

Responses 适配会添加 `[tool_result without a matching tool_call]` 来源标记，并保留原生 `input_image` 和 `input_file` 内容块。

### Codex 子代理消息转换

executor 将 Codex 子代理的 `agent_message` 规范为 `developer` 消息。Chat Completions 适配器将其转换为 `messages` 中的 `system` 消息，Anthropic Messages 适配器将其写入请求的 `system` 字段。`model-sse-parsing` 检查点使用真实 Codex 父子代理和模拟 Anthropic 上游，验证子代理任务及完成结果都通过该字段送达。

### Code Mode 工具输出契约

Wework 的 Codex 执行固定使用 Code Mode，嵌套工具通过 `exec` 中的 `tools.*` 调用。Code Mode 只把 `text(...)`、`notify(...)`、`image(...)`、`audio(...)`、`generatedImage(...)` 等辅助函数显式输出的内容写入工具结果；仅执行 `await tools.exec_command(...)` 或 `await tools.apply_patch(...)` 而不调用 `text(...)` 时，模型只会收到 `Script completed` 状态头，看不到命令或补丁的返回值。

转换 Chat Completions 和 Anthropic Messages 请求时，代理在 `exec` 工具说明中加入输出契约，要求模型在需要文本形式的嵌套结果时调用 `text(...)`、需要媒体结果时调用图像或音频辅助函数，并说明遗漏输出时命令仍会执行、但模型不会收到结果。开发指令中重复同一契约，避免模型把“没有输出”误判为“命令没有执行”。

若 `exec` 已结束但 `Output:` 之后为空，代理会在工具结果末尾追加 `Wework Code Mode notice`，提示模型用 `text(...)` 打印嵌套结果，而不是重复执行同一命令；同时记录 `local model proxy empty code mode output` 事件，便于统计静默输出率。

### Anthropic 空输出恢复

部分 Anthropic Messages 兼容服务可能在 `message_delta` 中返回结束原因和大于零的 `output_tokens`，却没有发送任何文本、思考内容或工具调用。executor 的 Codex compat proxy 会把这种不完整响应转换为失败事件，而不是错误地发出成功完成事件。Codex 随后按流错误恢复机制重试当前模型请求，避免 Wework 在没有 assistant 回复时提前结束任务。

只有完全没有观察到模型输出时才会触发这项检查。已经收到文本、思考内容或工具调用的响应不会被重放；用于连接预热且 `output_tokens` 为零的合法空响应也不受影响。

### Claude Code 工具结果完整性

Claude Code 使用 Anthropic Messages 协议调用 Wework 模型路由。转换到 OpenAI Responses 或 Chat Completions 前，executor 会检查每个 assistant `tool_use` 是否在后续 user 消息中具有同 ID 的 `tool_result`。并行工具结果可以拆分到多个 user 消息并按完成顺序乱序到达；只要整个请求历史中存在匹配结果，代理就必须保留该结果且不得提前补充失败。只有工具进程在返回结果前异常结束、整个历史都缺少匹配结果时，代理才会补充一个明确的失败结果，使请求历史保持协议合法并允许模型继续处理失败；已有的正常工具结果不会被覆盖或重复。

Claude Code 的本地与远端任务、智能体固定模型都使用同一执行器协议桥，支持上述三种云端上游协议。Backend 保留云端模型的真实协议和完整资源身份，不要求上游必须为 Anthropic Messages，也不直接将 Claude 的请求转发给不兼容的接口；协议转换由执行器模型路由完成。

### Namespace 工具兼容

Codex 向 OpenAI Responses API 发送工具时，可以使用 `type: "namespace"` 把多个子工具组织在同一个 namespace 下。OpenAI Chat Completions 和 Anthropic Messages 没有对应的 namespace 字段，因此 executor 的 Codex compat proxy 会在协议转换边界执行可逆映射：

1. 请求转换时，将 namespace 内的子工具展开为 Chat/Anthropic 的普通 function tools。没有重名时保留子工具原名；存在重名时使用包含 namespace 的稳定别名。
2. 别名只使用 Chat function name 允许的字符，并限制在 64 字节内；过长名称使用稳定哈希截断。
3. 历史 tool call 和指定 `tool_choice` 使用同一份映射，避免多轮对话切换工具身份。
4. 上游返回平铺 tool call 后，proxy 恢复原始 `name` 和 `namespace`，再以 Responses 事件交给 Codex 路由。

这个映射属于单次模型请求的协议上下文，不写入模型配置，也不依赖根据工具名猜测 namespace。不同 namespace 中的同名工具仍能准确路由到各自的执行器。

### App 工具按需展开

Wework 不应在新会话的第一次模型请求中注入所有 App 和浏览器子工具的完整 schema。Codex 启动配置只启用 Remote Apps 和 `tool_search`，由模型先搜索需要的 namespace，再把搜索结果中的子工具加入后续模型请求：

- 显式启用原生 Codex `tool_search` 和 namespace tools 的 Responses 模型使用原协议，executor 不重复转换。
- OpenAI Chat Completions、Anthropic Messages 等不支持 namespace tools 的模型由 executor 在协议边界展开本次 `tool_search` 已命中的 namespace。未命中的 App 工具不能出现在请求中。
- executor 必须同时转换当前工具列表、历史 tool call、tool result 和显式 `tool_choice`，并在返回 Codex 前恢复原 namespace 身份。
- 普通消息只携带精简的 `tool_search` 入口；新增 App 或浏览器工具时，不得让首次请求大小随全部工具 schema 线性增长。

协议转换 E2E 必须覆盖 Responses、Chat Completions 和 Anthropic Messages，验证首次请求未展开 namespace、搜索后只出现命中的工具、工具调用与结果可以往返，并对首次工具 JSON 大小设置上限。

## 安全收益

- Wework 桌面端和本地 executor 永远不会拿到真实 provider `api_key`。
- 模型代理与其他 backend API 共用登录 token 的过期和鉴权策略。
- 真实 provider 凭证只留在 backend 内存和数据库中。

## 相关实现

- executor 的 Codex compat proxy 将登录 token 放入 backend 请求的 `Authorization: Bearer` 头。
- backend 使用完整资源身份解析模型，避免个人、公共和群组模型重名时串用配置。
- Wework 创建任务、继续对话和回滚时都直接使用同一代理配置，不再请求单独的模型配置解析接口。
