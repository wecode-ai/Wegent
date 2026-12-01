---
sidebar_position: 89
---
# 用行为数据分析 Wework 增长

增长目标是让更多使用者持续获得可观察的工作成果。每周统计至少一次复制、应用、运行、接受 AI 输出或成功交付的独立标识，同时分别展示各行为的人数。复制是采用意向的代理指标。结合交付、下周再次采用和定性反馈判断价值。以下口径限于同意遥测且事件送达的桌面端。以 distinct_id 为观察单位，同一个人可能跨设备，也可能重置标识。

| 决策 | 分母和分子 | 可检验的产品假设 |
| --- | --- | --- |
| 优化首次激活 | 首次观测到 app_started 的标识中，24 小时内出现成果行为的比例。同时报告观察历史长度、样本数和首次成果耗时中位数。 | 新用户集中流失在首次任务创建时，优先解决其失败阶段。 |
| 降低创建摩擦 | conversation_launch_requested 到 conversation_created，按相同 launch_id 配对，报告接受、显式失败和未观测到结果。按 mode、surface、has_attachments、execution_target 和版本拆分。 | 附件准备失败集中时，比较修复前后带附件用户的接受率和首次成果率。 |
| 扩大协作采用 | 在同一遥测会话中依次出现 delivery_entry_shown、delivery_dialog_opened、delivery_submit_requested、delivery_completed 的独立标识数。另列 `operation_failed (operation = delivery)` 的 failure_stage。 | 看见入口后很少打开，可以试验入口说明。提交后失败集中，应先修故障。 |
| 找到可持续的跨功能使用 | 以首次成果周为队列，统计随后 7 天内使用插件、智能应用或项目协作并再次产生成果的人数。每类行为按人去重。 | 试验在首次成果后推荐与当前任务相关的能力，并比较下一周成果留存。 |

入口曝光要求实际渲染的按钮至少一半进入视口，每次挂载最多一次。创建尝试从进入附件准备时开始；此前的输入校验和更早的设备选择不在该漏斗内。main 表示该调用要求在主面板打开，其他调用按非主面板统计。旧版本没有 launch_id，计算配对率时仅选择具备新事件的版本。任务第二次运行和一分钟内重新运行均可能是正常续聊；用户对失败消息发起重试可看 failed_message_retry_requested。

按 navigation_link_opened 的 entry 和 destination 观察回流入口。native 表示由系统链接唤起并完成导航，in_app 表示应用内链接完成导航。统计同会话内随后完成成果行为的独立标识，再比较下周复用。此事件不携带链接、来源站点或资源标识，也无法确认点击者由哪位用户邀请。

## 周度分析示例

以下 HogQL 比较连续两个完整的七天窗口，以前一窗口创建过会话的标识为队列，衡量已采用者的重复采用和未采用者的首次观测采用。生产报告固定窗口截止日期、时区和版本，排除尚未走完观察窗的队列。

```sql
SELECT count() AS creators,
       countIf(first_value > 0) AS adopted,
       countIf(first_value > 0 AND next_value > 0) AS repeated,
       countIf(first_value = 0 AND next_value > 0) AS newly_observed
FROM (
  SELECT distinct_id,
         countIf(event = 'conversation_created' AND timestamp < now() - INTERVAL 7 DAY) AS creates,
         countIf(value_action AND timestamp < now() - INTERVAL 7 DAY) AS first_value,
         countIf(value_action AND timestamp >= now() - INTERVAL 7 DAY) AS next_value
  FROM (
    SELECT distinct_id, event, timestamp,
           (event = 'delivery_completed' OR (event = 'ai_output_action_completed'
             AND properties.action IN ('copy','apply','run','accept'))) AS value_action
    FROM events WHERE timestamp >= now() - INTERVAL 14 DAY AND timestamp < now()
  )
  GROUP BY distinct_id HAVING creates > 0
)
```

每次给出一个具体增长机会、涉及人数、漏斗损失、替代解释、实验对象、主指标和护栏。用版本、平台、首次观测周分层，并同时报告绝对人数与比例。小样本标记为待验证。观察相关性用于提出实验；因果结论需要同期对照。邀请成功可从项目成员邀请操作观察，但当前数据无法关联受邀人激活、获客渠道、收入或交付物的实际接收使用。
