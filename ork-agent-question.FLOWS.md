# Вопросы агента ОРК к сотруднику (20.12.2026)

## Сценарий

1. Агент ОРК вызывает `POST /api/ork/v1/questions` с вариантами (`decision` 2–4 или `client_text` 2–3).
2. ЛК определяет адресата (роль этапа, сумма → согласующий, эксперт, фабрика, ответственный; заместитель при отсутствии).
3. Адресат (или заместитель) видит блок «Сейчас» в карточке рекламации и получает сообщение в MAX/Telegram.
4. Ответ: выбор варианта или свой текст (для `decision` — вложения до 5×20 МБ); первый ответ закрывает вопрос.
5. Агенту уходит событие `question.answered` через outbox; при `remember` (по умолчанию выключено, в мессенджерах ответ не запоминается) — загрузка в очередь Библиотекаря → запись `staff_answer`.
6. Напоминание адресату через 30 мин рабочего времени; эскалация владельцу (дело `ork_question`) через 2 часа без ответа.

## Файлы (основные)

- `server/migrations/112_ork_agent_questions.sql` — таблицы вопросов, файлы, pending replies, messenger deliveries; поля KB.
- `src/ork/agent-questions*.ts`, `src/ork/validate.ts` — валидация и сервис.
- `src/ork/agent-api-router.ts`, `src/ork/lk-router.ts` — API агента и ЛК.
- `src/ork/messenger/*` — `ork.agent_question.request` / `reminder`.
- `src/ork/reminder-scheduler.ts` — таймеры 30/120 мин.
- `src/kb/service.ts`, `src/kb/agent-api-router.ts` — confirm, used, stale, skipped.
- `public/ork-claim-now-ui.js`, `public/ork.js`, `public/ork.css`, `public/ork-claims-list.js`, `public/kb*.js`.

## Проверки (для PR)

1. Агент: создание вопроса, 409 при втором открытом, cancel, GET list/detail, события answered/reassigned/escalated.
2. ЛК: ответ адресатом и заместителем, гонка 409, reassign, remind (cooldown 10 мин), ограниченная карточка у не-ОРК адресата.
3. Бот: кнопки `orkq:`, свой ответ с файлом, устаревшие кнопки.
4. Напоминание/эскалация с учётом рабочих часов; снятие при закрытии/архиве рекламации.
5. KB: upload `agent_question` → approved `staff_answer`; confirm; used; `skipped`; истечение `valid_until`.
6. UI 375/1366, светлая/тёмная: адресат, client_text, свой ответ, после ответа, список, запись KB.
7. `npm run typecheck`, `npm test`; не ломаются согласования, эксперт, черновики, #орк.

## Автотесты

- `test/unit/ork-agent-questions*.test.ts`
- `test/unit/ork-claim-now-ui.test.ts` (новые состояния)
- `test/integration/ork-agent-questions.test.ts`
- `test/browser/ork-agent-questions.browser.test.ts`