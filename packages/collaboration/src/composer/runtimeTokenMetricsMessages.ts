import type { CollaborationLocale } from "../i18n";

export const runtimeTokenMetricsMessages: Record<
  CollaborationLocale,
  Readonly<Record<string, string>>
> = {
  "zh-CN": {
    "workbench.runtime_token_metrics_collapse": "收起",
    "workbench.runtime_token_metrics_output": "累计输出",
    "workbench.runtime_token_metrics_history": "最近 {{count}} 次调用",
    "workbench.runtime_token_metrics_estimate": "估算",
    "workbench.runtime_token_metrics_peak": "实测峰值",
    "workbench.runtime_token_metrics_speed": "最近一次",
    "workbench.runtime_token_metrics_usage": "统计明细",
    "workbench.runtime_token_metrics_performance": "任务平均",
    "workbench.runtime_token_metrics_aria": "本任务模型统计：{{summary}}",
    "workbench.runtime_token_metrics_title": "本任务统计",
    "workbench.runtime_token_metrics_completed_calls":
      "已完成 {{count}} 次调用",
    "workbench.runtime_token_metrics_speed_short": "{{speed}} tok/s",
    "workbench.runtime_token_metrics_average_first_token": "平均首字等待",
    "workbench.runtime_token_metrics_seconds": "{{value}} 秒",
    "workbench.runtime_token_metrics_cache": "缓存命中",
    "workbench.runtime_token_metrics_cache_short": "缓存 {{percent}}%",
    "workbench.runtime_token_metrics_cache_read": "缓存读取",
    "workbench.runtime_token_metrics_uncached_input": "未缓存输入",
    "workbench.runtime_token_metrics_speed_note":
      "实测输出速度不含首字等待、工具执行和空闲时间。",
    "workbench.runtime_token_metrics_speed_fallback_note":
      "其中 {{count}} 次按完整请求时间估算。",
  },
  en: {
    "workbench.runtime_token_metrics_collapse": "Collapse",
    "workbench.runtime_token_metrics_output": "Total output",
    "workbench.runtime_token_metrics_history": "Last {{count}} calls",
    "workbench.runtime_token_metrics_estimate": "Est.",
    "workbench.runtime_token_metrics_peak": "Measured peak",
    "workbench.runtime_token_metrics_speed": "Latest",
    "workbench.runtime_token_metrics_usage": "Details",
    "workbench.runtime_token_metrics_performance": "Task avg.",
    "workbench.runtime_token_metrics_aria":
      "Task model statistics: {{summary}}",
    "workbench.runtime_token_metrics_title": "Task statistics",
    "workbench.runtime_token_metrics_completed_calls":
      "Completed calls: {{count}}",
    "workbench.runtime_token_metrics_speed_short": "{{speed}} tok/s",
    "workbench.runtime_token_metrics_average_first_token":
      "Average first token wait",
    "workbench.runtime_token_metrics_seconds": "{{value}}s",
    "workbench.runtime_token_metrics_cache": "Cache hit",
    "workbench.runtime_token_metrics_cache_short": "{{percent}}% cache",
    "workbench.runtime_token_metrics_cache_read": "Cache read",
    "workbench.runtime_token_metrics_uncached_input": "Uncached input",
    "workbench.runtime_token_metrics_speed_note":
      "Output speed (measured) excludes first-token wait, tool execution, and idle time.",
    "workbench.runtime_token_metrics_speed_fallback_note":
      "{{count}} call(s) used full request time.",
  },
};
