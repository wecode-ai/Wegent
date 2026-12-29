// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Resolve interactive mind-map scope for Socket.IO chat.
use super::knowledge_documents_content::access;
use super::permissions::EntityResolvers;
use crate::http_compat::FastApiError;
use brz_mysql::FromMysqlRow;

fn not_found(detail: &str) -> FastApiError {
    FastApiError::detail(brz_http_server::StatusCode::NOT_FOUND, detail)
}

pub async fn resolve_node_scope(
    mysql: &brz_mysql::MysqlService,
    redis: Option<&brz_redis::RedisService>,
    resolvers: &EntityResolvers,
    user_id: i64,
    knowledge_base_id: i64,
    artifact_id: &str,
    node_id: &str,
) -> Result<(String, Vec<i64>), FastApiError> {
    let kb = access::knowledge_base_record(mysql, knowledge_base_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Knowledge base not found"))?;
    if !access::knowledge_base_access(mysql, redis, resolvers, &kb, user_id)
        .await
        .map_err(internal)?
    {
        return Err(not_found("Knowledge base not found"));
    }
    #[derive(FromMysqlRow)]
    struct NodeArtifact {
        artifact_type: String,
        status: String,
        content: Option<String>,
        source_document_ids: Option<brz_mysql::Json<Vec<i64>>>,
    }
    let artifact: NodeArtifact = mysql.fetch_optional(
        "SELECT artifact_type, status, content, source_document_ids FROM knowledge_artifacts WHERE knowledge_base_id=? AND artifact_id=?",
        (knowledge_base_id, artifact_id),
    ).await.map_err(internal)?.ok_or_else(|| not_found("Artifact not found"))?;
    let invalid = |message| FastApiError::detail(brz_http_server::StatusCode::BAD_REQUEST, message);
    if artifact.status != "succeeded" || artifact.artifact_type != "mind_map" {
        return Err(invalid("Interactive mind map is not available"));
    }
    let content: serde_json::Value =
        serde_json::from_str(artifact.content.as_deref().unwrap_or_default())
            .map_err(|_| invalid("This mind map does not support interactive questions"))?;
    let nodes = content["nodes"]
        .as_array()
        .filter(|nodes| !nodes.is_empty())
        .ok_or_else(|| invalid("This mind map does not support interactive questions"))?;
    if !nodes
        .iter()
        .any(|node| node["id"].as_str().map(str::trim) == Some(node_id))
    {
        return Err(invalid("Mind map node not found"));
    }
    let mut sources = artifact
        .source_document_ids
        .map_or_else(Vec::new, |ids| ids.0);
    let available = available_documents(mysql, knowledge_base_id, &sources).await?;
    sources.retain(|id| available.contains(id));
    if sources.is_empty() {
        return Err(invalid("Mind map source documents are no longer available"));
    }
    let document = kb.kinds_json.to_value();
    let name = match document["spec"]["name"]
        .as_str()
        .filter(|name| !name.is_empty())
    {
        Some(name) => name.to_owned(),
        None => {
            let (name,): (String,) = mysql
                .fetch_one("SELECT name FROM kinds WHERE id=?", (knowledge_base_id,))
                .await
                .map_err(internal)?;
            name
        }
    };
    Ok((name, sources))
}

fn internal(error: impl std::fmt::Debug) -> FastApiError {
    tracing::error!(?error, "knowledge artifacts dependency failure");
    FastApiError::detail(
        brz_http_server::StatusCode::SERVICE_UNAVAILABLE,
        "Artifact generation is unavailable",
    )
}

/// Return the active, indexed subset of the requested knowledge-base documents.
pub async fn available_documents(
    mysql: &brz_mysql::MysqlService,
    knowledge_base_id: i64,
    sources: &[i64],
) -> Result<std::collections::HashSet<i64>, FastApiError> {
    let available: Vec<(i64,)> = mysql.fetch_all(
        "SELECT id FROM knowledge_documents WHERE kind_id=? AND index_status='success' AND is_active=true AND JSON_CONTAINS(?, CAST(id AS JSON))",
        (knowledge_base_id, serde_json::to_string(sources).map_err(internal)?),
    ).await.map_err(internal)?;
    let available: std::collections::HashSet<i64> = available.into_iter().map(|(id,)| id).collect();
    Ok(available)
}
