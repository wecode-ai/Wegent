//! Assemble administrator-managed connector capabilities for execution.
//!
//! Read only the catalog and the caller's grants here. The MCP endpoint checks
//! authorization again and owns upstream discovery, refresh, and invocation.
use brz_mysql::MysqlService;
use serde_json::{Value, json};
use std::collections::HashSet;
use wegent_connector_apps::{ConnectorApp, ExecutionApp as App, ExecutionApps, execution_apps};

use super::dispatch::ExecutionRequest;
use super::ghost::MergedGhostCapabilities;
use super::skills::BotSkills;
use wegent_http_compat::FastApiError;
use wegent_protocol::dispatch::ConnectorAuthorization;

pub(super) async fn attach(
    mysql: &MysqlService,
    request: &mut ExecutionRequest,
    user_message: &str,
    requested_skills: &HashSet<&str>,
    ghost: &MergedGhostCapabilities,
    has_local_device: bool,
    member_skills: &mut [BotSkills],
) -> Result<(), FastApiError> {
    let shell = request.bot[0]["shell_type"].as_str().unwrap_or("Chat");
    if !matches!(shell, "Chat" | "Codex" | "ClaudeCode") || request.auth_token.is_empty() {
        return Ok(());
    }
    let ambient = allows_ambient_connectors(request, shell);
    let selected = if ambient || has_local_device {
        Vec::new()
    } else {
        explicit_provider_skill_indices(request, requested_skills, ghost)
    };
    let selected_members = !ambient
        && !has_local_device
        && member_skills
            .iter()
            .any(|member| member.skills.iter().any(needs_scoped_provider));
    if !ambient && selected.is_empty() && !selected_members {
        return Ok(());
    }
    let apps = match execution_apps(mysql, request.user_id, &request.user_name)
        .await
        .map_err(super::request::dependency)?
    {
        ExecutionApps::EmptyCatalog => return Ok(()),
        ExecutionApps::InactiveCaller => return Err(FastApiError::internal()),
        ExecutionApps::Visible(apps) => apps,
    };
    if ambient {
        assemble(
            request,
            &apps,
            user_message,
            requested_skills,
            has_local_device,
        );
    } else {
        for index in selected {
            attach_explicit_provider_skill(&mut request.skill_configs[index], &apps);
        }
        for member in member_skills {
            for skill in member
                .skills
                .iter_mut()
                .filter(|skill| needs_scoped_provider(skill))
            {
                attach_explicit_provider_skill(skill, &apps);
            }
        }
    }
    tracing::info!(
        user_id = request.user_id,
        visible_apps = apps.len(),
        available_apps = apps.iter().filter(|app| app.available).count(),
        has_local_device,
        "connector execution capabilities assembled"
    );
    Ok(())
}

fn needs_scoped_provider(skill: &Value) -> bool {
    skill["connector_slug"].is_string() && skill.get("mcpServers").is_none()
}

fn attach_explicit_provider_skill(skill: &mut Value, apps: &[App]) {
    let slug = skill["connector_slug"].as_str().unwrap_or_default();
    let app = scoped_provider_app(apps, slug);
    skill["connector_available"] = json!(app.is_some_and(|app| app.available));
    if let Some(app) = app.filter(|app| app.available) {
        let slug = &app.config.slug;
        skill["connector_slug"] = json!(slug);
        set_scoped_skill_mcp(
            skill,
            "${{backend_api_url}}/mcp/connectors/sse",
            "${{task_token}}",
            slug,
        );
    }
}

fn explicit_provider_skill_indices(
    request: &ExecutionRequest,
    requested_skills: &HashSet<&str>,
    ghost: &MergedGhostCapabilities,
) -> Vec<usize> {
    let configured: HashSet<_> = ghost.skills.iter().map(String::as_str).collect();
    request
        .skill_configs
        .iter()
        .enumerate()
        .filter(|(_, skill)| {
            needs_scoped_provider(skill)
                && skill["name"].as_str().is_some_and(|name| {
                    requested_skills.contains(name)
                        || (configured.contains(name)
                            && ghost
                                .skill_refs
                                .get(name)
                                .and_then(|reference| reference["skill_id"].as_i64())
                                .is_none_or(|id| skill["skill_id"].as_i64() == Some(id)))
                })
        })
        .map(|(index, _)| index)
        .collect()
}

fn allows_ambient_connectors(request: &ExecutionRequest, shell: &str) -> bool {
    if shell != "Codex" || request.collaboration_model != "coordinate" {
        return true;
    }
    let Some(bots) = request.bot.as_array().filter(|bots| bots.len() > 1) else {
        return true;
    };
    // Native Codex children inherit this session's MCP connections. Resolved
    // Ghost/Skill MCP grants remain on their Bots and still undergo validation.
    // Ambient connectors can be shared only by Bots that all follow this runner.
    bots.iter()
        .all(|bot| bot["capability_mode"] == "follow_device")
}

fn assemble(
    request: &mut ExecutionRequest,
    apps: &[App],
    user_message: &str,
    requested_skills: &HashSet<&str>,
    has_local_device: bool,
) {
    let shell = request.bot[0]["shell_type"]
        .as_str()
        .unwrap_or("Chat")
        .to_owned();
    let chat = shell == "Chat";
    let message = prompt_text(&request.prompt).to_lowercase();
    let user_message = user_message.to_lowercase();
    let (excluded, excluded_offsets) = if chat {
        connector_exclusions(apps, &user_message)
    } else {
        (HashSet::new(), HashSet::new())
    };
    let selected: HashSet<String> = request
        .preload_skills
        .iter()
        .chain(&request.user_selected_skills)
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let explicit = update_provider_skills(request, apps, &selected, has_local_device);
    if chat && request.enable_tools && !request.is_group_chat && !request.stateless {
        let authorizations = requested_authorizations(
            request,
            apps,
            &user_message,
            requested_skills,
            &excluded,
            &excluded_offsets,
        );
        let mut preloaded = request
            .preload_skills
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<HashSet<_>>();
        for authorization in authorizations.iter().filter(|app| app.preflight) {
            for skill in &authorization.personal_skills {
                if preloaded.insert(skill.clone()) {
                    request.preload_skills.push(json!(skill));
                }
            }
        }
        request.connector_authorization = authorizations;
    }
    let available: Vec<_> = apps.iter().filter(|app| app.available).collect();
    if chat || !has_local_device {
        if available
            .iter()
            .any(|app| app.config.tool_loading_mode == "static")
        {
            add_server(
                request,
                server(request, "wegent-connectors", None, false, chat),
                chat,
            );
        }
        if shell == "ClaudeCode"
            && available
                .iter()
                .any(|app| app.config.tool_loading_mode == "lazy")
        {
            // Compact access must survive keyword and explicit Skill preloading:
            // Claude can filter eager identities beyond its 128-character limit.
            add_server(request, server(request, "wca", None, true, false), false);
        }
        for app in available
            .iter()
            .filter(|app| app.config.tool_loading_mode == "lazy")
        {
            if explicit.contains(&app.config.slug) {
                continue;
            }
            let name = format!("wegent-connector-{}", app.config.slug);
            let matched = keywords_match(&message, app);
            if shell == "ClaudeCode" && !matched {
                continue;
            }
            let scoped = server(
                request,
                &name,
                Some(&app.config.slug),
                !chat && !matched,
                chat,
            );
            if chat {
                let mut skill = lazy_skill(&app.config);
                if matched {
                    add_server(request, scoped, true);
                    if !request.preload_skills.contains(&json!(name)) {
                        request.preload_skills.push(json!(name));
                    }
                } else {
                    skill["mcpServers"] =
                        json!({(name.clone()): skill_server(request, &app.config.slug)});
                }
                if !request.skill_names.contains(&json!(name)) {
                    request.skill_names.push(json!(name));
                    request.skill_configs.push(skill);
                }
            } else {
                add_server(request, scoped, false);
            }
        }
    }
    if let Some(block) =
        connector_guidance(apps, &message, &selected, &request.skill_configs, &excluded)
    {
        if chat {
            // Chat Shell reads the system instructions for every turn, including continuations.
            if !request.system_prompt.is_empty() {
                request.system_prompt.push_str("\n\n");
            }
            request.system_prompt.push_str(&block);
        } else if let Some(text) = request.prompt.as_str() {
            // Resumed coding sessions can retain their original system instructions.
            request.prompt = json!(format!("{text}\n\n{block}"));
        } else if let Some(parts) = request.prompt.as_array_mut() {
            parts.push(json!({"type": "text", "text": block}));
        }
    }
}

fn update_provider_skills(
    request: &mut ExecutionRequest,
    apps: &[App],
    selected: &HashSet<String>,
    local: bool,
) -> HashSet<String> {
    let mut explicit = HashSet::new();
    let coding = request.bot[0]["shell_type"] != "Chat";
    let token = if coding {
        "${{task_token}}".into()
    } else {
        request.auth_token.clone()
    };
    let connector_url = if coding {
        "${{backend_api_url}}/mcp/connectors/sse".into()
    } else {
        connector_mcp_url(&request.backend_url)
    };
    for skill in &mut request.skill_configs {
        let Some(slug) = skill["connector_slug"].as_str() else {
            continue;
        };
        let app = scoped_provider_app(apps, slug);
        if let Some(app) = app {
            skill["connector_slug"] = json!(app.config.slug);
        }
        let available = app.is_some_and(|app| app.available);
        skill["connector_available"] = json!(available);
        if available {
            skill.as_object_mut().unwrap().remove("mcpServers");
            if let Some(app) = app
                && !local
                && selected.contains(skill["name"].as_str().unwrap_or(""))
                && app.config.tool_loading_mode == "lazy"
            {
                let slug = &app.config.slug;
                set_scoped_skill_mcp(skill, &connector_url, &token, slug);
                explicit.insert(slug.clone());
            }
        }
    }
    explicit
}

fn scoped_provider_app<'a>(apps: &'a [App], slug: &str) -> Option<&'a App> {
    apps.iter()
        .find(|app| app.config.slug == slug || app.provider_slug == Some(slug))
}

fn set_scoped_skill_mcp(skill: &mut Value, url: &str, token: &str, slug: &str) {
    skill["mcpServers"] = json!({
        (format!("wegent-connector-{slug}")): scoped_skill_server(url, token, slug)
    });
}

fn server(
    request: &ExecutionRequest,
    name: &str,
    slug: Option<&str>,
    lazy: bool,
    chat: bool,
) -> Value {
    let mut headers = json!({"Authorization": if chat {
        format!("Bearer {}", request.auth_token)
    } else { "Bearer ${{task_token}}".into() }});
    if let Some(slug) = slug {
        headers["X-Connector-App"] = json!(slug);
    }
    if lazy {
        headers["X-Connector-Loading"] = json!("lazy");
    }
    let mut entry = json!({
        "name": name,
        "type": "streamable-http",
        "url": if chat { connector_mcp_url(&request.backend_url) } else { "${{backend_api_url}}/mcp/connectors/sse".into() },
        "timeout": 180
    });
    entry[if chat { "auth" } else { "headers" }] = headers;
    if lazy && request.bot[0]["shell_type"] == "ClaudeCode" {
        // Compact entry points must be ready before Claude's first model turn.
        // Upstream tool schemas still load only when discovery is called.
        entry["alwaysLoad"] = json!(true);
    }
    entry
}

/// The connector MCP endpoint on the backend that owns it.
///
/// Chat receives concrete URLs; coding uses the normalized runtime API context
/// so the executor can rebind the backend for its own network position.
fn connector_mcp_url(backend: &str) -> String {
    let base = backend.trim_end_matches('/');
    let root = base.strip_suffix("/api").unwrap_or(base);
    format!("{root}/api/mcp/connectors/sse")
}

fn skill_server(request: &ExecutionRequest, slug: &str) -> Value {
    scoped_skill_server(
        &connector_mcp_url(&request.backend_url),
        &request.auth_token,
        slug,
    )
}

fn scoped_skill_server(url: &str, token: &str, slug: &str) -> Value {
    json!({
        "type": "streamable-http",
        "url": url,
        "headers": {"Authorization": format!("Bearer {token}"), "X-Connector-App": slug},
        "timeout": 180
    })
}

fn add_server(request: &mut ExecutionRequest, server: Value, chat: bool) {
    if chat {
        if !request
            .mcp_servers
            .iter()
            .any(|entry| entry["name"] == server["name"])
        {
            request.mcp_servers.push(server);
        }
        return;
    }
    let mut servers = request.bot[0]["mcp_servers"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let scope = server["headers"]["X-Connector-App"].as_str();
    if !servers.iter().any(|entry| {
        entry["name"] == server["name"]
            || (scope.is_some() && entry["headers"]["X-Connector-App"].as_str() == scope)
    }) {
        servers.push(server);
    }
    request.bot[0]["mcp_servers"] = json!(servers);
}

fn lazy_skill(app: &ConnectorApp) -> Value {
    let name = &app.name;
    let slug = &app.slug;
    json!({
        "name": format!("wegent-connector-{slug}"),
        "sandbox_deploy": false,
        "displayName": name,
        "description": format!("Use the administrator-managed {name} connector app. {}", app.description),
        "prompt": format!(
            "# Connector app: {name}\n\nUse the tools exposed for `{slug}` and their declared JSON argument types. \
             Authentication is managed by Wegent. Never request or expose credentials. If a tool reports \
             `connector_auth_required`, or the tool list is empty or missing, tell the user to authorize with \
             [打开 {name} 授权](wegent://modal/connector-oauth?slug={slug})."
        )
    })
}

fn prompt_text(prompt: &Value) -> String {
    if let Some(text) = prompt.as_str() {
        return text.to_owned();
    }
    prompt
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| matches!(part["type"].as_str(), Some("text" | "input_text")))
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn keywords_match(text: &str, app: &App) -> bool {
    let mut normalized_text = None;
    let ordinary_sheet = app.represents_builtin("dingtalk_sheet");
    app.keywords.iter().any(|keyword| {
        let lower = keyword.to_lowercase();
        let phrase = lower.trim();
        if ordinary_sheet {
            // Disjoint terms in these ordinary-sheet aliases also match AI tables.
            let mut terms = phrase.split_whitespace();
            let alias = match (terms.next(), terms.next(), terms.next()) {
                (Some("钉钉"), Some("表格"), None) => Some("钉钉 表格"),
                (Some("dingtalk"), Some("table"), None) => Some("dingtalk table"),
                _ => None,
            };
            if let Some(alias) = alias {
                return normalized_text
                    .get_or_insert_with(|| text.split_whitespace().collect::<Vec<_>>().join(" "))
                    .contains(alias);
            }
        }
        !phrase.is_empty() && phrase.split_whitespace().all(|term| text.contains(term))
    })
}

fn requested_authorizations(
    request: &ExecutionRequest,
    apps: &[App],
    message: &str,
    requested_skills: &HashSet<&str>,
    excluded: &HashSet<&str>,
    excluded_offsets: &HashSet<usize>,
) -> Vec<ConnectorAuthorization> {
    let publication_slugs: HashSet<_> = apps
        .iter()
        .map(|app| app.config.slug.to_lowercase())
        .collect();
    let direct_target =
        directly_requested_connector(apps, message, excluded_offsets, &publication_slugs);
    let mut providers = std::collections::HashMap::<_, Vec<_>>::new();
    for skill in &request.skill_configs {
        if let (Some(slug), Some(name)) = (skill["connector_slug"].as_str(), skill["name"].as_str())
        {
            let personal = skill["mcpServers"]
                .as_object()
                .is_some_and(|servers| !servers.is_empty());
            providers.entry(slug).or_default().push((name, personal));
        }
    }
    apps.iter()
        .filter(|app| app.needs_authorization() && !excluded.contains(app.config.slug.as_str()))
        .filter_map(|app| {
            let preflight = direct_target == Some(app.config.slug.as_str());
            let skills = providers
                .remove(app.config.slug.as_str())
                .unwrap_or_default();
            let requested = preflight
                || (direct_target.is_none()
                    && names_connector_action(message, app, &publication_slugs))
                || skills
                    .iter()
                    .any(|(name, _)| requested_skills.contains(name));
            let candidate = requested || keywords_match(message, app) || !skills.is_empty();
            candidate.then(|| ConnectorAuthorization {
                slug: app.config.slug.clone(),
                name: app.config.name.clone(),
                preflight,
                requested,
                personal_skills: skills
                    .iter()
                    .filter(|(_, personal)| *personal)
                    .map(|(name, _)| (*name).to_owned())
                    .collect(),
                provider_skills: skills
                    .into_iter()
                    .map(|(name, _)| name.to_owned())
                    .collect(),
            })
        })
        .collect()
}

fn names_connector_action(message: &str, app: &App, publication_slugs: &HashSet<String>) -> bool {
    let name = app.config.name.to_lowercase();
    let publication = app.config.slug.to_lowercase();
    let alias = app.provider_slug.map(str::to_lowercase);
    let display_named = !publication_slugs.contains(&name)
        && message.match_indices(&name).any(|(start, _)| {
            standalone_display_name(message, start, &name)
                && requests_connector_action(message, start, true)
        });
    display_named
        || [publication.as_str()]
            .into_iter()
            .chain(
                alias
                    .as_deref()
                    .filter(|slug| !publication_slugs.contains(*slug)),
            )
            .any(|slug| {
                message.match_indices(slug).any(|(start, _)| {
                    standalone_slug(message, start, slug.len(), true)
                        && requests_connector_action(message, start, true)
                })
            })
}

fn directly_requested_connector<'a>(
    apps: &'a [App],
    message: &str,
    excluded_offsets: &HashSet<usize>,
    publication_slugs: &HashSet<String>,
) -> Option<&'a str> {
    let mut name_mentions = Vec::new();
    let mut named_app = None;
    let mut ambiguous_name = false;
    for app in apps {
        let name = app.config.name.to_lowercase();
        let count = name_mentions.len();
        name_mentions.extend(
            message
                .match_indices(&name)
                .filter(|(start, _)| {
                    !excluded_offsets.contains(start)
                        && standalone_display_name(message, *start, &name)
                        && requests_connector_action(message, *start, false)
                })
                .map(|(start, _)| (start, start + name.len(), app.config.slug.as_str())),
        );
        if name_mentions.len() != count {
            ambiguous_name |= named_app.replace(app).is_some();
        }
    }
    // A word inside a display-name mention isn't an explicit publication slug.
    // Track the farthest end so overlap checks also cover nested names.
    name_mentions.sort_unstable();
    let mut covered_ends = Vec::with_capacity(name_mentions.len());
    let mut farthest_end = 0;
    for (_, end, _) in &name_mentions {
        farthest_end = farthest_end.max(*end);
        covered_ends.push(farthest_end);
    }
    // Resolve each occurrence at its strongest matching tier. A second
    // occurrence can name a different publication at a weaker tier.
    let mut slug_mentions = std::collections::BTreeMap::new();
    for (tier, (allow_trailing_period, use_provider_slug)) in
        [(false, false), (false, true), (true, false), (true, true)]
            .into_iter()
            .enumerate()
    {
        for app in apps {
            let slug = if use_provider_slug {
                let Some(alias) = app.provider_slug else {
                    continue;
                };
                alias
            } else {
                &app.config.slug
            }
            .to_lowercase();
            for (start, _) in message.match_indices(&slug) {
                let end = start + slug.len();
                let before_end = name_mentions.partition_point(|(offset, _, _)| *offset < end);
                let overlaps_name = before_end > 0 && covered_ends[before_end - 1] > start;
                let before_start = name_mentions.partition_point(|(offset, _, _)| *offset < start);
                let same_span = !use_provider_slug
                    && (before_start == 0 || covered_ends[before_start - 1] <= start)
                    && before_start < before_end
                    && covered_ends[before_end - 1] == end
                    && name_mentions[before_start..before_end]
                        .iter()
                        .take_while(|(offset, _, _)| *offset == start)
                        .any(|(_, name_end, _)| *name_end == end);
                let explicitly_qualified = same_span
                    && publication_qualifier(&message[end..]).is_some_and(|(qualifier, _)| {
                        qualifier != slug && publication_slugs.contains(qualifier)
                    });
                if (!overlaps_name || (same_span && !explicitly_qualified))
                    && !excluded_offsets.contains(&start)
                    && standalone_slug(message, start, slug.len(), allow_trailing_period)
                    && requests_connector_action(message, start, false)
                {
                    let publication = app.config.slug.as_str();
                    let (matched_tier, _, target) =
                        slug_mentions
                            .entry(start)
                            .or_insert((tier, end, Some(publication)));
                    if *matched_tier == tier && *target != Some(publication) {
                        *target = None;
                    }
                }
            }
        }
    }
    let mut targets = slug_mentions.values().map(|(_, _, target)| *target);
    if let Some(first) = targets.next() {
        let target = first.filter(|_| targets.all(|target| target == first))?;
        let has_other_named_target = name_mentions.into_iter().any(|(start, end, name_slug)| {
            name_slug != target
                && (slug_mentions
                    .range(end..)
                    .next()
                    .is_some_and(|(&next, _)| joins_connector_mentions(&message[end..next]))
                    || slug_mentions.range(..start).next_back().is_some_and(
                        |(_, &(_, previous_end, _))| {
                            joins_connector_mentions(&message[previous_end..start])
                        },
                    ))
        });
        return (!has_other_named_target).then_some(target);
    }
    named_app
        .filter(|_| !ambiguous_name)
        .map(|app| app.config.slug.as_str())
}

fn joins_connector_mentions(between: &str) -> bool {
    matches!(
        between.trim_matches(|c: char| c.is_whitespace() || matches!(c, '`' | '\'' | '"')),
        "and" | "or" | "and/or" | "," | "，" | "、" | "和" | "或" | "与"
    )
}

fn publication_qualifier(suffix: &str) -> Option<(&str, usize)> {
    let (qualifier, rest) = suffix.trim_start().strip_prefix('(')?.split_once(')')?;
    Some((
        qualifier.trim().trim_matches('`'),
        suffix.len() - rest.len(),
    ))
}

fn standalone_display_name(message: &str, start: usize, name: &str) -> bool {
    let is_word = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-');
    let Some(first) = name.bytes().next() else {
        return false;
    };
    let (before, rest) = message.as_bytes().split_at(start);
    let after = &rest[name.len()..];
    let continues_before = before.last().copied().is_some_and(is_word)
        || matches!(before, [.., previous, b'.' | b':'] if is_word(*previous));
    let continues_after = after.first().copied().is_some_and(is_word)
        || matches!(after, [b'.' | b':', next, ..] if is_word(*next));
    !(is_word(first) && continues_before
        || name.bytes().last().is_some_and(is_word) && continues_after)
}

fn standalone_slug(
    message: &str,
    start: usize,
    length: usize,
    allow_trailing_period: bool,
) -> bool {
    let is_slug_character = |byte: &u8| byte.is_ascii_alphanumeric() || b"_.:-".contains(byte);
    let bytes = message.as_bytes();
    let suffix = &bytes[start + length..];
    let suffix = if allow_trailing_period {
        suffix.strip_prefix(b".").unwrap_or(suffix)
    } else {
        suffix
    };
    !start
        .checked_sub(1)
        .and_then(|offset| bytes.get(offset))
        .is_some_and(is_slug_character)
        && !suffix.first().is_some_and(is_slug_character)
}

fn connector_exclusions<'a>(apps: &'a [App], message: &str) -> (HashSet<&'a str>, HashSet<usize>) {
    use std::cmp::Reverse;

    let publications: std::collections::HashMap<_, _> = apps
        .iter()
        .map(|app| (app.config.slug.to_lowercase(), app.config.slug.as_str()))
        .collect();
    let mut mentions = Vec::new();
    for app in apps {
        let slug = app.config.slug.as_str();
        for (target, rank) in [(slug, 0)]
            .into_iter()
            .chain(app.provider_slug.map(|alias| (alias, 1)))
            .chain([(&*app.config.name, 4)])
        {
            let target = target.to_lowercase();
            for (start, _) in message.match_indices(&target) {
                let end = start + target.len();
                if rank == 4 {
                    if standalone_display_name(message, start, &target) {
                        let qualified = publication_qualifier(&message[end..]).and_then(
                            |(qualifier, length)| {
                                publications
                                    .get(qualifier)
                                    .map(|publication| (end + length, *publication))
                            },
                        );
                        let (end, publication) = qualified.unwrap_or((end, slug));
                        mentions.push((start, Reverse(end), rank, publication));
                    }
                } else if standalone_slug(message, start, target.len(), true) {
                    let rank = if standalone_slug(message, start, target.len(), false) {
                        rank
                    } else {
                        rank + 2
                    };
                    mentions.push((start, Reverse(end), rank, slug));
                }
            }
        }
    }
    mentions.sort_unstable();
    let mut excluded = HashSet::new();
    let mut included = HashSet::new();
    let mut excluded_offsets = HashSet::new();
    let mut previous = None;
    for (start, Reverse(end), rank, slug) in mentions {
        let is_excluded = match previous {
            Some((previous_start, previous_end, previous_rank, negated))
                if start < previous_end =>
            {
                if (start, end, rank) != (previous_start, previous_end, previous_rank) {
                    if negated {
                        excluded_offsets.insert(start);
                    }
                    continue;
                }
                negated
            }
            preceding => {
                excludes_connector_at(message, start)
                    || preceding.is_some_and(|(_, previous_end, _, negated)| {
                        negated && joins_connector_mentions(&message[previous_end..start])
                    })
            }
        };
        previous = Some((start, end, rank, is_excluded));
        if is_excluded {
            excluded.insert(slug);
            excluded_offsets.insert(start);
        } else {
            included.insert(slug);
        }
    }
    excluded.retain(|slug| !included.contains(slug));
    (excluded, excluded_offsets)
}

fn excludes_connector_at(message: &str, start: usize) -> bool {
    let prefix = message[..start].trim_end_matches(|character: char| {
        character.is_whitespace() || matches!(character, '`' | '"' | '\'' | '(' | '[')
    });
    let mut words = prefix
        .rsplit(|character: char| !(character.is_alphanumeric() || character == '_'))
        .filter(|word| !word.is_empty());
    match words.next() {
        Some("not" | "without") => true,
        Some("using" | "calling") => words.next() == Some("without"),
        _ => ["而非", "不要使用", "不要用", "不使用", "不调用", "不用"]
            .iter()
            .any(|term| prefix.ends_with(term)),
    }
}

fn requests_connector_action(message: &str, target_offset: usize, allow_compound: bool) -> bool {
    // An incidental mention or a compound turn must not block unrelated work.
    // Ambiguous requests can still get a system link after the agent selects the skill.
    let separators = ["然后", "并且", "同时", "顺便", " and then ", " then "];
    if !allow_compound
        && (message.contains(['\n', '；', ';'])
            || separators
                .iter()
                .any(|separator| message.contains(separator)))
    {
        return false;
    }
    let mut command = message[..target_offset].trim_start();
    if allow_compound {
        command = command.rsplit(['\n', '；', ';']).next().unwrap_or(command);
        for separator in separators {
            if let Some((_, tail)) = command.rsplit_once(separator) {
                command = tail;
            }
        }
        command = command.trim_start();
    }
    if excludes_connector_at(message, target_offset) {
        return false;
    }
    if [
        "关于",
        "如何",
        "怎么",
        "使用说明",
        "不要使用",
        "不要用",
        "不使用",
        "不调用",
        "不用",
        " about ",
        " how to ",
        " without using ",
        " without calling ",
    ]
    .iter()
    .any(|reference| command.contains(reference))
    {
        return false;
    }
    for prefix in ["请", "帮我", "给我", "先", "can you ", "please "] {
        if let Some(rest) = command.strip_prefix(prefix) {
            command = rest.trim_start();
        }
    }
    if [
        "创建",
        "新建",
        "构建",
        "生成",
        "写入",
        "更新",
        "删除",
        "读取",
        "列出",
        "查询",
        "同步",
        "导入",
        "发消息",
        "发送",
        "授权",
    ]
    .iter()
    .any(|verb| command.starts_with(verb))
    {
        return true;
    }
    matches!(
        command.split(|c: char| !c.is_alphanumeric()).next(),
        Some(
            "create"
                | "build"
                | "write"
                | "update"
                | "delete"
                | "read"
                | "list"
                | "search"
                | "send"
                | "sync"
                | "import"
                | "authorize"
        )
    )
}

fn connector_guidance(
    apps: &[App],
    message: &str,
    selected: &HashSet<String>,
    skill_configs: &[Value],
    excluded: &HashSet<&str>,
) -> Option<String> {
    let selected_slugs: HashSet<_> = skill_configs
        .iter()
        .filter(|skill| selected.contains(skill["name"].as_str().unwrap_or("")))
        .filter_map(|skill| skill["connector_slug"].as_str())
        .collect();
    let personal_slugs: HashSet<_> = skill_configs
        .iter()
        .filter(|skill| skill.get("mcpServers").is_some())
        .filter_map(|skill| skill["connector_slug"].as_str())
        .collect();
    let selected_endpoints: HashSet<_> = apps
        .iter()
        .filter(|app| selected_slugs.contains(app.config.slug.as_str()))
        .filter_map(App::normalized_endpoint)
        .collect();
    let pending: Vec<_> = apps
        .iter()
        .filter(|app| {
            !app.available
                && !excluded.contains(app.config.slug.as_str())
                && !personal_slugs.contains(app.config.slug.as_str())
                && (selected_slugs.contains(app.config.slug.as_str())
                    || selected_endpoints.is_empty()
                    || app
                        .normalized_endpoint()
                        .is_none_or(|endpoint| !selected_endpoints.contains(&endpoint)))
                && (app.config.tool_loading_mode == "static"
                    || selected_slugs.contains(app.config.slug.as_str())
                    || message.contains(&app.config.slug.to_lowercase())
                    || message.contains(&app.config.name.to_lowercase())
                    || keywords_match(message, app))
        })
        .collect();
    let in_use = apps.iter().any(|app| {
        app.available
            && (app.config.tool_loading_mode == "static"
                || selected_slugs.contains(app.config.slug.as_str())
                || message.contains(&app.config.slug.to_lowercase())
                || message.contains(&app.config.name.to_lowercase())
                || keywords_match(message, app))
    });
    if pending.is_empty() && !in_use {
        return None;
    }
    let links = pending
        .iter()
        .map(|app| {
            format!(
                "- {} (`{}`): [打开 {} 授权](wegent://modal/connector-oauth?slug={})",
                app.config.name, app.config.slug, app.config.name, app.config.slug
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let authorization = if links.is_empty() {
        String::new()
    } else {
        format!(
            "## Connector apps\n\nThese apps need authorization before their tools are available:\n\
         {links}\n\nDo not claim access before authorization. When needed, repeat the authorization link. \
         Never request or expose credentials. After authorization, continue the original task."
        )
    };
    let link_rules = if in_use {
        "\n\n## Connector tool links\n\nPresent links exactly as returned by the tool. \
         Never decode deep links, derive another URL, or invent a web version. \
         If asked for a web link, explain that the upstream publishes only the returned link."
    } else {
        ""
    };
    Some(format!(
        "<wegent_connector_apps>\n{authorization}{link_rules}\n</wegent_connector_apps>"
    ))
}

#[cfg(test)]
#[path = "connectors_tests.rs"]
mod tests;
