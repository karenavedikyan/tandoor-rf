-- Сохраняем код агента на согласовании (необязательное поле API).
ALTER TABLE ork_approvals
  ADD COLUMN IF NOT EXISTS agent_code TEXT;
