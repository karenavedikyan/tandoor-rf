export const LK_ANALYST_CHAT_CONNECTION_TYPES = [
  "evo",
  "openai_compatible",
  "anthropic",
  "perplexity",
] as const;

export type LkAnalystChatConnectionType = (typeof LK_ANALYST_CHAT_CONNECTION_TYPES)[number];

export type LkAnalystChatConnectionRow = {
  id: string;
  type: LkAnalystChatConnectionType;
  label: string;
  api_url: string | null;
  model: string | null;
  api_key_encrypted: string;
  key_mask: string;
  is_active: boolean;
  created_by_user_id: string;
  created_at: Date;
  updated_at: Date;
  disabled_at: Date | null;
};

export type LkAnalystChatConnectionPublic = {
  id: string;
  type: LkAnalystChatConnectionType;
  label: string;
  apiUrl: string | null;
  model: string | null;
  keyMask: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
};

export type LkAnalystChatConnectionCredentials = {
  connectionId: string;
  type: LkAnalystChatConnectionType;
  apiUrl: string | null;
  model: string;
  apiKey: string;
};