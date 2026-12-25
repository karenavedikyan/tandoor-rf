import type { Pool } from "pg";

/** Rich KB fixtures for browser QA (screenshots, manual checks). */
export async function seedKbDemo(pool: Pool, adminId: string, staffId: string): Promise<{ entryId: string }> {
  const entry = await pool.query<{ id: string }>(
    `INSERT INTO kb_entries (title, body_text, fields, entry_type, departments, tags, status, created_by, merged_count)
     VALUES (
       'Срок ответа клиенту по рекламации',
       'Ответ клиенту отправляем в течение 2 рабочих дней после согласования решения. Исключение — ожидание ответа фабрики.',
       '{"Срок":"2 рабочих дня","Ответственный":"ОРК"}'::jsonb,
       'rules', ARRAY['ork'], ARRAY['сроки','клиент'], 'approved', $1::uuid, 2
     ) RETURNING id::text`,
    [adminId],
  );
  const entryId = entry.rows[0]!.id;

  const draft = await pool.query<{ id: string }>(
    `INSERT INTO kb_entries (title, body_text, entry_type, departments, tags, status, created_by)
     VALUES ('Черновик: шаблон письма', 'Текст в работе.', 'templates', ARRAY['sales'], ARRAY['черновик'], 'draft', $1::uuid)
     RETURNING id::text`,
    [staffId],
  );
  const review = await pool.query<{ id: string }>(
    `INSERT INTO kb_entries (title, body_text, entry_type, departments, tags, status, created_by)
     VALUES ('Проверка: дефект фасада', 'Описание кейса на проверке.', 'defects', ARRAY['ork'], ARRAY['фасад'], 'review', $1::uuid)
     RETURNING id::text`,
    [staffId],
  );
  await pool.query(
    `INSERT INTO kb_entries (title, body_text, entry_type, departments, status, created_by)
     VALUES ('Архив: старая инструкция', 'Снято с публикации.', 'instructions', ARRAY['gen'], 'archive', $1::uuid)`,
    [adminId],
  );

  await pool.query(
    `INSERT INTO kb_entry_sources (entry_id, kind, name, url, author_label, author_user_id)
     VALUES ($1::uuid, 'file', 'reglament-ork.pdf', NULL, 'Иванова М.', $2::uuid),
            ($1::uuid, 'web', 'Сайт производителя', 'https://example.com/factory', 'Библиотекарь (ИИ)', NULL),
            ($1::uuid, 'note', 'Заметка координатора', NULL, 'Петров А.', $2::uuid)`,
    [entryId, staffId],
  );
  await pool.query(
    `INSERT INTO kb_entry_versions (entry_id, version_n, author_label, author_user_id, change_summary) VALUES
     ($1::uuid, 1, 'Библиотекарь (ИИ)', NULL, 'Создание записи'),
     ($1::uuid, 2, 'Администратор', $2::uuid, 'Уточнение срока'),
     ($1::uuid, 3, 'Библиотекарь (ИИ)', NULL, 'Объединение источников')`,
    [entryId, adminId],
  );
  await pool.query(
    `INSERT INTO kb_entry_related (entry_id, related_entry_id) VALUES ($1::uuid, $2::uuid)`,
    [entryId, review.rows[0]!.id],
  );

  const uploads = await pool.query<{ id: string }>(
    `INSERT INTO kb_uploads (author_user_id, kind, name, state, result_text, note_text, url) VALUES
     ($1::uuid, 'note', 'Заметка о встрече', 'queue', NULL, 'Клиент просил перезвонить', NULL),
     ($1::uuid, 'link', 'Ссылка на регламент-очень-длинное-название-для-проверки-переноса', 'done', 'Добавлено в запись', NULL, 'https://example.com/reg/очень-длинный-путь-для-проверки-переноса'),
     ($1::uuid, 'file', 'photo-defect.jpg', 'ask', 'Нужно уточнение', NULL, NULL),
     ($1::uuid, 'note', 'Конфиденциальное письмо', 'conf', 'Ждёт админа', 'Данные по зарплате', NULL)
     RETURNING id::text`,
    [staffId],
  );

  const jpgBytes = Buffer.from(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/EABUBAQEAAAAAAAAAAAAAAAAAAAAB/9oADAMBAAIQAxAAAAGf/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9k=",
    "base64",
  );
  await pool.query(`INSERT INTO kb_upload_blobs (upload_id, content) VALUES ($1::uuid, $2)`, [
    uploads.rows[2]!.id,
    jpgBytes,
  ]);

  await pool.query(
    `INSERT INTO kb_questions (kind, title, entry_id, upload_id, variant_a, variant_b, url, hint_text, state) VALUES
     ('conflict', 'Разные сроки ответа', $1::uuid, NULL,
      '{"who":"Библиотекарь (ИИ)","text":"2 рабочих дня"}'::jsonb,
      '{"who":"Старая инструкция","text":"3 рабочих дня"}'::jsonb,
      NULL, 'Сверьте с актуальным регламентом', 'open'),
     ('dup', 'Похожая запись', $1::uuid, NULL,
      '{"who":"Библиотекарь (ИИ)","text":"Совпадение 92%"}'::jsonb,
      '{"who":"Кандидат","text":"Срок ответа поставщику"}'::jsonb,
      NULL, 'Можно объединить', 'open'),
     ('private', 'Конфиденциальные данные', NULL, $2::uuid,
      '{"who":"Библиотекарь (ИИ)","text":"Персональные данные в файле"}'::jsonb,
      NULL, NULL, 'Решение только администратора', 'open'),
     ('web', 'Данные из интернета', $1::uuid, NULL,
      '{"who":"Библиотекарь (ИИ)","text":"Найдено на сайте"}'::jsonb,
      NULL, 'https://example.com/article', 'Источник не подтверждён', 'open')`,
    [entryId, uploads.rows[3]!.id],
  );

  await pool.query(
    `INSERT INTO kb_questions (kind, title, entry_id, variant_a, state, result, comment_text, decided_at) VALUES
     ('dup', 'Решённый дубль', $1::uuid, '{"who":"Библиотекарь (ИИ)","text":"Оставили одну запись"}'::jsonb,
      'accepted', 'accepted', 'Объединили вручную', NOW() - INTERVAL '1 day')`,
    [entryId],
  );

  void draft;
  return { entryId };
}