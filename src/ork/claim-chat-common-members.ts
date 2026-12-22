export type CommonGroupAgentSource = { agent_code: string; leads_stage?: boolean; chatted?: boolean; from_block?: boolean; manual?: boolean };

export type CommonGroupHumanSource = {
  user_id: string;
  full_name: string;
  role_hint: string;
  manual?: boolean;
};

export function mergeCommonAgents(input: {
  current_agent_code: string | null;
  block_agents: string[];
  chat_agents: string[];
  manual_agents: string[];
}): CommonGroupAgentSource[] {
  const map = new Map<string, CommonGroupAgentSource>();
  const add = (code: string, patch: Partial<CommonGroupAgentSource>) => {
    const key = code.trim();
    if (!key) return;
    const prev = map.get(key) ?? { agent_code: key };
    map.set(key, { ...prev, ...patch, agent_code: key });
  };
  if (input.current_agent_code) add(input.current_agent_code, { leads_stage: true });
  for (const c of input.block_agents) add(c, { from_block: true });
  for (const c of input.chat_agents) add(c, { chatted: true });
  for (const c of input.manual_agents) add(c, { manual: true });
  return [...map.values()].sort((a, b) => a.agent_code.localeCompare(b.agent_code, "ru"));
}

export function mergeCommonHumans(rows: CommonGroupHumanSource[]): CommonGroupHumanSource[] {
  const map = new Map<string, CommonGroupHumanSource>();
  for (const r of rows) {
    if (!r.user_id) continue;
    const prev = map.get(r.user_id);
    if (!prev) {
      map.set(r.user_id, { ...r });
      continue;
    }
    if (r.manual) prev.manual = true;
    if (r.role_hint && !prev.role_hint.includes(r.role_hint)) {
      prev.role_hint = prev.role_hint ? `${prev.role_hint}, ${r.role_hint}` : r.role_hint;
    }
  }
  return [...map.values()].sort((a, b) => a.full_name.localeCompare(b.full_name, "ru"));
}

export function manualCommonMemberRemovable(member: { manual?: boolean }): boolean {
  return Boolean(member.manual);
}