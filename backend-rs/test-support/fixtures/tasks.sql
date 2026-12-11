-- SPDX-FileCopyrightText: 2026 Weibo, Inc.
--
-- SPDX-License-Identifier: Apache-2.0

CREATE TABLE tasks (
    id BIGINT NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    kind VARCHAR(32) NOT NULL,
    name VARCHAR(255) NOT NULL,
    namespace VARCHAR(64) NOT NULL,
    json JSON NOT NULL,
    is_active TINYINT NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    project_id BIGINT NOT NULL DEFAULT 0,
    client_origin VARCHAR(32) NULL,
    is_group_chat TINYINT NOT NULL DEFAULT 0
)
