import { Pool, type PoolClient } from "pg";
import { listMessengerAccounts } from "../tanbot/messenger-accounts";
import { enqueueNotificationOutbox } from "../tanbot-telegram/outbox";
import { loadOrkConfig } from "./config";
import { ORK_CATEGORIES, ORK_STAGES, redactPersonalData } from "./format";
import { claimCategoryVisibleToExpert } from "./expert-scope";
import { ORK_EXPERT_INFORM_OUTBOX_EVENT } from "./messenger/outbox-presentation";

type Db = Pool | PoolClient;

function isPgPool(db: Db): db is Pool {
  return db instanceof Pool;
}

type ExpertRow = {
  user_id: string;
  expert_categories: string[];
  factory_coordinator: boolean;
};

export async function listActiveProjectExperts(db: Db): Promise<ExpertRow[]> {
  const r = await db.query<ExpertRow>(
    `SELECT p.user_id::text, p.expert_categories, p.factory_coordinator
       FROM ork_profiles p
       JOIN users u ON u.id = p.user_id
      WHERE p.active AND u.status = 'active' AND p.ork_role = 'project_expert'`,
  );
  return r.rows;
}

function factoryStageClaim(stage: string | null, agentBlocks: unknown): boolean {
  if (stage && stage.startsWith("F")) return true;
  if (Array.isArray(agentBlocks)) {
    return agentBlocks.some((b) => b && typeof b === "object" && (b as { agent?: string }).agent === "factory");
  }
  return false;
}

export function expertWantsClaim(
  expert: ExpertRow,
  claim: { category: string | null; stage: string | null; agent_blocks?: unknown },
): boolean {
  if (claimCategoryVisibleToExpert(claim.category, expert.expert_categories)) return true;
  if (!expert.factory_coordinator) return false;
  return factoryStageClaim(claim.stage, claim.agent_blocks);
}

export async function maybeNotifyProjectExperts(
  db: Db,
  input: {
    claimId: string;
    claimNo: string;
    category: string | null;
    stage: string | null;
    agentBlocks?: unknown;
    clientName: string;
    testMode: boolean;
    eventKey: string;
    summary: string;
    excludeUserId?: string | null;
  },
): Promise<void> {
  const experts = (await listActiveProjectExperts(db)).filter((e) => e.user_id !== input.excludeUserId);
  const claim = {
    category: input.category,
    stage: input.stage,
    agent_blocks: input.agentBlocks,
  };
  const recipients = experts.filter((e) => expertWantsClaim(e, claim));
  if (!recipients.length) return;

  const catLabel = input.category ? ORK_CATEGORIES[input.category] ?? input.category : "";
  const stageLabel = input.stage ? ORK_STAGES[input.stage] ?? input.stage : "";
  const prefix = input.testMode ? "[ТЕСТ] " : "";
  const url = `${loadOrkConfig().publicOrigin}/ork/claims/${input.claimId}`;
  const body = redactPersonalData(
    `${prefix}№${input.claimNo}${catLabel ? ` · ${catLabel}` : ""}${stageLabel ? ` · ${stageLabel}` : ""}\n` +
      `${input.clientName}\n${input.summary}\n${url}\n(копия для сведения)`,
  );

  const config = loadOrkConfig();
  const deliver = async (runner: PoolClient): Promise<void> => {
    for (const expert of recipients) {
      if (!config.messengerDeliveryEnabled) continue;
      for (const channel of ["max", "telegram"] as const) {
        const accounts = (await listMessengerAccounts(runner, channel, expert.user_id)).filter(
          (a) => !a.stopped_at && a.notifications_enabled,
        );
        for (const account of accounts) {
          const key = `ork:expert:${input.eventKey}:${expert.user_id}:${channel}:${account.messenger_user_id}`;
          await enqueueNotificationOutbox(runner, {
            idempotencyKey: key,
            userId: expert.user_id,
            channel,
            eventType: ORK_EXPERT_INFORM_OUTBOX_EVENT,
            payload: { text: body },
          });
        }
      }
    }
  };
  if (isPgPool(db)) {
    const client = await db.connect();
    try {
      await deliver(client);
    } finally {
      client.release();
    }
  } else {
    await deliver(db);
  }
}