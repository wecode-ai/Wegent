CAST(CASE WHEN ((SELECT max(loop_item_executions.completed_at) AS max_1
FROM loop_item_executions
WHERE loop_item_executions.loop_item_id = loop_items.id AND loop_item_executions.status IN ('completed', 'failed', 'cancelled')) > CASE WHEN ((SELECT max(attention_node.created_at) AS max_2
FROM loop_items AS attention_node
WHERE attention_node.resource_type = 'comment' AND attention_node.loop_item_id = loop_items.id AND (attention_node.deleted_at IS NULL OR attention_node.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))) > loop_items.updated_at) THEN (SELECT max(attention_node.created_at) AS max_2
FROM loop_items AS attention_node
WHERE attention_node.resource_type = 'comment' AND attention_node.loop_item_id = loop_items.id AND (attention_node.deleted_at IS NULL OR attention_node.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))) ELSE loop_items.updated_at END) THEN (SELECT max(loop_item_executions.completed_at) AS max_1
FROM loop_item_executions
WHERE loop_item_executions.loop_item_id = loop_items.id AND loop_item_executions.status IN ('completed', 'failed', 'cancelled')) ELSE CASE WHEN ((SELECT max(attention_node.created_at) AS max_2
FROM loop_items AS attention_node
WHERE attention_node.resource_type = 'comment' AND attention_node.loop_item_id = loop_items.id AND (attention_node.deleted_at IS NULL OR attention_node.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))) > loop_items.updated_at) THEN (SELECT max(attention_node.created_at) AS max_2
FROM loop_items AS attention_node
WHERE attention_node.resource_type = 'comment' AND attention_node.loop_item_id = loop_items.id AND (attention_node.deleted_at IS NULL OR attention_node.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))) ELSE loop_items.updated_at END END AS CHAR)
