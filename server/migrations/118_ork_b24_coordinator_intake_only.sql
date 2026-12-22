-- ORK: disable B24 review queue workflow; coordinator-only intake (admin cleanup).

UPDATE admin_tasks
   SET status = 'done',
       done_at = COALESCE(done_at, NOW()),
       result_text = 'Правило изменено: рекламации создаёт только Координатор'
 WHERE kind = 'ork_review'
   AND status = 'open';

UPDATE ork_b24_review_queue
   SET resolved_at = COALESCE(resolved_at, NOW()),
       resolution = COALESCE(resolution, 'ignored'),
       resolution_note = CASE
         WHEN BTRIM(resolution_note) = '' THEN 'Правило изменено: рекламации создаёт только Координатор'
         WHEN resolution_note NOT LIKE '%Правило изменено: рекламации создаёт только Координатор%'
         THEN resolution_note || E'\nПравило изменено: рекламации создаёт только Координатор'
         ELSE resolution_note
       END
 WHERE resolved_at IS NULL;