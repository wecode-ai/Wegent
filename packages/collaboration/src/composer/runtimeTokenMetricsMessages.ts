import type { CollaborationLocale } from "../i18n";

export const runtimeTokenMetricsMessages: Record<
  CollaborationLocale,
  Readonly<Record<string, string>>
> = {
  "zh-CN": {
    "workbench.runtime_token_metrics_aria": "最近一次模型调用：{{summary}}",
    "workbench.runtime_token_metrics_title": "最近一次模型调用",
    "workbench.runtime_token_metrics_speed": "输出速度",
    "workbench.runtime_token_metrics_speed_short": "~{{speed}} tok/s",
    "workbench.runtime_token_metrics_speed_value": "约 {{speed}} tok/s",
    "workbench.runtime_token_metrics_speed_pending_short": "测速中",
    "workbench.runtime_token_metrics_speed_pending": "正在计算输出速度",
    "workbench.runtime_token_metrics_speed_waiting_short": "—",
    "workbench.runtime_token_metrics_speed_waiting": "等待模型首个输出",
    "workbench.runtime_token_metrics_speed_zero_short": "0 tok/s",
    "workbench.runtime_token_metrics_cache": "缓存命中",
    "workbench.runtime_token_metrics_cache_short": "缓存命中 {{percent}}%",
    "workbench.runtime_token_metrics_percent_value": "{{percent}}%",
    "workbench.runtime_token_metrics_cache_read": "缓存读取",
    "workbench.runtime_token_metrics_uncached_input": "未缓存输入",
    "workbench.runtime_token_metrics_output": "输出",
    "workbench.runtime_token_metrics_unavailable": "暂不可用",
    "workbench.runtime_token_metrics_estimate_note":
      "速度按最近 1 秒的输出估算；缓存数据对应最近一次模型调用。",
  },
  en: {
    "workbench.runtime_token_metrics_aria": "Latest model call: {{summary}}",
    "workbench.runtime_token_metrics_title": "Latest model call",
    "workbench.runtime_token_metrics_speed": "Output speed",
    "workbench.runtime_token_metrics_speed_short": "~{{speed}} tok/s",
    "workbench.runtime_token_metrics_speed_value": "About {{speed}} tok/s",
    "workbench.runtime_token_metrics_speed_pending_short": "measuring",
    "workbench.runtime_token_metrics_speed_pending": "Measuring output speed",
    "workbench.runtime_token_metrics_speed_waiting_short": "—",
    "workbench.runtime_token_metrics_speed_waiting":
      "Waiting for the first model output",
    "workbench.runtime_token_metrics_speed_zero_short": "0 tok/s",
    "workbench.runtime_token_metrics_cache": "Cache hit",
    "workbench.runtime_token_metrics_cache_short": "cache {{percent}}%",
    "workbench.runtime_token_metrics_percent_value": "{{percent}}%",
    "workbench.runtime_token_metrics_cache_read": "Cache read",
    "workbench.runtime_token_metrics_uncached_input": "Uncached input",
    "workbench.runtime_token_metrics_output": "Output",
    "workbench.runtime_token_metrics_unavailable": "Unavailable",
    "workbench.runtime_token_metrics_estimate_note":
      "Speed is estimated from the last second of output. Cache metrics cover the latest model call.",
  },
};
