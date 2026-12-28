export type AgentConnectProfile = {
  id: string;
  code: string;
  name: string;
  role_note: string;
  when_to_call: string;
  builtin: boolean;
  ork_linked: boolean;
  ork_team: boolean;
  perm_read_claims: boolean;
  perm_write_stage_chat: boolean;
  perm_give_conclusion: boolean;
  signal_configured: boolean;
};

export type AgentConnectInput = {
  name: string;
  role_note: string;
  when_to_call: string;
  ork_team: boolean;
  perm_read_claims: boolean;
  perm_write_stage_chat: boolean;
  perm_give_conclusion: boolean;
  signal_url?: string | null;
  signal_token?: string | null;
};

export const RESERVED_AGENT_CODES = new Set([
  "ork",
  "kb",
  "coordinator",
  "expert_vh",
  "expert_mk",
  "expert_hw",
  "expert_floor",
  "intake_bot",
  "factory",
  "client_analyst",
]);