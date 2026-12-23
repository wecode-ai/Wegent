import type { CollaborationLocale } from "../i18n";

export const runtimeTokenMetricsMessages: Record<
  CollaborationLocale,
  Readonly<Record<string, string>>
> = {
  "zh-CN": {
    "workbench.runtime_token_metrics_aria": "本任务模型统计：{{summary}}",
    "workbench.runtime_token_metrics_title": "本任务统计",
    "workbench.runtime_token_metrics_performance": "性能",
    "workbench.runtime_token_metrics_usage": "用量",
    "workbench.runtime_token_metrics_completed_calls":
      "已完成 {{count}} 次调用",
    "workbench.runtime_token_metrics_speed": "输出速度",
    "workbench.runtime_token_metrics_speed_short": "{{speed}} tok/s",
    "workbench.runtime_token_metrics_speed_value": "{{speed}} tok/s",
    "workbench.runtime_token_metrics_average_first_token": "平均首字等待",
    "workbench.runtime_token_metrics_seconds": "{{value}} 秒",
    "workbench.runtime_token_metrics_cache": "缓存命中",
    "workbench.runtime_token_metrics_cache_short": "缓存 {{percent}}%",
    "workbench.runtime_token_metrics_percent_value": "{{percent}}%",
    "workbench.runtime_token_metrics_cache_read": "缓存读取",
    "workbench.runtime_token_metrics_uncached_input": "未缓存输入",
    "workbench.runtime_token_metrics_output": "输出",
    "workbench.runtime_token_metrics_speed_note":
      "不含首字等待、工具执行和空闲时间。",
    "workbench.runtime_token_metrics_speed_fallback_note":
      "其中 {{count}} 次按完整请求时间估算。",
  },
  en: {
    "workbench.runtime_token_metrics_aria":
      "Task model statistics: {{summary}}",
    "workbench.runtime_token_metrics_title": "Task statistics",
    "workbench.runtime_token_metrics_performance": "Performance",
    "workbench.runtime_token_metrics_usage": "Usage",
    "workbench.runtime_token_metrics_completed_calls":
      "Completed calls: {{count}}",
    "workbench.runtime_token_metrics_speed": "Output speed",
    "workbench.runtime_token_metrics_speed_short": "{{speed}} tok/s",
    "workbench.runtime_token_metrics_speed_value": "{{speed}} tok/s",
    "workbench.runtime_token_metrics_average_first_token":
      "Average first token wait",
    "workbench.runtime_token_metrics_seconds": "{{value}}s",
    "workbench.runtime_token_metrics_cache": "Cache hit",
    "workbench.runtime_token_metrics_cache_short": "{{percent}}% cache",
    "workbench.runtime_token_metrics_percent_value": "{{percent}}%",
    "workbench.runtime_token_metrics_cache_read": "Cache read",
    "workbench.runtime_token_metrics_uncached_input": "Uncached input",
    "workbench.runtime_token_metrics_output": "Output",
    "workbench.runtime_token_metrics_speed_note":
      "Excludes first-token wait, tool execution, and idle time.",
    "workbench.runtime_token_metrics_speed_fallback_note":
      "{{count}} call(s) used full request time.",
  },
};
