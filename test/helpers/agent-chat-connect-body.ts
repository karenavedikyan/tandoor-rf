/** Тело POST/PATCH подключения агента (обязательные поля формы). */
export function connectAgentBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: `Агент ${Math.random().toString(36).slice(2, 8)}`,
    role_note: "Тестовая роль агента",
    when_to_call: "Когда просят в тесте",
    ork_team: true,
    perm_read_claims: true,
    perm_write_stage_chat: false,
    perm_give_conclusion: true,
    ...overrides,
  };
}