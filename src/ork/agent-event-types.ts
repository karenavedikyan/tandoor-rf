/** Agent webhook payloads (outbox → AGENT_WEBHOOK_URL). No secrets or signed download URLs in events. */

export type ClaimCreatedB24Event = {
  event: "claim.created";
  claim_b24_task_id: number;
  claim_no: string;
  claim_id: string;
  lk_url: string;
  test_mode: boolean;
  source: "b24" | "lk";
  created_at: string;
  author?: { name: string; user_id: string };
};

export type ClaimB24CommentAttachment = {
  file_id: string;
  name: string;
  size: number;
  mime: string;
  kind: "image" | "document" | "other";
};

export type AgentQuestionAttachment = {
  file_id: string;
  name: string;
  size: number;
  mime: string;
  kind: "image" | "document" | "other";
};

export type AgentQuestionAnsweredEvent = {
  event: "question.answered";
  question_id: string;
  claim_b24_task_id: number;
  claim_no: string;
  kind: "decision" | "client_text";
  option_key: string | null;
  option_label: string | null;
  answer_text: string;
  attachments: AgentQuestionAttachment[];
  answered_by: { name: string; b24_user_id: number | null };
  channel: "lk" | "max" | "telegram";
  remember: boolean;
  test_mode: boolean;
};

export type AgentQuestionReassignedEvent = {
  event: "question.reassigned";
  question_id: string;
  from: { name: string };
  to: { name: string };
};

export type AgentQuestionEscalatedEvent = {
  event: "question.escalated";
  question_id: string;
  claim_b24_task_id: number;
  claim_no: string;
};

export type ClaimB24CommentEvent = {
  event: "claim.b24_comment";
  claim_b24_task_id: number;
  claim_no: string;
  test_mode: boolean;
  comment_id: number;
  author: { b24_user_id: number | null; name: string };
  text: string;
  created_at: string;
  attachments: ClaimB24CommentAttachment[];
  /** Файлы есть в задаче/чате Б24; скачивание через список вложений ЛК не предлагается. */
  files_in_b24_task: boolean;
  subtask?: { b24_task_id: number; title: string; assignee_label: string };
};

export type ClaimB24SubtaskCompletedEvent = {
  event: "claim.b24_subtask_completed";
  claim_b24_task_id: number;
  claim_no: string;
  test_mode: boolean;
  completed_at: string;
  subtask: { b24_task_id: number; title: string; assignee_label: string };
};

export type ClaimB24AttachmentsLoadedEvent = {
  event: "claim.b24_attachments_loaded";
  claim_b24_task_id: number;
  claim_no: string;
  test_mode: boolean;
  comment_id: number;
  file_count: number;
  file_ids: string[];
  subtask?: { b24_task_id: number; title: string; assignee_label: string };
};