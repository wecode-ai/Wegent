---
sidebar_position: 89
---

# 用行为数据分析 Wework 增长

增长目标是让更多使用者持续获得可观察的工作成果。每周统计至少一次复制、应用、运行、接受 AI 输出或成功交付的独立标识，同时分别展示各行为的人数。复制是采用意向的代理指标。结合交付、下周再次采用和定性反馈判断价值。以下口径限于同意遥测且事件送达的桌面端。以 distinct_id 为观察单位，同一个人可能跨设备，也可能重置标识。

| 决策                   | 分母和分子                                                                                                                                                                                                  | 可检验的产品假设                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 优化首次激活           | 首次观测到 app_started 的标识中，24 小时内出现成果行为的比例。同时报告观察历史长度、样本数和首次成果耗时中位数。                                                                                            | 新用户集中流失在首次任务创建时，优先解决其失败阶段。                 |
| 降低创建摩擦           | 按 `launch_id` 配对 `conversation_submit_requested` 和 `conversation_launch_requested`，统计有效提交后 10 分钟内进入附件准备的尝试占比。分别报告前置失败、取消和未知。                                      | 根据损失阶段决定先改善设备选择、工作区准备还是模型配置。             |
| 改善首轮执行           | 按 `launch_id` 配对 `conversation_created` 和 `conversation_first_turn_settled`。以已受理且满 24 小时的尝试为分母，统计首轮成功、失败、取消和未知。成功样本同时报告从提交到终态的 P50 和 P90。              | 检查本地和远程的首轮成功率与耗时，定位受理后的主要损失。             |
| 扩大成果采用           | 统计首次观测后 24 小时内，出现 `ai_output_action_completed` 且 `action=copy`、`output_kind=assistant_message` 的独立标识占比。周报单列整条助手回复复制，并标出首次支持该埋点的版本。                        | 观察成果呈现方式是否影响用户复制整条回复。                           |
| 降低交付摩擦           | 入口曝光和弹窗打开仍按遥测会话观察。提交后用 `delivery_attempt_id` 配对 `delivery_submit_requested`、`delivery_completed` 或交付 `operation_failed`。以已满 24 小时的提交尝试为分母，报告成功、失败和未知。 | 入口到弹窗的流失用于评估入口。按失败阶段和附件数量定位提交后的阻断。 |
| 衡量交付触达           | 按 `delivery_correlation_id` 配对 `delivery_completed` 与 `delivery_detail_viewed`。在具备关联键且已满 7 天的交付中，统计 7 天内有至少一次其他协作者详情打开记录的比例。未匹配计为未知。                    | 触达较低时核对接收端版本和遥测覆盖，再评估交付通知或入口。           |
| 找到可持续的跨功能使用 | 以首次成果周为队列，统计随后 7 天内使用插件、智能应用或项目协作并再次产生成果的人数。每类行为按人去重。                                                                                                     | 试验在首次成果后推荐与当前任务相关的能力，并比较下一周成果留存。     |

入口曝光要求实际渲染的按钮至少一半进入视口，每次挂载最多一次。前置漏斗从有效的新会话提交开始，提交前已禁用的输入框不计入。main 表示该调用要求在主面板打开，其他调用按非主面板统计。按提交端的版本、平台、`mode`、`surface`、`has_attachments` 和 `execution_target` 分层。受理含排队，首轮终态单独统计。任务第二次运行和一分钟内重新运行均可能是正常续聊，可通过 `failed_message_retry_requested` 观察用户对失败消息发起的显式重试。

配对查询仅纳入支持相关事件和关联键的版本。以起点事件的时间选两个完整等长窗口，按关联键去重，再在对应观察窗内配对结果。每个分层同时展示分子、分母、未知数和终态冲突数。上线后按事件、版本核对关联键覆盖率，按关联键及事件名核对重复率。首轮关联保存在桌面进程内，重启或未收到终态时可能产生未知结果。交付触达只覆盖具备关联键的云端交付，受接收端版本、遥测同意和使用入口影响，只代表可观测的详情打开。

按 navigation_link_opened 的 entry 和 destination 观察回流入口。native 表示由系统链接唤起并完成导航，in_app 表示应用内链接完成导航。统计同会话内随后完成成果行为的独立标识，再比较下周复用。此事件不携带链接、来源站点或资源标识，也无法确认点击者由哪位用户邀请。

## 来宾事项触达

`invited_issue_detail_viewed` 表示拥有事项详情权限的来宾实际看到了对应面板。每次打开最多记录一次，重复访问可以产生多个事件。按每个独立标识在可用历史中首次观测到该事件的自然周分组，以该周首次触达的标识为队列，按标识计算首次触达后 7 天内产生桌面成果行为的比例，并与前一完整周的同龄队列比较。两个队列都要走满后续 7 天。这个口径描述来宾后续采用，不能用发送端的项目成员邀请数作为分母，项目成员与事项来宾是两种授权关系。

## 核对复制事件覆盖

按平台、构建版本比较成功复制的产物类型。旧桌面版本可能缺少类型，且共享 Markdown 的复制曾被归为聊天复制。主会话关联任务时、普通临时聊天已有任务地址时，以及任务执行详情，均可记录这三类复制。无任务地址的临时聊天及助手专用视图不在此口径内。以下查询保留缺失类型以核查覆盖率。计算助手复制采用率时，仅比较支持该口径的版本，并将分子限定为 output_kind 属于 assistant_message、code_block、table 的桌面复制事件。重复复制可以是正常操作，按标识去重可衡量采用范围；仅凭事件次数无法判断重复投递。

移动端以同意遥测且被采样的匿名安装标识为单位。在支持版本上，取首次观测到 mobile_app_installed 且已满 24 小时的安装为分母，统计随后 24 小时内成功复制助手输出的安装占比。移动端只计整条回复和代码块。桌面和移动端分开计算。

```sql
SELECT event, properties.app_version AS version, properties.output_kind AS kind,
       count() AS copies, uniqExact(distinct_id) AS identifiers
FROM events
WHERE ((event = 'ai_output_action_completed' AND properties.action = 'copy')
       OR event = 'mobile_ai_output_copied')
  AND timestamp >= toStartOfDay(now()) - INTERVAL 7 DAY
  AND timestamp < toStartOfDay(now())
GROUP BY event, version, kind
ORDER BY version, copies DESC
```

## 周度分析示例

以下 HogQL 比较连续两个完整的七天窗口，以前一窗口创建过会话的标识为队列，衡量已采用者的重复采用和未采用者的首次观测采用。生产报告固定窗口截止日期、时区和版本，排除尚未走完观察窗的队列。

```sql
SELECT count() AS creators,
       countIf(first_value > 0) AS adopted,
       countIf(first_value > 0 AND next_value > 0) AS repeated,
       countIf(first_value = 0 AND next_value > 0) AS newly_observed
FROM (
  SELECT distinct_id,
         countIf(event = 'conversation_created' AND timestamp < toStartOfDay(now()) - INTERVAL 7 DAY) AS creates,
         countIf(value_action AND timestamp < toStartOfDay(now()) - INTERVAL 7 DAY) AS first_value,
         countIf(value_action AND timestamp >= toStartOfDay(now()) - INTERVAL 7 DAY) AS next_value
  FROM (
    SELECT distinct_id, event, timestamp,
           (event = 'delivery_completed' OR (event = 'ai_output_action_completed'
             AND properties.action IN ('copy','apply','run','accept'))) AS value_action
    FROM events WHERE timestamp >= toStartOfDay(now()) - INTERVAL 14 DAY AND timestamp < toStartOfDay(now())
  )
  GROUP BY distinct_id HAVING creates > 0
)
```

每次给出一个具体增长机会、涉及人数、漏斗损失、替代解释、实验对象、主指标和护栏。用版本、平台、首次观测周分层，并同时报告绝对人数与比例。小样本标记为待验证。观察相关性用于提出实验，因果结论需要同期对照。项目成员邀请可观察发送端操作，受邀人激活、获客渠道、收入和交付验收仍缺少可关联证据。

## 首轮入口与交付内容复用

桌面新任务的提交、启动、受理和启动失败事件共用 `entry_point`。优先记录执行请求明确声明的来源（`project_chat`、`board_comment`、`board_task`、`issue_dispatch`、`project_automation`），其余按实际创建入口记录 `composer`、`temporary_chat` 或 `project_task`。按提交入口分组，以唯一 `launch_id` 为分母，关联同一标识 24 小时内的 `conversation_first_turn_settled(result=success)` 计算首轮成功率。仅比较观察期已满的提交，未见结果单列，旧版缺失入口单列。

在桌面交付详情中，非交付作者通过代码块或表格的复制按钮成功写入剪贴板时，上报 `delivery_content_copied`，仅携带 `delivery_correlation_id` 和 `output_kind`（`code_block` 或 `table`）。可按交付关联标识计算接收方首次查看后七天内发生过复制的交付比例，每份交付只计一次。分母包含纯文本和纯附件交付，因此该指标只衡量这种可观察的复用行为；业务验收须另行统计。

## 协作转化

先按版本和发布渠道核对覆盖。未上报事件的旧版本无法回填。使用同一时间窗和同一活跃标识集合，按以下路径分别统计人数。任务分享和深链都可以直接进入，不能要求每个人都先点协作标签。

| 观察点 | 事件与口径 |
| --- | --- |
| 入口 | `entry_visible` 与 `assignment_visible` 分别表示前台窗口中可见的协作标签和正数指派角标。角标可包含自派，不代表他人邀请或送达。具体页面继续使用 `collaboration_view_opened`。 |
| 发起 | 云端向另一账号明确交接，按 `handoff_requested`、`handoff_succeeded`、`handoff_failed` 分开看。接口成功但无法核实接收人时单列 `handoff_unconfirmed`。任务分享和直接在项目中创建事项的回执只标识事项，这两条路径的接收人需另查服务端记录，不能凭回执计入成功交接。私存、只加智能体或只选项目不算交给真人。 |
| 处理 | `peer_issue_opened` 记录他人创建事项的详情可见。评论保存成功为 `peer_comment_succeeded`。服务端状态历史能核对当前账号操作时，分别记录 `peer_status_succeeded` 或 `peer_completed`。标完成不等同业务验收。 |
| 建项目 | `project_started` 后可选 `template_selected`。区分 `project_validation_failed`、`project_setup_failed` 和普通或模板配置完成的 `project_configured`、`template_configured`。对要求自动分派的模板，只按返回的规则状态记录 `routing_enabled` 或 `routing_disabled`。首单实际执行另查运行记录。 |

上述步骤使用 `collaboration_funnel` 的 `step` 和 `source`，沿用遥测授权和公共元数据。业务属性不含账号、项目、事项标识、内容或错误原文。基础操作继续由 `collaboration_action` 统计。

按活跃标识去重，分别计算成功发起者和在他人事项中评论或改状态者。两者并集为观测到的主动参与范围，交集只计一次。单独报告仅改变状态、未评论的人数。排除测试和自动化需要可信的业务来源。仅凭客户端事件不能证明接收方是被指派者、两人操作同一原单、第二件独立工作或真实问题解决。
