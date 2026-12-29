 WHEN (loop_items.assignee_user_id = {user_id} AND loop_items.status IN ('inbox', 'pending') AND NOT (EXISTS (SELECT loop_items_1.id
FROM loop_items AS loop_items_1
WHERE loop_items_1.loop_item_id = loop_items.id AND loop_items_1.task_user_id = {user_id} AND (loop_items_1.unlinked_at IS NULL OR loop_items_1.unlinked_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_items_1.resource_type IN ('execution'))) AND (SELECT loop_item_executions.status
FROM loop_item_executions
WHERE loop_item_executions.loop_item_id = loop_items.id ORDER BY loop_item_executions.id DESC
 LIMIT 1) IS NULL) THEN 1 WHEN (loop_items.status = 'in_progress' OR (SELECT loop_item_executions.status
FROM loop_item_executions
WHERE loop_item_executions.loop_item_id = loop_items.id ORDER BY loop_item_executions.id DESC
 LIMIT 1) IN ('queued', 'claimed', 'running', 'cancel_requested')) THEN 2
