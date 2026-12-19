import type { PoolClient } from "pg";
import { normalizeRuPhoneE164 } from "../tan-tracker/phone-normalize";
import { findProfilesByPhone } from "../tan-tracker/profile-phone";
import { accountTables, type MessengerChannel } from "./messenger-accounts";
import {
  lockTanbotMaxLkUser,
  lockTanbotMaxMessenger,
  lockTanbotTelegramLkUser,
  lockTanbotTelegramMessenger,
} from "./link-advisory-locks";
import {
  decodeMessengerLinkReleaseKey,
  encodeMessengerLinkReleaseKey,
  messengerLinksReleaseKeysAvailable,
} from "./messenger-links-release-key";
import { insertLinkAudit as insertMaxLinkAudit } from "../tanbot-max/link-repository";
import { insertLinkAudit as insertTelegramLinkAudit } from "../tanbot-telegram/link-repository";

const LK_ROLE_LABELS: Record<string, string> = {
  admin: "Администратор",
  director: "Директор",
  rop: "РОП",
  regional_manager: "Региональный менеджер",
  manager: "Менеджер",
  marketer: "Маркетолог",
  analyst: "Аналитик",
  category_manager: "Категорийный менеджер",
  assistant: "Ассистент",
  coordinator: "РОА (руководитель отдела ассистентов)",
};

export type MessengerLinkSearchType = "none" | "empty" | "phone" | "username" | "account_id";

export type MessengerLinkPersonDto = {
  id: string;
  fullName: string;
  position: string;
};

export type MessengerLinkRowDto = {
  channel: MessengerChannel;
  releaseKey: string;
  username: string | null;
  idLast4: string;
  linkedAt: string;
  phoneLast4: string | null;
  phoneKind: "work" | "personal" | null;
  notificationsEnabled: boolean;
  stopped: boolean;
  holder: MessengerLinkPersonDto | null;
  mismatch: boolean;
};

export type MessengerLinkSearchResult = {
  searchType: MessengerLinkSearchType;
  profilePeople: MessengerLinkPersonDto[];
  links: MessengerLinkRowDto[];
};

export function lkUserRoleLabel(role: string): string {
  return LK_ROLE_LABELS[role] ?? role;
}

function parseSearchQuery(raw: string): {
  searchType: MessengerLinkSearchType;
  phoneE164: string | null;
  username: string | null;
  accountId: string | null;
} {
  const q = raw.trim();
  if (!q) return { searchType: "empty", phoneE164: null, username: null, accountId: null };
  const digits = q.replace(/\D/g, "");
  const phoneE164 = digits.length === 10 || (digits.length === 11 && /^[78]/.test(digits))
    ? normalizeRuPhoneE164(digits)
    : null;
  if (phoneE164) {
    return { searchType: "phone", phoneE164, username: null, accountId: null };
  }
  if (/^\d+$/.test(q)) {
    if (q.length <= 3) return { searchType: "none", phoneE164: null, username: null, accountId: null };
    return { searchType: "account_id", phoneE164: null, username: null, accountId: q };
  }
  const username = q.replace(/^@+/, "").trim().toLowerCase();
  if (!username) return { searchType: "none", phoneE164: null, username: null, accountId: null };
  return { searchType: "username", phoneE164: null, username, accountId: null };
}

function idLast4(messengerUserId: string): string {
  const d = messengerUserId.replace(/\D/g, "");
  return d.slice(-4).padStart(4, "0").slice(-4);
}

function phoneLast4(phone: string | null): string | null {
  if (!phone) return null;
  const d = phone.replace(/\D/g, "");
  if (d.length < 2) return null;
  const tail = d.slice(-4);
  return `${tail.slice(0, 2)}-${tail.slice(2)}`;
}

function phoneKindForHolder(
  phone: string | null,
  holder: { phone: string | null; additional_phone: string | null } | undefined,
): "work" | "personal" | null {
  if (!phone || !holder) return null;
  const norm = normalizeRuPhoneE164(phone);
  if (!norm) return null;
  if (holder.phone && normalizeRuPhoneE164(holder.phone) === norm) return "work";
  if (holder.additional_phone && normalizeRuPhoneE164(holder.additional_phone) === norm) return "personal";
  return null;
}

type AccountRow = {
  channel: MessengerChannel;
  messenger_user_id: string;
  username: string | null;
  phone_e164: string | null;
  linked_at: Date;
  notifications_enabled: boolean;
  stopped_at: Date | null;
  is_primary: boolean;
  user_id: string;
  full_name: string;
  role: string;
  phone: string | null;
  additional_phone: string | null;
};

async function fetchAccountsForChannel(
  client: PoolClient,
  channel: MessengerChannel,
  filter: { phoneE164?: string; username?: string; accountId?: string; userIds?: string[] },
): Promise<AccountRow[]> {
  const { all, prefix } = accountTables(channel);
  const clauses: string[] = [];
  const params: unknown[] = [];
  let n = 1;
  if (filter.phoneE164) {
    clauses.push(`(a.phone_e164 = $${n} OR a.user_id = ANY($${n + 1}::uuid[]))`);
    params.push(filter.phoneE164, filter.userIds ?? []);
    n += 2;
  } else if (filter.username) {
    clauses.push(`LOWER(COALESCE(a.${prefix}_username, '')) = $${n}`);
    params.push(filter.username);
    n += 1;
  } else if (filter.accountId) {
    clauses.push(`a.${prefix}_user_id::text = $${n}`);
    params.push(filter.accountId);
    n += 1;
  } else {
    return [];
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return (await client.query<AccountRow>(
    `SELECT '${channel}'::text AS channel, a.${prefix}_user_id::text AS messenger_user_id,
       a.${prefix}_username AS username, a.phone_e164, a.linked_at,
       a.notifications_enabled, a.stopped_at, a.is_primary,
       u.id::text AS user_id, u.full_name, u.role, u.phone, u.additional_phone
     FROM ${all} a
     JOIN users u ON u.id = a.user_id
     ${where}
     ORDER BY a.linked_at DESC, a.${prefix}_user_id`,
    params,
  )).rows;
}

function toDto(row: AccountRow, profileIds: Set<string>, phoneSearch: boolean): MessengerLinkRowDto {
  return {
    channel: row.channel,
    releaseKey: encodeMessengerLinkReleaseKey({
      channel: row.channel,
      messengerUserId: row.messenger_user_id,
    }),
    username: row.username,
    idLast4: idLast4(row.messenger_user_id),
    linkedAt: row.linked_at.toISOString(),
    phoneLast4: phoneLast4(row.phone_e164),
    phoneKind: phoneKindForHolder(row.phone_e164, row),
    notificationsEnabled: row.notifications_enabled,
    stopped: row.stopped_at != null,
    holder: {
      id: row.user_id,
      fullName: row.full_name,
      position: lkUserRoleLabel(row.role),
    },
    mismatch: phoneSearch && !profileIds.has(row.user_id),
  };
}

export async function searchMessengerLinks(client: PoolClient, rawQuery: string): Promise<MessengerLinkSearchResult> {
  if (!messengerLinksReleaseKeysAvailable()) {
    throw Object.assign(new Error("Ключи освобождения не настроены."), { http: 503 });
  }
  const parsed = parseSearchQuery(rawQuery);
  if (parsed.searchType === "empty" || parsed.searchType === "none") {
    return { searchType: parsed.searchType, profilePeople: [], links: [] };
  }
  if (parsed.searchType === "phone" && parsed.phoneE164) {
    const profiles = await findProfilesByPhone(client, parsed.phoneE164);
    const profilePeople = profiles.map((p) => ({
      id: p.id,
      fullName: p.full_name,
      position: lkUserRoleLabel(p.role),
    }));
    const profileIds = new Set(profilePeople.map((p) => p.id));
    const userIds = profilePeople.map((p) => p.id);
    const rows = [
      ...(await fetchAccountsForChannel(client, "max", { phoneE164: parsed.phoneE164, userIds })),
      ...(await fetchAccountsForChannel(client, "telegram", { phoneE164: parsed.phoneE164, userIds })),
    ];
    const seen = new Set<string>();
    const links = rows
      .filter((r) => {
        const k = `${r.channel}:${r.messenger_user_id}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .map((r) => toDto(r, profileIds, true));
    return { searchType: "phone", profilePeople, links };
  }
  const filter =
    parsed.searchType === "username"
      ? { username: parsed.username! }
      : { accountId: parsed.accountId! };
  const rows = [
    ...(await fetchAccountsForChannel(client, "max", filter)),
    ...(await fetchAccountsForChannel(client, "telegram", filter)),
  ];
  const profileIds = new Set<string>();
  return {
    searchType: parsed.searchType,
    profilePeople: [],
    links: rows.map((r) => toDto(r, profileIds, false)),
  };
}

async function lockMessengerPair(
  client: PoolClient,
  channel: MessengerChannel,
  userId: string,
  messengerUserId: bigint,
): Promise<void> {
  if (channel === "telegram") {
    await lockTanbotTelegramLkUser(client, userId);
    await lockTanbotTelegramMessenger(client, messengerUserId);
    return;
  }
  await lockTanbotMaxLkUser(client, userId);
  await lockTanbotMaxMessenger(client, messengerUserId);
}

async function cancelPendingDeliveries(
  client: PoolClient,
  channel: MessengerChannel,
  holderUserId: string,
  messengerUserId: string,
  isPrimary: boolean,
): Promise<void> {
  await client.query(
    `UPDATE tanbot_notification_outbox
     SET status = 'cancelled', last_error_code = 'ADMIN_RELEASE'
     WHERE channel = $1 AND user_id = $2::uuid AND status IN ('pending', 'processing')
       AND (target_messenger_user_id = $3::bigint
         OR ($4::boolean AND target_messenger_user_id IS NULL))`,
    [channel, holderUserId, messengerUserId, isPrimary],
  );
  await client.query(
    `UPDATE tt_automatic_receipt_account_deliveries
     SET status = 'cancelled', last_error_code = 'ADMIN_RELEASE'
     WHERE channel = $1 AND messenger_user_id = $2 AND status IN ('pending', 'processing')`,
    [channel, messengerUserId],
  );
}

async function insertAdminReleaseAudit(
  client: PoolClient,
  channel: MessengerChannel,
  input: {
    holderUserId: string;
    actorUserId: string;
    messengerUserId: string;
    isPrimary: boolean;
  },
): Promise<void> {
  const detail = {
    channel,
    idLast4: idLast4(input.messengerUserId),
    accountTier: input.isPrimary ? "primary" : "additional",
  };
  const payload = {
    userId: input.holderUserId,
    actorUserId: input.actorUserId,
    action: "admin_release",
    detail,
  };
  if (channel === "telegram") await insertTelegramLinkAudit(client, payload);
  else await insertMaxLinkAudit(client, payload);
}

/** If the primary slot is removed, promote the oldest additional account so legacy primary-target outbox still works. */
async function promoteAdditionalIfNeeded(
  client: PoolClient,
  channel: MessengerChannel,
  userId: string,
): Promise<void> {
  const { primary, additional, prefix } = accountTables(channel);
  const hasPrimary = (await client.query(
    `SELECT 1 FROM ${primary} WHERE user_id = $1::uuid LIMIT 1`,
    [userId],
  )).rowCount;
  if (hasPrimary) return;
  const next = (await client.query<{
    messenger_user_id: string;
    messenger_chat_id: string;
    username: string | null;
    phone_e164: string | null;
    phone_confirmed_at: Date | null;
    notifications_enabled: boolean;
    stopped_at: Date | null;
    linked_at: Date;
  }>(
    `SELECT ${prefix}_user_id::text AS messenger_user_id, ${prefix}_chat_id::text AS messenger_chat_id,
       ${prefix}_username AS username, phone_e164, phone_confirmed_at,
       notifications_enabled, stopped_at, linked_at
     FROM ${additional} WHERE user_id = $1::uuid ORDER BY linked_at, ${prefix}_user_id LIMIT 1`,
    [userId],
  )).rows[0];
  if (!next) return;
  await client.query(
    `INSERT INTO ${primary}
      (user_id, ${prefix}_user_id, ${prefix}_chat_id, ${prefix}_username, phone_e164, phone_confirmed_at,
       notifications_enabled, stopped_at, linked_at)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      userId,
      next.messenger_user_id,
      next.messenger_chat_id,
      next.username,
      next.phone_e164,
      next.phone_confirmed_at,
      next.notifications_enabled,
      next.stopped_at,
      next.linked_at,
    ],
  );
  await client.query(`DELETE FROM ${additional} WHERE ${prefix}_user_id = $1`, [next.messenger_user_id]);
}

export type ReleaseMessengerLinkResult = {
  channel: MessengerChannel;
  username: string | null;
  holderFullName: string;
  holderUserId: string;
};

export async function releaseMessengerLink(
  client: PoolClient,
  input: { channel: MessengerChannel; releaseKey: string; actorUserId: string },
): Promise<ReleaseMessengerLinkResult> {
  if (!messengerLinksReleaseKeysAvailable()) {
    throw Object.assign(new Error("Ключи освобождения не настроены."), { http: 503 });
  }
  const decoded = decodeMessengerLinkReleaseKey(input.releaseKey);
  if (!decoded || decoded.channel !== input.channel) {
    throw Object.assign(new Error("Привязка не найдена или устарела."), { http: 409 });
  }
  const { primary, additional, all, prefix } = accountTables(input.channel);
  const row = (await client.query<{
    user_id: string;
    full_name: string;
    is_primary: boolean;
    username: string | null;
  }>(
    `SELECT a.user_id::text, u.full_name, a.is_primary, a.${prefix}_username AS username
     FROM ${all} a JOIN users u ON u.id = a.user_id
     WHERE a.${prefix}_user_id = $1`,
    [decoded.messengerUserId],
  )).rows[0];
  if (!row) {
    throw Object.assign(new Error("Привязка уже освобождена."), { http: 409 });
  }

  const messengerId = BigInt(decoded.messengerUserId);
  await lockMessengerPair(client, input.channel, row.user_id, messengerId);

  const stillThere = (await client.query(
    `SELECT 1 FROM ${all} a WHERE a.${prefix}_user_id = $1`,
    [decoded.messengerUserId],
  )).rowCount;
  if (!stillThere) {
    throw Object.assign(new Error("Привязка уже освобождена."), { http: 409 });
  }

  const isPrimary = row.is_primary;
  const table = isPrimary ? primary : additional;
  await cancelPendingDeliveries(client, input.channel, row.user_id, decoded.messengerUserId, isPrimary);
  await client.query(`DELETE FROM ${table} WHERE ${prefix}_user_id = $1`, [decoded.messengerUserId]);
  if (isPrimary) {
    await promoteAdditionalIfNeeded(client, input.channel, row.user_id);
  }
  await insertAdminReleaseAudit(client, input.channel, {
    holderUserId: row.user_id,
    actorUserId: input.actorUserId,
    messengerUserId: decoded.messengerUserId,
    isPrimary,
  });

  return {
    channel: input.channel,
    username: row.username,
    holderFullName: row.full_name,
    holderUserId: row.user_id,
  };
}
