# Рекламации ОРК: блок 1 «Основа» — автоподхват, данные рекламации, вложения, чат (21.12.2026)

## Что изменилось

- **Подключение → Агенты в Битрикс24**: привязка `ork_agents.b24_user_id` у агента `coordinator`; входящие задачи Б24 становятся рекламациями только если ответственный по задаче — этот сотрудник.
- **Автоподхват**: рекламация из Битрикс24 создаётся если сотрудник агента `coordinator` в задаче ответственный, соисполнитель или наблюдатель (постановщик не считается) — при `ONTASKADD` и при изменении задачи `ONTASKUPDATE`. Задачи 25 рекламаций, удалённых навсегда 24.12.2026, повторно не заводятся.
- **Данные рекламации**: 10 обязательных полей, intake на сервере, PATCH человека, флаги и `waiting_client` от агента, запрет закрыть P1 при «Не хватает».
- **Вложения**: `ork_claim_attachments` (задача/комментарий/чат Б24, ЛК), догон файлов задачи, раздел «Вложения».
- **Чат с агентом**: `ork_claim_chat_messages`, опрос 12 с, событие `claim.chat_message`, ответ агента по API, колокольчик ЛК.

## Файлы

- `ork-claim-intake-chat.FLOWS.md` (этот файл)
- `server/migrations/116_ork_claim_intake_chat.sql`, `116_ork_claim_intake_chat.down.sql`
- `src/ork/claim-intake.ts`, `claim-intake-load.ts`, `claim-intake-access.ts`, `claim-intake-human.ts`, `claim-intake-guard.ts`, `claim-upsert-intake.ts`, `claim-agent-intake-api.ts`
- `src/ork/claim-attachments.ts`, `claim-chat.ts`, `claim-lk-notify.ts`, `claim-lk-event-types.ts`, `agents-b24-admin.ts`, `agents-b24-catalog.ts`
- `src/ork/b24-events/process.ts`, `task-fetch.ts`, `task-attachments.ts`, `files.ts`
- `src/ork/lk-router.ts`, `service.ts`, `validate.ts`, `claim-human-actions.ts`, `claims-list.ts`
- `src/server.ts`, `src/notifications/sources/stored.ts`, `src/admin-tasks/context.ts`
- `src/ork/agent-api-router.ts`
- `public/ork.js`, `public/ork.css`, `public/ork-claim.html`, `public/ork-claims-list.js`, `public/ork-claim-now-ui.js`, `public/ork-claim-sections-ui.js`, `public/ork-claim-intake-ui.js`, `public/ork-claim-chat-ui.js`
- `docs/ork-claims-mvp.md`
- `test/unit/ork-claim-intake*.test.ts`, `test/integration/ork-claim-intake-chat.test.ts`, `test/browser/ork-claim-intake-chat.browser.test.ts`

## Сценарии (часть А — агенты и автоподхват)

1. Администратор: «Подключение» → «Агенты в Битрикс24» — привязать номер сотрудника координатора; журнал `b24.agent_linked`. Без привязки входящие задачи Б24 не создают рекламацию (без ошибки приёмника).
2. `ONTASKADD`: координатор — ответственный, соисполнитель или наблюдатель → рекламация, `stage=P1`, `current_agent_code=coordinator`, ответственный-человек пустой, событие `claim.created` агенту; иначе — ничего.
3. `ONTASKUPDATE`: если по задаче уже есть рекламация (включая архив/удаление) — без чтения Б24; иначе одно чтение задачи — если координатор — ответственный, соисполнитель или наблюдатель, создаётся рекламация тем же путём, что при `ONTASKADD`; повтор события не дублирует карточку.
4. Задача с «претенз» в названии и ответственным сотрудником ОРК, но не координатором — не рекламация, без дела администратору.
5. Комментарии от номеров любых агентов из `ork_agents` не уходят агенту.
6. `claim.created`: title, description, created_by, crm, attachments, intake.

## Сценарии (часть Б — данные рекламации)

1. Карточка P1: раздел «Данные рекламации» первый, свёрнут; подпись «заполнено N из 10 · не хватает M».
2. «Заполнить» / «Данных нет» / «Приложить файл» (photo) при праве действовать.
3. Смена этапа с P1 при missing → 409 INTAKE_INCOMPLETE (человек, ручной режим, PUT агента).
4. Агент: `intake_flags`, `waiting_client`; пустой PUT не стирает клиента/менеджера/направление.
5. «Сейчас»: «Ждём: клиент»; на P1 строка «Не хватает: …».
6. Список: «не хватает N полей»; статус «Ждём: клиент» без вопросов/согласований.

## Сценарии (часть В — вложения)

1. Создание рекламации: файлы задачи в БД; комментарий — в БД + событие.
2. Догон: первое событие Б24 без строк `b24_task` → однократно файлы задачи.
3. Открытие: ЛК из БД; Б24 через прокси; видео Б24 — подпись «смотреть в Битрикс24».
4. POST вложения из ЛК до 50 файлов, 20 МБ, те же типы, что у ответа на вопрос агента.

## Сценарии (часть Г — чат)

1. Раздел второй; `?pane=chat`; опрос 12 с при открытом разделе.
2. Отправка человека → `claim.chat_message` агенту (`thread.kind` = `common` или `dm`); ответ агента → колокольчик автору (личная: ссылка `/ork/chats?claim=<uuid>&agent=<код>`).
3. Агент: `thread_id` и `agent_code` в `GET|POST .../chat`; без `thread_id` ответ с `reply_to` на личное сообщение остаётся в той же переписке.
4. Без права / ручной режим / закрытая — только чтение по ТЗ.
5. «Ход работы» → подпись «Добавить заметку» и подсказка про чат.

## Проверки (для PR)

1. 375×812 и 1366×768, светлая и тёмная темы: карточка (intake, чат), настройки агентов Б24, список; без горизонтальной прокрутки.
2. Права: действовать — admin, ork_head, ork_executor, ответственный рекламации; остальные ОРК — чтение в intake/чат.
3. Живые Б24, вебхуки, MAX/Telegram не использовать.

## Автотесты

- `npm run typecheck`
- `npm test`
- `npm run build`
- `npm run test:integration` — `ork-claim-intake-chat.test.ts` (нужен `TEST_DATABASE_URL`)