SELECT {columns}
FROM loop_items
WHERE loop_items.task_user_id = ?
  AND loop_items.device_id IN ({device_ids})
  AND loop_items.task_id = ?
  AND IF(loop_items.unlinked_at IS NULL OR
         CAST(loop_items.unlinked_at AS UNSIGNED) IN (19700101000000,19700101000001),1,0)=1
  AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN
       ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))
  AND loop_items.resource_type IN ('execution')
  AND {project_access}
ORDER BY loop_items.sort_order DESC, loop_items.linked_at DESC, loop_items.id DESC
LIMIT 1
