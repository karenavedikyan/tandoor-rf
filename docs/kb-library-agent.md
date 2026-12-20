# База знаний и API Библиотекаря

Раздел ЛК «База знаний», «Мои знания», «На согласование» и REST API внешнего агента-Библиотекаря. Миграция `102_kb.sql`.

## Компоненты

| Что | Где |
|---|---|
| API Библиотекаря `/api/kb/agent/*` (Bearer `KB_AGENT_API_KEY`) | `src/kb/agent-api-router.ts` |
| Чтение базы агентами ОРК (только GET, Bearer `ORK_AGENT_API_KEY`) | тот же роутер |
| API ЛК `/api/kb/*` | `src/kb/lk-router.ts` |
| Данные и правила | `src/kb/service.ts` |
| Опциональный вебхук `KB_AGENT_WEBHOOK_URL` + `KB_AGENT_WEBHOOK_TOKEN` | `src/kb/webhook.ts` |
| Экраны `/kb`, `/kb/mine`, `/kb/review`, `/kb/:id` | `public/kb*.{html,js,css}` |

Без переменных агента раздел работает: загрузки остаются в очереди `queue`.

## API Библиотекаря

Базовый путь: `/api/kb/agent`. Заголовок `Authorization: Bearer <KB_AGENT_API_KEY>`.

- `GET /uploads?state=queue` — очередь; для файлов поле `download_url`.
- `GET /uploads/:id/file` — скачивание файла (тот же Bearer).
- `POST /uploads/:id/result` — тело `{ "state": "done"|"ask"|"conf"|"queue", "result": "..." }`.
- `GET /entries` — поиск и фильтры (`q`, `type`, `tag`, `status`, `department`); `draft`/`review` → `unconfirmed: true`.
- `GET /entries/:id`
- `POST /entries` — только `draft`; поля `title`, `text`, `type`, `departments[]`, `tags[]`, `upload_id`, опционально `web_source`.
- `PATCH /entries/:id` — новая версия; нельзя `status: approved|archive`.
- `POST /entries/:id/merge` — `{ "from_upload" }` или `{ "from_entry" }`.
- `POST /questions` — `kind`: `conflict|dup|private|web`, `variant_a`, опционально `variant_b`.
- `GET /questions?state=decided` — решения с `comment`.

### Вебхук Библиотекаря

Если заданы `KB_AGENT_WEBHOOK_URL` и `KB_AGENT_WEBHOOK_TOKEN`, ЛК шлёт `POST` на URL (таймаут 10 с, ошибки не пробрасываются в API).

| Заголовок | Значение |
|---|---|
| `Content-Type` | `application/json` |
| `X-Pplx-Automation-Webhook-Token` | значение `KB_AGENT_WEBHOOK_TOKEN` (без префикса Bearer) |
| `x-pplx-webhook-delivery-id` | UUID события (`crypto.randomUUID()`); при повторной отправке того же события id не меняется (`upload_created` — тот же `upload_id`; `question_decided` — те же `question_id`, `state`, `decided_at`) |

Заголовок `Authorization` не используется.

События в теле JSON (поле `event`):

| `event` | Когда | Обязательные поля | Дополнительно |
|---|---|---|---|
| `upload_created` | новая загрузка в очередь (ссылка, заметка, файл) | `upload_id` (строка) | — |
| `question_decided` | админ принял решение по вопросу | `question_id` (строка) | `state`, `result`, `comment`, `decided_at` и др. при наличии |

Размер тела — не больше 256 КБ. Без URL или токена запросы не отправляются.

## API ЛК (сессия)

- `GET /api/kb/me` — статистика «Мои знания», счётчик вопросов для админа.
- `GET /api/kb/departments`, `GET /api/kb/entries`, `GET /api/kb/entries/:id`
- `PATCH /api/kb/entries/:id` — админ
- `POST .../submit-review`, `.../approve`, `.../archive`
- `GET /api/kb/mine/uploads`, `POST .../link`, `POST .../note`, `POST .../file` (raw body, заголовок `X-Filename`)
- `GET /api/kb/review/questions`, `POST .../questions/:id/decide`

## Права

- Читать базу — все сотрудники.
- Загрузки — автор и админ.
- Подтверждение, архив, правка, решение вопросов — `admin`.
- Конфиденциальная загрузка (`questions.kind=private`) не попадает в записи, пока админ не примет вопрос.

## Переменные окружения

| Переменная | Назначение |
|---|---|
| `KB_AGENT_API_KEY` | Bearer для Библиотекаря (запись) |
| `KB_AGENT_WEBHOOK_URL` | HTTPS вебхук (опционально) |
| `KB_AGENT_WEBHOOK_TOKEN` | токен вебхука (`X-Pplx-Automation-Webhook-Token`) |

## API агента (Bearer `KB_AGENT_API_KEY` / read-only ORK)

Дополнительно для ответов сотрудников из канала вопросов агента ОРК:

- `POST /api/kb/agent/uploads/:id/result` — `state`: `done` | `ask` | `conf` | `skipped` (для `upload_origin=agent_question` при `done` создаётся запись `origin=staff_answer`, статус `approved`).
- `POST /api/kb/agent/entries/:id/confirm` — дубликат уже существующей записи (`upload_id` в теле); версия с пометкой «повтор не создан».
- `POST /api/kb/agent/entries/:id/used` — учёт использования (`used_count`, `last_used_at`).
- `POST /api/kb/agent/entries` / `PATCH` — поле `valid_until` (дата `YYYY-MM-DD`); просроченные записи архивируются планировщиком ОРК.
- Вопросы Библиотекаря: `kind=stale` через `POST /api/kb/agent/questions`.

## Тесты

`test/integration/kb-library.test.ts`, `test/integration/ork-agent-questions.test.ts`, `test/browser/ork-agent-questions.browser.test.ts`