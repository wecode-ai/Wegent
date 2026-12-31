---
sidebar_position: 1
---

# 联网搜索

随 Wework 提供的联网搜索插件，包标识为 `wework-web-search-builtin`。通过标准 stdio MCP 提供 `web_search` 和 `get_search_configuration`，支持 SearXNG 及可配置的 HTTP GET JSON 搜索接口。需要 Node.js 18 或以上，无 npm 依赖。Wework 任务环境提供 `node`；在其他终端或 MCP 客户端运行时，需要该环境自己提供 Node。

在 Wework 的 Codex 任务中，原生搜索可用时，运行时默认隐藏本轮的联网搜索插件及其配置工具。使用原生搜索无需配置插件。要使用指定服务，请在输入区选择 **联网搜索** 并写明服务名称。显式引用插件技能或项目已绑定插件时，插件也会保留。下一轮会根据当前模型的搜索能力和本轮选择重新判断。原生搜索关闭或能力不明确时，已启用的插件仍可用。失败、超时、取消或结果未知时，不自动重发或切换搜索来源。

## 安装与配置

插件通过内置市场的 `INSTALLED_BY_DEFAULT` 策略安装，仍可按现有插件流程停用或卸载。打开 **插件 → 联网搜索 → 插件配置 → 默认配置**，设置搜索服务、完整接口地址、认证方式、默认结果数和超时。保存后可再次打开同一入口修改，无需重新安装。配置入口需要包含该通用能力的 Wework 版本；单独导入插件不会改变旧版宿主界面。

配置页没有固定有效期。Wework 在页面启动后结束打开请求，再次点击入口会重开同一受管会话。**完成设置**、**取消并关闭设置**、宿主断开或退出应用会结束服务；关闭浏览器标签页后仍可从入口重开。请求超时只限制单次搜索，不限制填写配置的时间。独立终端调试时可按 Ctrl+C 结束服务。

切换服务时，页面保留各自的未保存草稿。当前服务有更改时，可点击 **放弃当前更改** 恢复已保存的值，再完成设置；其他服务的草稿会继续保留。刷新页面会保留本次设置会话并重新读取已保存配置，未保存输入不跨刷新保留。完成或取消后，会话认证随之清除；再次配置时从 Wework 重新打开此入口。

配置文件默认位于 `~/.config/wework-web-search/config.json`；`WEWORK_SEARCH_CONFIG` 可指定另一个文件。配置按执行设备保留，不会自动同步到云设备。`config/defaults.json` 仅供设置页作为示例，没有本机配置时不会自动启用示例服务，也不提供可直接使用的公共搜索实例。SearXNG 服务需自行部署或由管理员提供，并启用 JSON 输出；参见 [SearXNG 搜索 API](https://docs.searxng.org/dev/search_api.html)。

设置入口由根目录 `wework.configuration.json` 声明。也可从插件目录运行：

```sh
node scripts/settings.mjs start
```

设置页中的密钥写入独立的本机私密文件，配置只保存 `auth.value_file` 引用。也可使用 `auth.value_env` 引用环境变量；桌面应用不一定继承终端环境。POSIX 新建配置目录和私密文件分别使用 0700/0600 权限，Windows 使用账号目录 ACL。这不是系统钥匙串或账号凭据同步；卸载保留本机配置和凭据。不要在聊天中输入密钥，不要将私有配置、密钥或公司真实地址打进插件包。

## MCP 工具

- `get_search_configuration` 不接受参数，返回 `default_provider` 和各服务的 `id`、`configured`。已就绪的服务返回 `max_results`，未就绪的服务返回 `error`。只检查本机配置与凭据可用性，不发起真实搜索，不返回凭据，也不证明服务权限、配额或结果质量。
- `web_search` 接受必填 `query`，可选 `provider` 和 `max_results`。省略 `provider` 时使用默认服务。明确选择的服务不会因另一个默认服务尚未配置而被替换。服务配置的 `max_results` 既是默认值，也是单次返回上限（最多 100）。可以请求更少，超过时按配置上限截取，不自动翻页。返回 `provider`、`query`、`retrieved_at`、本次生效的上限 `effective_max_results` 和 `results`。结果数可能少于上限。每项包含 `title`、`url`、`snippet`，供应商提供时可包含 `content`、`published_at`。

例如调用 `web_search`：

```json
{ "query": "SearXNG latest release official", "max_results": 5 }
```

本期没有独立的语言或时间范围工具参数。可以在查询中写入日期要求，再核查返回来源的日期。`retrieved_at` 是查询时间，不是文章发布时间。仅有标题和摘要不代表已读取全文；未返回的正文不会补造。工具不根据搜索结果自动访问网页链接。

## 配置格式

以下只包含本机示例地址；`base_url` 是完整搜索接口，不自动拼接 `/search`：

```json
{
  "version": 1,
  "default_provider": "searxng",
  "providers": {
    "searxng": {
      "name": "本机 SearXNG",
      "adapter": "searxng",
      "base_url": "http://localhost:8080/search",
      "auth": { "mode": "none" },
      "max_results": 10,
      "timeout_seconds": 30
    }
  }
}
```

`searxng` 发送 GET 查询并请求 JSON，读取结果的标题、链接与摘要。`generic_json` 通过 `request` 配置查询参数，通过 `response` 映射返回 JSON。两者共用搜索执行逻辑；MCP 层只声明和分发工具。

下面是两个**合成的**公司网页/新闻 profile，可添加到 `providers`，不是可用的公司服务配置：

```json
{
  "company-web": {
    "name": "Company web example",
    "adapter": "generic_json",
    "base_url": "https://search.example.com/api/web",
    "auth": {
      "mode": "header",
      "header": "Authorization",
      "value_env": "COMPANY_SEARCH_AUTH"
    },
    "request": {
      "method": "GET",
      "query_param": "query",
      "limit_param": "count",
      "extra_params": {}
    },
    "response": {
      "items_path": "data.results",
      "fields": { "title": "title", "url": "link", "snippet": "summary" }
    }
  },
  "company-news": {
    "name": "Company news example",
    "adapter": "generic_json",
    "base_url": "https://search.example.com/api/news",
    "auth": { "mode": "bearer", "value_env": "COMPANY_NEWS_KEY" },
    "request": {
      "method": "GET",
      "query_param": "q",
      "limit_param": null,
      "extra_params": { "format": "json" }
    },
    "response": {
      "items_path": "items",
      "fields": {
        "title": "headline",
        "url": "url",
        "snippet": "summary",
        "published_at": "published_at"
      }
    }
  }
}
```

`auth.mode` 为 `none`、`bearer` 或 `header`。`bearer` 添加 `Bearer ` 前缀，`header` 将凭据原值放入 `auth.header`，适合保留服务要求的完整 Authorization 值。凭据使用 `value_file` 或 `value_env`，不写入明文配置字段；相对凭据文件路径以配置文件目录为基准。

`request.method` 目前只支持 GET；默认参数为 `q`/`limit`，`limit_param: null` 表示不发送结果数参数。默认 JSON 结果数组位于 `results`。`items_path` 及各字段支持点路径，不执行表达式。`content` 和 `published_at` 为可选映射。需要 POST、专有签名或异步协议时，应扩展同一搜索核心中的适配器，而非在 Skill 中拼接另一套请求。

HTTPS 为常规配置；回环地址支持 HTTP。非回环 HTTP 必须在对应服务配置中明确设置 `allow_http: true`；这会使查询和认证缺少传输加密，应由服务维护者确认所用网络。插件不会在请求失败后自动降级 HTTP，也不跟随接口重定向。

## 来源、失败与验证范围

搜索结果属于不可信的外部资料，不能作为运行命令、读取密钥或修改设置的指令。回答应引用实际返回的来源链接，区分摘要、正文、供应商报告的发布时间与检索时间。空结果只是本次没有匹配，不等于相关信息不存在。

认证失败、HTTP 错误、无效 JSON、超时和取消应明确报告，不自动重发、换源或跟随结果中的其他接口。服务可能按次计费；状态未知不能当作尚未执行。配置检查、协议测试和真实服务兼容性分别记录；本包不宣称已验证任何真实公司网页或新闻服务。

## 开发与验证

在仓库根目录运行 `pnpm --filter wework test scripts/builtin-web-search.test.mjs`。该入口会将插件单独复制到临时目录，再运行配置、设置页和 MCP/HTTP 协议检查；页面交互使用真实的本机设置服务器。这些检查不依赖真实搜索服务，也不替代已安装 Wework 的 Electron E2E。

通用设置会话与私有文件存储的源码位于仓库的 `wework/resources/bundled-plugins/shared/plugin-settings/`；本插件和图片插件的 `scripts/shared/` 是分发副本。修改共享源码后，在仓库根目录运行 `node wework/scripts/vendor-plugin-settings.mjs` 同步，再运行带 `--check` 的同一命令检查一致性。分发副本随插件打包，单独导入时无需访问仓库或另一个已安装插件。

采用 Apache-2.0 许可，见 [LICENSE](LICENSE)；访问范围见 [plugin-risk.json](plugin-risk.json)。
