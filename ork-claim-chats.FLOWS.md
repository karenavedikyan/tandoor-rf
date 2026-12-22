# Рекламации ОРК: блок «Чаты рекламаций» (22.12.2026)

Экран переписки по рекламации в стиле «Чата агентов»: общая группа, личные переписки с агентами, свои группы, статус доставки/прочтения, копирование текста.

## База

- Ветка: `cursor/ork-claim-chats` → PR в `cursor/upload-invite-flow-problems-e22b`.
- Блок 1 (миграция 116, `ork_claim_chat_messages`) сохранён; сообщения блока 1 переносятся в общую группу (миграция 117).
- Экран администратора `/admin/agent-chat` не меняется.

## Файлы (план)

- `ork-claim-chats.FLOWS.md` (этот файл)
- `server/migrations/117_ork_claim_chat_threads.sql`, `117_ork_claim_chat_threads.down.sql`
- `src/ork/claim-chat-threads.ts`, `claim-chat-common-feed.ts`, `claim-chat-thread-access.ts`
- `src/ork/claim-chat.ts` (общая группа, совместимость `/claims/:id/chat`)
- `src/ork/lk-router.ts`, `agent-api-router.ts`
- `src/ork/claim-lk-notify.ts`, `claim-lk-event-types.ts`
- `src/notifications/sources/stored.ts`
- `public/ork-chats.html`, `ork-chats.js`, `ork-chats-logic.js`, `ork-chats.css`
- `public/ork.js`, `ork-claim-sections-ui.js`, `ork-claim.html`, `clients-shell.js`
- `src/server.ts`
- `docs/ork-claims-mvp.md`
- `test/unit/ork-claim-chat-threads*.test.ts`, `test/integration/ork-claim-chats.test.ts`, `test/browser/ork-claim-chats.browser.test.ts`

## Часть А — данные и права

### Переписки

- `ork_claim_chat_threads`: рекламация, вид (`common` | `dm` | `group`), для `dm` — пара сотрудник+агент, для `group` — название (≤40) и создатель, мягкое удаление.
- Общая группа одна на рекламацию (ленивое создание + миграция для существующих сообщений).
- `ork_claim_chat_thread_members`: участники своих групп и вручную добавленные в общую; вычисляемые участники общей группы только на сервере.
- Сообщения: `thread_id`, `message_kind` (`user` | `system`), `b24_link`.
- `ork_claim_chat_message_receipts`: доставлено/прочитано по получателю.
- `ork_claim_chat_thread_reads`: отметка «прочитано до id» для счётчика непрочитанных сотрудника.

### Права

- Экран: `canListOrkClaims`; общая группа: `canViewClaim`; писать/группы: `canActOnClaimIntake`.
- Личная: автор + admin (только чтение чужих).
- Своя группа: участники + admin.
- Закрытая/архив/удалённая/ручной режим: чтение без ввода; чужая переписка → 404.

### Проверки (автотесты)

1. Миграция 117: сообщения блока 1 получают `thread_id` общей группы; down без потери строк.
2. Участники общей группы: этап, блоки агентов, авторы чата, ручные добавления.
3. Личная: 404 для постороннего; admin read-only POST.

## Часть Б — API ЛК (`/api/ork/claim-chats/*`, CSRF)

1. `GET /claim-chats/claims` — выбор рекламации (ждут вас сверху, поиск, без архива/удалённых).
2. `GET /claim-chats/claims/:id` — агенты, группы, права, личные для admin.
3. `GET/POST …/threads/:threadId/messages` — лента (50), прочитано при открытии, идемпотентность POST.
4. CRUD своих групп, состав общей, «добавить в переписку» (dm→group).
5. `GET/POST /claims/:id/chat` — по-прежнему общая группа.

### Лента общей группы

- Сообщения + синтетика из `ork_claim_events` (этап, блоки агентов, согласования, вопросы) без копирования в таблицу.
- Фильтр «Всё» / «Важное»; открытый вопрос агента — карточка в ленте.
- Сворачивание подряд идущих разделителей этапов.

### Проверки

1. Интеграция: dm, group, dm→group, legacy chat, 403/404, идемпотентность.
2. Юнит: сборка ленты, important, статус сообщения.

## Часть В — договор агента (`/api/ork/v1`)

1. `claim.chat_message`: поля `thread`, `members`; аудитория по виду переписки.
2. `GET/POST …/chat?thread_id=`; `POST …/chat/read`.
3. `claim.chat_joined` при добавлении агента.
4. `b24_link` — только портал задачи рекламации.
5. Документация в `docs/ork-claims-mvp.md`.

## Часть Г — экран «Чаты»

1. Меню «Чаты» под «Рекламации», счётчик `waiting_me` списка.
2. URL: `/ork/chats?claim=&thread=`; карточка — ссылка «Чат рекламации»; раздел «Работа агентов» убран (кроме approver card).
3. Две колонки как `agent-chat`; опрос 12 с; скрыть кнопку «Тан».
4. Браузерные тесты: вход, личная/группа/общая, 375/1366, темы.

## Часть Д — ждут вас и уведомления

- Один источник `waiting_me` списка рекламаций для меню и экрана.
- Уведомления о сообщениях в переписке: колокольчик/бот, не чаще одного до прочтения; не уведомлять при открытой переписке.
- Ссылка: `/ork/chats?claim=&thread=`.

## Часть Е — сдача

- `npm run typecheck`, `build`, `test`, `test:integration`, `test:browser`.
- Снимки UI (список, выбор, dm, group, общая с вопросом) 375/1366, светлая/тёмная.

## Запреты (прогон)

- Живые Б24, вебхуки агента вне заглушек, прод-миграции, деплой, изменения `agent_chat_*` и `/admin/agent-chat`.