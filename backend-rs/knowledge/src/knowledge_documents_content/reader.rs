// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};

/// `knowledge_documents` columns as rendered by
/// `db.query(KnowledgeDocument)`.
pub const DOCUMENT_COLUMNS: &str = "knowledge_documents.id AS knowledge_documents_id, \
     knowledge_documents.kind_id AS knowledge_documents_kind_id, \
     knowledge_documents.attachment_id AS knowledge_documents_attachment_id, \
     knowledge_documents.name AS knowledge_documents_name, \
     knowledge_documents.file_extension AS knowledge_documents_file_extension, \
     knowledge_documents.file_size AS knowledge_documents_file_size, \
     knowledge_documents.status AS knowledge_documents_status, \
     knowledge_documents.user_id AS knowledge_documents_user_id, \
     knowledge_documents.is_active AS knowledge_documents_is_active, \
     knowledge_documents.index_status AS knowledge_documents_index_status, \
     knowledge_documents.index_generation AS knowledge_documents_index_generation, \
     knowledge_documents.splitter_config AS knowledge_documents_splitter_config, \
     knowledge_documents.source_type AS knowledge_documents_source_type, \
     knowledge_documents.source_config AS knowledge_documents_source_config, \
     knowledge_documents.origin AS knowledge_documents_origin, \
     knowledge_documents.folder_id AS knowledge_documents_folder_id, \
     knowledge_documents.summary AS knowledge_documents_summary, \
     knowledge_documents.chunks AS knowledge_documents_chunks, \
     knowledge_documents.created_at AS knowledge_documents_created_at, \
     knowledge_documents.updated_at AS knowledge_documents_updated_at";

/// `knowledge_document_external_sources` columns.
pub(crate) const EXTERNAL_SOURCE_COLUMNS: &str = "knowledge_document_external_sources.document_id \
     AS knowledge_document_external_sources_document_id, \
     knowledge_document_external_sources.kind_id \
     AS knowledge_document_external_sources_kind_id, \
     knowledge_document_external_sources.external_provider \
     AS knowledge_document_external_sources_external_provider, \
     knowledge_document_external_sources.external_resource_id \
     AS knowledge_document_external_sources_external_resource_id";

pub async fn external_sources_by_document_ids<M>(mysql: &M, document_ids: &[i64]) -> MysqlResult<()>
where
    M: Mysql,
{
    if document_ids.is_empty() {
        return Ok(());
    }
    let ids = document_ids
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    #[derive(Debug, FromMysqlRow)]
    struct Row {
        #[allow(dead_code)]
        knowledge_document_external_sources_document_id: i64,
    }
    let _: Vec<Row> = mysql
        .fetch_all(
            &format!(
                "SELECT {EXTERNAL_SOURCE_COLUMNS} \n\
                 FROM knowledge_document_external_sources \n\
                 WHERE knowledge_document_external_sources.document_id IN ({ids})"
            ),
            (),
        )
        .await?;
    Ok(())
}
