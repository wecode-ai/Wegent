// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The template returns reviewable drafts. It never creates subscriptions, grants or timers.
use super::*;

pub(super) async fn check_source(project: &Project<'_>, args: &Value) -> Result<(), String> {
    let Some(source) = args.get("github") else {
        return Ok(());
    };
    let repository = text_field(source, "repository")?;
    let Some((owner, repo)) = repository.split_once('/') else {
        return Err("Specify a GitHub owner/repository".into());
    };
    for segment in [owner, repo] {
        if matches!(segment, "" | "." | "..")
            || !segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        {
            return Err("Specify a GitHub owner/repository".into());
        }
    }
    let available = project
        .invoke(
            "list_project_automation_subscriptions",
            &json!({"space":args["space"]}),
        )
        .await?;
    if !rows(&available, "items")?
        .iter()
        .any(|hook| hook["id"] == source["subscription_id"] && hook["source_type"] == "github")
    {
        return Err("Select an active GitHub webhook in this project".into());
    }
    Ok(())
}

pub(super) fn drafts(args: &Value, plan: &Plan<'_>, assignment: Option<&Value>) -> Value {
    let english = args["locale"] == "en";
    let create = |name: &str, prompt: &str, trigger: Value| {
        let mut rule = trigger;
        rule["name"] = json!(plan.name(name));
        rule["enabled"] = json!(false);
        rule["target_kind"] = json!("agent");
        rule["target_id"] = json!(plan.bindings.get("product"));
        rule["prompt"] = json!(prompt);
        if let Some(id) = assignment {
            rule["assignment_id"] = id.clone();
        }
        rule
    };
    let schedule = |cron: &str| {
        json!({"trigger_type":"schedule","cron_expression":cron,
        "timezone":"Asia/Shanghai","workday_only":false,"event_config":{"execution_target":"create_issue"}})
    };
    let analytics = |prompt: &str| {
        let target = &args["posthog"];
        match (target["project_id"].as_u64(), target["dashboard_id"].as_u64()) {
            (Some(project), Some(dashboard)) if english => format!(
                "Use PostHog project {project}, dashboard {dashboard}. Verify both IDs on the authorized instance before proceeding. {prompt}"
            ),
            (Some(project), Some(dashboard)) => format!(
                "请先在已授权的 PostHog 实例上核对项目 {project} 和看板 {dashboard}。{prompt}"
            ),
            _ => prompt.to_owned(),
        }
    };
    let mut rules = vec![
        create(
            if english {
                "Half-day review and delivery"
            } else {
                "半日分析与开发交付"
            },
            &analytics(if english {
                "Have analytics compare the last complete 12 hours with comparable periods on the previous seven days using the authorized PostHog API. Report sample sizes and missing data. Reconcile missed feedback within project access and deduplicate against current Issues and PRs. Prioritize evidenced defects and improvements to developing Wework in Wework. Follow the delivery stages only when there is a justified candidate. Do not copy private records or open empty work."
            } else {
                "请数据分析用已授权的 PostHog API 对比最近完整 12 小时与过去七天同时间段，说明样本、分母和采集缺口。在项目授权范围内核对遗漏反馈，排除周期分析事项，并与需求和 PR 查重。优先改善用 Wework 开发 Wework 的效率和修复有证据的缺陷。有可验证的选题才进入交付流程。无新证据则记录结论，不复制私人材料。"
            }),
            schedule("0 9,21 * * *"),
        ),
        create(
            if english {
                "Industry review"
            } else {
                "行业动态分析"
            },
            if english {
                "Review public releases in the last seven days. Cite original links and dates, check for duplicate proposals and validate relevance against internal evidence. Never disclose internal information to search providers. Record a finding only when useful. Do not implement solely on the basis of industry news."
            } else {
                "查阅近七天公开发布的 AI 编程、协作和助理功能动态，列出原始出处与日期。对照已有需求和内部证据评估价值。检索不得携带内部信息。无有效信号就记录结论，不因行业新闻直接开发。"
            },
            schedule("0 8 * * *"),
        ),
        create(
            if english {
                "PostHog dashboard maintenance"
            } else {
                "PostHog 看板迭代"
            },
            &analytics(if english {
                "Have analytics review two weeks of aggregate usage and released changes via the authorized PostHog API. Preserve existing definitions and save the prior configuration before a justified edit. Validate the query and read back the dashboard. If access is missing, report it without changing anything. Never include credentials or user records."
            } else {
                "请数据分析仅通过已授权的 PostHog API 复核近两周的聚合数据、指标定义和已发布改动的效果。只在有明确决策用途时调整看板，保留原定义和可回退的脱敏配置。验证查询并回读看板。缺少权限时记录缺口，不写入凭证或个人明细。"
            }),
            schedule("0 8 * * 1"),
        ),
    ];
    if args["space"]["project_store"] == "backend" {
        rules.push(create(
            if english {"Triage feedback candidates"} else {"反馈候选研判"},
            if english {"Validate the classified candidate in this Issue. Deduplicate and verify the evidence independently before delivery. Do not use private history or poll the source."}
            else {"在当前事项中查重，核实影响和复现条件。脱敏分类只代表待核实的线索。独立验证后再交付，不读取私人历史，不轮询来源。"},
            json!({"trigger_type":"event","event_type":"task.created","event_config":{"execution_target":"existing_issue","tags":["feedback-candidate"]}})));
        if let Some(source) = args.get("github") {
            for (event, en, zh) in [
                (
                    "change_request.checks_failed",
                    "Investigate CI failure",
                    "核查 CI 失败",
                ),
                (
                    "change_request.checks_completed",
                    "Verify CI results",
                    "核查 CI 结果",
                ),
                (
                    "change_request.merge_conflict",
                    "Investigate PR conflict",
                    "核查 PR 冲突",
                ),
            ] {
                rules.push(create(if english {en} else {zh},
                    if english {"Resume the bound PR only. Recheck its current head, all required checks and conflicts. Diagnose verified failures, test the fix and update the head binding after each push. Ignore stale signals. CodeRabbit is advisory. Leave merging and release to people."}
                    else {"仅接续已绑定的 PR。核对最新提交、全部必需检查和冲突，忽略过期通知。先定位失败原因，再修复、测试，每次推送后更新绑定。CodeRabbit 仅供参考。合并和发布由人决定。"},
                    json!({"trigger_type":"event","event_type":event,"event_config":{"execution_target":"continue_binding","require_head_match":true,
                        "subscription_id":source["subscription_id"],"repositories":[source["repository"]]}})));
            }
        }
    }
    Value::Array(rules)
}
