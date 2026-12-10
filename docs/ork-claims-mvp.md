# Рекламации ОРК — этап 1 (MVP)

Раздел «Рекламации» в ЛК, бот MAX «ИИ-агент ОРК» и интеграция с ИИ-агентом ОРК. Миграция `088_ork_claims_approvals.sql`.

## Компоненты

| Что | Где |
|---|---|
| API для агента `/api/ork/v1` (Bearer `ORK_AGENT_API_KEY`, `Idempotency-Key`) | `src/ork/agent-api-router.ts` |
| Бизнес-логика: карточки, согласования, второй согласующий, решения | `src/ork/service.ts` |
| Бот MAX: привязка по одноразовому токену, кнопки `ork:<id>:ok\|no\|edit`, комментарии | `src/ork/max-bot.ts`, `src/ork/max-client.ts` |
| Вебхук ЛК → агент (outbox, повторы 1/5/15/60 мин) | `src/ork/agent-webhook.ts` |
| API ЛК `/api/ork/*`, доступ и изоляция клиентов | `src/ork/lk-router.ts`, `src/ork/access.ts` |
| Экраны `/ork` («Мне на согласование», список, привязка MAX) и `/ork/claims/:id` | `public/ork*.{html,js,css}` |

## API агента

- `PUT /api/ork/v1/claims/{b24_task_id}` — создать/обновить карточку → `201|200 {claim_id, lk_url}`.
- `POST /api/ork/v1/approvals` → `201 {approval_id, status: "pending"}`; сообщение в MAX уходит синхронно.
- `GET /api/ork/v1/approvals?status=pending|decided|cancelled&claim_b24_task_id=`.
- `POST /api/ork/v1/approvals/{id}/cancel`, `POST /api/ork/v1/notify`, `POST /api/ork/v1/claims/{b24_task_id}/log`.
- Ошибки: `{error: {code, message}}`; 401 без ключа, 422 валидация, 409 при повторе `Idempotency-Key` с другим телом.

## Правила согласования

- Решение «Нет» или «Правка» любого согласующего — финальное.
- «Ок» финален, когда все согласующие дали «Ок».
- РОП (`sales_head`) добавляется автоматически: сумма > порога (`ork_settings.second_approver_threshold_rub`, 20 000 ₽), ТОП/ключевой клиент, повторная рекламация (`repeat_of`).
- В MAX не уходят телефоны и ИНН (маскируются в любом тексте).

## Вебхук агенту

`POST AGENT_WEBHOOK_URL`, заголовки `X-Pplx-Automation-Webhook-Token: AGENT_WEBHOOK_TOKEN`, `x-pplx-webhook-delivery-id` (стабилен при повторах). События `approval.decided` и `claim.comment`. Повторы через 1, 5, 15, 60 мин, затем статус `failed`, видно в `GET /api/ork/admin/webhooks`, ручной повтор `POST /api/ork/admin/webhooks/{id}/retry`.

## Переменные окружения

| Переменная | Назначение |
|---|---|
| `ORK_ENABLED=true` | включить раздел |
| `ORK_AGENT_API_KEY` | ключ агента (≥ 32 символов) |
| `AGENT_WEBHOOK_URL`, `AGENT_WEBHOOK_TOKEN` | адрес и токен вебхука агента |
| `ORK_MAX_BOT_TOKEN`, `ORK_MAX_BOT_USERNAME` | отдельный бот MAX «ИИ-агент ОРК» |
| `ORK_MAX_WEBHOOK_SECRET` | секрет вебхука бота (≥ 16), заголовок `X-Max-Bot-Api-Secret` |
| `ORK_MAX_LINK_TOKEN_PEPPER` | соль хеша токенов привязки (≥ 16) |
| `ORK_MAX_DELIVERY_ENABLED` | `true` — реально отправлять в MAX (по умолчанию выключено) |
| `ORK_MAX_LINK_TOKEN_TTL_MINUTES` | срок жизни токена привязки (по умолчанию 30) |
| `ORK_PUBLIC_ORIGIN` | origin для ссылок `lk_url` (иначе `APP_ORIGIN`) |
| `ORK_AGENT_WEBHOOK_WORKER_ENABLED` | фоновые повторы вебхука (по умолчанию `true`) |

## Шаги будущего деплоя (только с разрешением владельца)

1. Сверить журнал миграций на проде, применить только `088`.
2. Задать env из таблицы в Timeweb (значения передаёт владелец).
3. Зарегистрировать webhook нового бота MAX на `https://lk.tandoor.ru/api/ork/max/webhook` с секретом.
4. Назначить профили ОРК (`PUT /api/ork/admin/profiles/{userId}`: роль и B24 ID).
5. `ORK_ENABLED=true`, `ORK_MAX_DELIVERY_ENABLED=true`, деплой, `GET /api/ready`; глобальный тестовый режим (`ork_settings.global_test_mode`) остаётся включённым до приёмки.

## Тесты

- `test/integration/ork-claims.test.ts` — 8 критериев приёмки ТЗ п.13 (мок MAX и вебхука).
- `test/unit/ork-format-validate.test.ts`.
