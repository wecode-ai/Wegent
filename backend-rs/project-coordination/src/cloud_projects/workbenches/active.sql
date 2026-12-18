FROM loop_items i
JOIN loop_items g ON g.resource_type='wb_grant'
    AND g.storage_prefix=CONCAT('wb:g:',i.parent_id,':',i.metadata->>'$.app')
    AND g.status='enabled'
JOIN loop_items r ON r.resource_type='wb_release' AND r.id=i.path
    AND r.metadata->'$.app'=i.metadata->'$.app' AND r.status='passed'
    AND i.resource_type='wb_install' AND i.status='enabled'
