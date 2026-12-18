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
};