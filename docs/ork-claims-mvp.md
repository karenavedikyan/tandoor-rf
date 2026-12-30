# Рекламации ОРК — этап 1 (MVP)

Раздел «Рекламации» в ЛК, бот MAX «ИИ-агент ОРК» и интеграция с ИИ-агентом ОРК. Миграция `088_ork_claims_approvals.sql`.

## Компоненты

| Что | Где |
|---|---|
| API для агента `/api/ork/v1` (Bearer `ORK_AGENT_API_KEY`, `Idempotency-Key`) | `src/ork/agent-api-router.ts` |
| Правила согласования, резолв согласующих, зона клиента | `src/ork/approval-resolve.ts`, `src/ork/approval-settings.ts`, `src/ork/claim-client.ts`, `src/ork/claim-access.ts` |
| Бизнес-логика: карточки, согласования, решения | `src/ork/service.ts` |
| Справочник агентов | `src/ork/agents-catalog.ts`, таблица `ork_agents` |
| Согласования в MAX/Telegram через ботов ЛК, кнопки `ork:<id>:ok\|no\|edit` | `src/ork/messenger/*`, вебхуки `tanbot-max` / `tanbot-telegram` |
| Вебхук ЛК → агент (outbox, повторы 1/5/30 мин) | `src/ork/agent-webhook.ts` |
| API ЛК `/api/ork/*`, доступ | `src/ork/lk-router.ts`, `src/ork/access.ts` |
| Экраны `/ork/approvals`, `/ork/claims`, `/ork/agents`, `/ork/settings`, карточка `/ork/claims/:id` | `public/ork*.{html,js,css}` |
| Привязка MAX для согласований в общем профиле | `public/profile.html`, `public/profile.js` → `/api/ork/profile/max-*` |

## API агента

- `PUT /api/ork/v1/claims/{b24_task_id}` — карточка; связывает клиента ЛК по ИНН (`lk_client_guid`).
- `PUT /api/ork/v1/agents` — полный состав справочника агентов (`code`, `title`, `responsibility`, `sort_order`, `active`; необязательно `stages[]` — коды P1–P7, M1–M5, F1–F5; `categories[]` — VH, MK, HW, NP, SRV; пустой массив категорий = «Все категории»; если поле не передано — в БД не меняется).
- `GET /api/ork/agents` (ЛК) — карточки агентов: `stages`, `categories`, `responsibility`, `state`, `claims` (`claim_id`, `claim_no`, `stage`), `overdue_count`.
- `GET /api/ork/v1/approval-rules` — действующие правила согласования.
- `POST /api/ork/v1/approvals` — запрос согласования; согласующие определяет ЛК по правилам (`section=ork`, `object_type=claim`). Иные разделы/типы → `422 SECTION_UNSUPPORTED`.
- Остальные маршруты без изменений по смыслу MVP.

## Правила согласования

- Данные: `ork_approval_actions`, `ork_approval_rules`, `ork_approval_second_rule`, журнал `ork_approval_rule_audit`.
- Списание (M4): второй согласующий подключается, только когда сумма претензии не меньше порога из настроек (миграция 120). Без суммы второго ответа нет.
- Псевдороль `ork_specialist`: активные `ork_head` и `ork_executor` в `ork_profiles`.
- Второй согласующий только на действии **P4** при включённых условиях (порог, ТОП/ключевой, повтор).
- M4 → РОП по правилу; M5 → M5_KEY / M5_REGULAR по флагам клиента.
- Два согласующих: ждут оба ответа; при расхождении решает ответ второго согласующего (slot 2), как зафиксировано в коде.
- «Без подтверждения» и неизвестное действие: отвечает согласующий по правилу P4.
- Зона: менеджер / регионал / РОП по клиенту рекламации; эскалация РОП → директор при пустой зоне (см. `approval-resolve.ts`).

## Доступ ЛК

- Команда ОРК (`ork_head`, `ork_executor`, `sales_head`, …): все рекламации отдела.
- `client_manager` без роли согласующего: список/карточка `/api/ork/claims*` недоступны; сводка `#орк` не затрагивается.
- Назначенный согласующий (в т.ч. менеджер ЛК): запросы и карточки по своим назначениям/зоне.
- Настройка согласований: `admin`, `director`.

## Вебхук агенту

События: `approval.decided`, `approval.cancelled`, `approval.requested_by_human`, `approval.overdue` (один раз при первом пересечении `due_at`; поля `approval_id`, `claim_b24_task_id`, `stage`, `due_at`, `pending_roles`), `claim.created` (поля `claim_b24_task_id`, `claim_no`, `claim_id`, `lk_url`, `test_mode`, `source` — `b24` | `lk`, `created_at` МСК; для `lk` — ещё `author`), `claim.b24_comment` (поля `claim_b24_task_id`, `claim_no`, `test_mode`, `comment_id`, `author` { `b24_user_id`, `name` }, `text` до 4000, `created_at` МСК, `attachments` — всегда `[]` для комментариев Б24, `files_in_b24_task` — `true`, если в сообщении были вложения (в т.ч. не прочитанные); для ответа в подзадаче — `subtask` { `b24_task_id`, `title`, `assignee_label` }), `claim.b24_attachments_loaded` (исторические события после старого повторного чтения; новые не создаются), `claim.b24_subtask_completed` (поля `claim_b24_task_id`, `claim_no`, `test_mode`, `completed_at` МСК, `subtask` { `b24_task_id`, `title`, `assignee_label` }), `claim.comment` (поля `text`, `category`, `author`, `claim_b24_task_id`, `claim_no`, `test_mode`, время МСК), `claim.updated_by_human` (поля `changes`, `comment`, `author`, `claim_b24_task_id`, `claim_no`, `test_mode`), `claim.assigned`, `claim.expert_requested`, `claim.expert_answered`, `claim.draft_decided`. Во всех `claim.*` — `test_mode`. Повторы доставки: 1/5/30 мин, `x-pplx-webhook-delivery-id` стабилен на повторах (`claim.created` из Б24 — из номера задачи; `claim.b24_comment` — из номера комментария). Пользовательский повтор: `POST /api/ork/agent-link/retry`. Статус строки связи: `GET /api/ork/agent-link`.

В ЛК карточки файлы с `source` `b24_task` / `b24_comment` / `b24_task_chat` не показываются: ссылка «Файлы в задаче Битрикс24» (поле `b24_url` в карточке и в `GET /api/ork/v1/claims/{taskId}`). Записи в `ork_claim_attachments` из Б24 по-прежнему пишутся для приёма и колонок списка; повторное чтение вложений из Б24 отключено (таблица `ork_b24_comment_attachment_retry`, миграция 125, не используется).

Входящие события Б24: `POST /api/ork/b24/events/:secret` (`ORK_B24_EVENTS_SECRET`), тела `ONTASKADD` / `ONTASKUPDATE` / `ONTASKCOMMENTADD`. `GET /api/ork/v1/claims/{taskId}/attachments` и скачивание по `id` отдают только файлы, загруженные в ЛК (`source=lk`). Поток `GET /api/ork/v1/claims/{taskId}/b24-files/{fileId}` остаётся для сценариев с прямым `fileId` Б24 (без дублирования в списке вложений карточки).

## Напоминания по согласованиям (этап 2)

Фоновый воркер `ORK_APPROVAL_REMINDER_WORKER_ENABLED` (по умолчанию вкл. при `ORK_ENABLED`): за 1 час до `due_at` и каждые 2 часа после срока в окне 09:00–19:00 МСК — ЛК (`ork_approver_reminder_inbox`) и MAX/Telegram с тем же текстом кнопок, что и исходная карточка. Просрочка дублируется админу (`approval_overdue`), если он не согласующий.

## SLA рекламаций в ЛК

В ответах карточки `/api/ork/claims/:id` поля `sla` (`ok` | `warn` | `overdue`) и `sla_due_at`; исходные даты агента — `sla_targets`. Нормы в `ork_settings`: часы/дни по типу этапа (дефолты 2ч / 2д / 1д / 2д).

`GET /api/ork/claims` отдаёт до 3000 видимых рекламаций с колонками списка (короткие id: `num`, `stage`, `status`, …), `tabs` (open / waiting_me / overdue / closed) и `truncated` при обрезке. Поиск, условия и сортировка — в браузере.

`PUT /api/ork/v1/claims/:taskId` (и `ork_claim_upsert`): необязательные `cause`, `fault`, `decision`, `factory`, `defect`, `service_type`, `business_line` (в корне или в `fields`); неизвестное значение списка → 422; отсутствующее поле не затирает сохранённое. Доп. поля клиента при отсутствии 1С: `client.legal_name`, `client_category`, `city`, `client_status`, `payment_type`, `territory`, `regional_name`, `rop_name`.

### agent_blocks (расширение) и блок «Работа агентов»

В каждом элементе `agent_blocks` агент может передать необязательные поля:

- `task` — поручение (до 300 символов);
- `status` — `working` | `done`;
- `kind` — `result` (вывод) или `proposal` (предложение).

Пример записи:

```json
{
  "agent": "coordinator",
  "title": "Координатор",
  "task": "Подготовить решение по претензии",
  "status": "working",
  "kind": "proposal",
  "text": "Предлагаем замену сердцевины со склада.",
  "updated_at": "2026-12-10T15:30:00+03:00"
}
```

`GET /api/ork/claims/:id` дополнительно отдаёт `agent_work` (те же права, что и карточка): сводка по статусам и строки по агентам с поручением, выводом/предложением и списком «Нужно от» для текущего агента.

| Что видит человек в ЛК | Откуда в данных |
|---|---|
| Поручено: … | `task` блока, иначе `responsibility` из каталога `ork_agents` |
| Вывод / Предложение | `kind` + `text` |
| Работает / Готово / Ждёт людей / … | вычисляет сервер в `agent_work.rows[].status` по состоянию претензии |
| Нужно от: … | `agent_work.rows[].needs` (эксперт, согласование, черновик) |

## Переменные окружения

Без изменений относительно MVP (см. таблицу в предыдущей версии документа).

## Вопросы агента к сотруднику

Канал «агент задаёт вопрос с вариантами → ответ → при необходимости запись в базу знаний». Подробности: `ork-agent-question.FLOWS.md`.

- API агента: `POST/GET /api/ork/v1/questions`, события `question.answered|reassigned|escalated`.
- API ЛК: `/api/ork/agent-questions/*`, поле `agent_question` в `GET /api/ork/claims/:id`, `waiting_on.kind = agent_question`.
- Бот: кнопки `orkq:<question_id>:<o1|o2|o3|o4|own>`, устаревшие callback после ответа.
- Планировщик: напоминание 30 мин и эскалация 2 ч рабочего времени; отмена при архиве/закрытии рекламации.

## Уведомления рекламаций в ЛК и боте (единый колокольчик)

События для ленты «Новое» пишутся в `tt_lk_notifications` с полем `claim_id` (этап пройден, закрытие, итог согласования по запросу человека, ответ эксперта). В бот MAX/Telegram уходит тот же текст через outbox `ork.claim.feed`: доставка только в рабочие часы получателя (`isWithinWorkHours`); вне графика сообщение ждёт начала рабочего дня. Повторное событие по той же рекламации заменяет неотправленное сообщение в очереди. Подробности: `lk-unified-bell.FLOWS.md`.

## Блок 1 «Основа» (intake, вложения, чат)

Сценарии: `ork-claim-intake-chat.FLOWS.md`.

- `claim.created` дополнен: `title`, `description` (до 20000, `description_truncated`), `created_by`, `crm`, `attachments[]`, `intake`.
- `GET /claims/:taskId` и `ork_claim_get` отдают `b24_task_description` — тот же текст задачи, что ушёл в `claim.created`.
- `claim.updated_by_human`: `intake_changes[]` (`filled` | `no_data` | `file_added`), актуальный `intake`.
- `claim.chat_message`: `message`, `history`, `intake.missing`, `agent_code`, `thread` (`{ id, kind: "common" | "dm" | "group", title? }`). В личной переписке `agent_code` — выбранный агент, `history` — до 10 **пользовательских** сообщений этой же переписки. В группе на одно сообщение человека уходит **несколько** событий (по одному на каждого действующего агента-участника), у каждого свой `agent_code` и свой `delivery_id`; `history` — до 10 предыдущих сообщений этой группы без служебных строк.
- `claim.chat_joined`: при ручном добавлении агента в **общую** группу — одно событие на агента; `thread: { id, kind: "common" }`, `history` — до 10 последних **пользовательских** сообщений общей группы, `intake.missing`. Повторное добавление после снятия — новое событие и новый `delivery_id`. Для сотрудников события нет.
- ЛК: `GET /api/ork/claims/:id/chat/threads`; `GET|POST .../chat?agent=<код>` — личная переписка; `GET ...?thread_id=` — личная (админ) или **группа** (участник/админ); `GET|PATCH .../chat/members` — состав общей группы; `GET .../chat/candidates`; `POST/PATCH/DELETE .../chat/groups`.
- Агент: `GET|POST .../chat` — для личной переписки или группы обязательны `thread_id` и `agent_code` в `GET` (иначе 403 для группы не-участника); в `POST` необязательный `thread_id`. Ответ с `reply_to` на сообщение группы попадает в группу; ответ «в общую» по `reply_to` группы — 422.
- PUT `/claims/:taskId`: `intake_flags`, `waiting_client`, `fields.client_contact`; пустые `client`/`manager`/`category` не затирают значения.
- `waiting_client` передаётся агентом только пока рекламация действительно ждёт клиента; при смене ожидания (фабрика, согласование и т.д.) агент присылает новую `agent_status_label` и `waiting_client: null`. Поле не должно оставаться в БД после смены контекста — иначе колонка «Чей ход» в списке устареет. При смене этапа сервер сбрасывает `waiting_client` и старую строку статуса, если в том же запросе не пришла новая.
- Ответ `409` `INTAKE_INCOMPLETE` при смене этапа с P1 без данных.
- ЛК: `PATCH /api/ork/claims/:id/intake`, вложения (только ЛК + строка ссылки на задачу Б24 при `b24_files_in_task`), чат; агент: `GET/POST .../attachments` (только ЛК), `GET/POST .../chat`.

## Подзадачи Битрикс24 (координатор)

Флаг `ORK_B24_SUBTASKS_ENABLED`. Координатор создаёт подзадачи под задачей рекламации; текст агента и дедупликация по исполнителю+названию без изменений.

### `POST /api/ork/v1/claims/{b24_task_id}/subtasks`

Заголовок `Idempotency-Key` (1–128 символов), обязателен. Тело:

| Поле | Тип | Описание |
|------|-----|----------|
| `assignee` | `{ "agent_code": string }` или `{ "user_id": uuid }` | Исполнитель с привязкой к Б24 |
| `title` | string | Название (1–500) |
| `description` | string | Текст агента (до 20000); в Б24 после него дописывается строка ссылок на материалы |
| `deadline` | ISO datetime, опционально | Срок подзадачи |
| `attachment_ids` | uuid[] | Вложения рекламации, уже на Диске Б24 (`b24_file_id`) |

В описании задачи Б24 после текста агента отдельной строкой (портал из `BITRIX24_PORTAL_PUBLIC_URL` / хост webhook, без хардкода):

`Все материалы: https://<портал>/company/personal/user/<id исполнителя>/tasks/task/view/<номер задачи рекламации>/`

После успешного `tasks.task.add` исполнитель добавляется **наблюдателем** в задачу рекламации (если ещё не постановщик, ответственный, соисполнитель или наблюдатель): `tasks.task.get` → `tasks.task.update` только с полем `AUDITORS` (прежние + новый). Ошибка доступа не откатывает подзадачу и не меняет HTTP-код ответа; в «Ход работы» — `Не удалось дать доступ к задаче рекламации: <имя>`, плюс аудит.

Ответ (201 при первом `created`, 200 при повторе того же ключа или `unknown`/`failed`):

- поля записи подзадачи: `id`, `idempotency_key`, `status` (`pending` | `created` | `failed` | `unknown`), `b24_task_id`, `title`, `description` (только текст агента, без строки материалов), `deadline_at`, `assignee`, `attachment_ids`, `error`, `completed_at`, таймстемпы;
- `claim_task_access` — при `status: created`: `already` | `granted` | `failed`.

Повтор с тем же `Idempotency-Key`: подзадача не создаётся заново; если доступ ранее не выдан (`failed`), попытка выдачи повторяется.

Ошибки: `404` нет рекламации; `409` `CLAIM_CLOSED`, `CLAIM_TEST_MODE`, `DUPLICATE_SUBTASK` (тот же исполнитель+название, другой ключ); `422` `ASSIGNEE_UNLINKED`, `ATTACHMENT_NOT_FOUND`, `ATTACHMENT_NOT_ON_DISK`; `503` `FEATURE_DISABLED`, `B24_COORDINATOR_MISSING`; `502` при явном отказе Б24 на создание (`failed`).

### `GET /api/ork/v1/claims/{b24_task_id}/subtasks`

`{ "items": [ … ] }` — те же поля элемента, что в POST (без `claim_task_access`).

### `GET /api/ork/v1/assignees`

Список исполнителей для подзадач (агенты ОРК + сотрудники ЛК с Б24); без email и сырого `b24_user_id`. Только координатор.

### `POST /api/ork/v1/claims/{b24_task_id}/messages`

Тот же флаг `ORK_B24_SUBTASKS_ENABLED` и права, что у подзадач. Заголовок `Idempotency-Key` (1–128 символов), обязателен.

| Поле | Тип | Описание |
|------|-----|----------|
| `text` | string | Текст комментария (1–4000) |
| `subtask_b24_task_id` | number, опционально | Номер подзадачи этой рекламации, созданной через кабинет; без поля комментарий в задачу рекламации |

Запись в Битрикс24: `task.commentitem.add`, поля `POST_MESSAGE` и `AUTHOR_ID` координатора (сообщение не от имени сотрудника). Повтор с тем же `Idempotency-Key` — прежний результат; тот же текст в ту же задачу с другим ключом — `409 DUPLICATE_MESSAGE`. При неясном исходе (`unknown`) повторной записи нет.

Ответ (201 при первом `posted`, 200 при повторе или `unknown`/`failed`): `id`, `idempotency_key`, `status` (`pending` | `posted` | `failed` | `unknown`), `b24_comment_id`, `text`, `target_b24_task_id`, `subtask_b24_task_id`, `error`, таймстемпы.

В «Ход работы»: «Сообщение в задачу Битрикс24: …» или «Сообщение в подзадачу Б24 №…: …». Событие `ONTASKCOMMENTADD` по своему комментарию не создаёт `b24_comment` и не шлёт `claim.b24_comment` агенту.

Ошибки: как у подзадач (`CLAIM_CLOSED`, `CLAIM_TEST_MODE`, `claim_archived`, `claim_deleted`, `503 FEATURE_DISABLED`, …); `422 SUBTASK_NOT_FOUND` — чужой или не созданный номер подзадачи; `502` при явном отказе Б24 (`failed`).

Пример события в группе:

```json
{
  "event": "claim.chat_message",
  "agent_code": "coordinator",
  "thread": { "id": 42, "kind": "group", "title": "Координатор, Приём" },
  "message": { "id": 901, "text": "Уточните срок" }
}
```

Пример `claim.chat_joined` (агент добавлен в общую группу):

```json
{
  "event": "claim.chat_joined",
  "claim_b24_task_id": 8800123,
  "claim_no": "0123",
  "claim_id": "550e8400-e29b-41d4-a716-446655440000",
  "lk_url": "https://lk.example.com/ork/claims/550e8400-e29b-41d4-a716-446655440000",
  "test_mode": false,
  "stage": "P1",
  "agent_code": "intake_bot",
  "thread": { "id": 7, "kind": "common" },
  "history": [
    {
      "id": 12,
      "author_kind": "human",
      "author_name": "Иванова",
      "text": "Последнее сообщение",
      "created_at": "2026-03-10T15:04:05+03:00"
    }
  ],
  "intake": {
    "missing": [{ "key": "photo", "label": "Фото", "note": null }]
  }
}
```

Пример `intake_flags`:

```json
{ "photo": { "note": "нужна этикетка" } }
```

Пример `waiting_client`:

```json
{ "since_at": "2026-12-10T12:00:00+03:00", "note": "ждём фото этикетки" }
```

## Тесты

- `test/integration/ork-claims.test.ts` — критерии приёмки (мок MAX и вебхука).
- `test/integration/ork-claim-intake-chat.test.ts` — intake, привязка агентов Б24 (нужен `TEST_DATABASE_URL`).
- `test/integration/ork-agent-questions.test.ts` — вопросы агента (нужен `TEST_DATABASE_URL`).
- `test/browser/ork-agent-questions.browser.test.ts` — UI карточки.
- `test/unit/ork-format-validate.test.ts`.