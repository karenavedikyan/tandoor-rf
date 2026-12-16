-- Справочник этапов ОРК (редактируемый администратором раздела).
CREATE TABLE IF NOT EXISTS ork_stages (
  code TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  scale_short TEXT NOT NULL DEFAULT '',
  stage_group TEXT NOT NULL CHECK (stage_group IN ('P', 'M', 'F', 'action')),
  after_code TEXT REFERENCES ork_stages (code) ON DELETE RESTRICT,
  default_agent TEXT NOT NULL,
  hidden BOOLEAN NOT NULL DEFAULT FALSE,
  is_base BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID REFERENCES users (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS ork_stages_group_idx ON ork_stages (stage_group);

INSERT INTO ork_stages (code, title, scale_short, stage_group, after_code, default_agent, hidden, is_base) VALUES
  ('P1', '① Приём претензии', 'Приём', 'P', NULL, 'coordinator', FALSE, TRUE),
  ('P2', '② Классификация', 'Классификация', 'P', 'P1', 'coordinator', FALSE, TRUE),
  ('P3', '③ Проверка: аналоги, склад', 'Проверка', 'P', 'P2', 'category_expert', FALSE, TRUE),
  ('P4', '④ Решение по претензии', 'Решение', 'P', 'P3', 'coordinator', FALSE, TRUE),
  ('P5', '⑤ Исполнение: ответ клиенту, задача менеджеру', 'Исполнение', 'P', 'P4', 'coordinator', FALSE, TRUE),
  ('P6', '⑥ Контроль сроков и исполнения', 'Контроль сроков', 'P', 'P5', 'deadline_control', FALSE, TRUE),
  ('P7', '⑦ Закрытие претензии', 'Закрытие', 'P', 'P6', 'coordinator', FALSE, TRUE),
  ('M1', 'М1 · Где повредили', 'Где повредили', 'M', NULL, 'mechanics', FALSE, TRUE),
  ('M2', 'М2 · Запрос складу / логистике / ОТК', 'Склад / логистика', 'M', 'M1', 'mechanics', FALSE, TRUE),
  ('M3', 'М3 · Чья вина', 'Чья вина', 'M', 'M2', 'mechanics', FALSE, TRUE),
  ('M4', 'М4 · Списание (вина компании)', 'Списание', 'M', 'M3', 'mechanics', FALSE, TRUE),
  ('M5', 'М5 · Решение при вине клиента (лояльность / отказ)', 'Оценка клиента', 'M', 'M4', 'mechanics', FALSE, TRUE),
  ('F1', 'Ф1 · Запрос на фабрику', 'Запрос на фабрику', 'F', NULL, 'category_expert', FALSE, TRUE),
  ('F2', 'Ф2 · Ответ фабрики', 'Ответ фабрики', 'F', 'F1', 'category_expert', FALSE, TRUE),
  ('F3', 'Ф3 · Поставка от фабрики', 'Поставка', 'F', 'F2', 'category_expert', FALSE, TRUE),
  ('F4', 'Ф4 · Рекламация фабрике на возмещение', 'Рекламация фабрике', 'F', 'F3', 'category_expert', FALSE, TRUE),
  ('F5', 'Ф5 · Возмещение от фабрики', 'Возмещение получено', 'F', 'F4', 'category_expert', FALSE, TRUE),
  ('DECISION', 'Решение (общее)', '', 'action', NULL, 'coordinator', FALSE, TRUE),
  ('M5_KEY', 'М5 · Лояльное решение (ключевой клиент)', '', 'action', 'DECISION', 'mechanics', FALSE, TRUE),
  ('M5_REGULAR', 'М5 · Аргументированный отказ (обычный клиент)', '', 'action', 'M5_KEY', 'mechanics', FALSE, TRUE)
ON CONFLICT (code) DO NOTHING;