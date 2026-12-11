/**
 * Manual seed for ORK project experts. NOT run by migrations.
 * Usage: DATABASE_URL=postgres://... npx tsx server/seeds/ork-experts.ts
 *
 * HW: только Бондарь Юлия. SRV: Илларионов Роберт (ID Б24 46).
 */
import crypto from "crypto";
import { Pool } from "pg";
import { hashPassword } from "../../src/auth/password";

type ExpertSeed = {
  fullName: string;
  email: string;
  b24UserId: number | null;
  expertCategories: string[];
  factoryCoordinator: boolean;
  orkRoles: string[];
};

const EXPERTS: ExpertSeed[] = [
  { fullName: "Лазукин Александр", email: "a.lazukin@tandoors.ru", b24UserId: 176, expertCategories: ["VH"], factoryCoordinator: false, orkRoles: ["project_expert"] },
  { fullName: "Коваленко Юлия", email: "y.kovalenko@tandoors.ru", b24UserId: 120717, expertCategories: ["VH"], factoryCoordinator: true, orkRoles: ["project_expert"] },
  { fullName: "Оанца Инна", email: "i.oanca@tandoors.ru", b24UserId: 42, expertCategories: ["MK"], factoryCoordinator: false, orkRoles: ["project_expert"] },
  { fullName: "Яншина Ирина", email: "i.yanshina@tandoors.ru", b24UserId: 133185, expertCategories: ["MK"], factoryCoordinator: false, orkRoles: ["project_expert"] },
  { fullName: "Корниенко Екатерина", email: "e.kornienko@tandoors.ru", b24UserId: 122381, expertCategories: ["NP"], factoryCoordinator: false, orkRoles: ["project_expert"] },
  { fullName: "Бондарь Юлия", email: "y.bondar@tandoors.ru", b24UserId: 119941, expertCategories: ["HW"], factoryCoordinator: false, orkRoles: ["project_expert"] },
  { fullName: "Илларионов Роберт", email: "r.illarionov@optovikk.ru", b24UserId: 46, expertCategories: ["SRV"], factoryCoordinator: false, orkRoles: ["project_expert"] },
];

function tempPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";
  const bytes = crypto.randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

async function upsertExpertProfile(pool: Pool, userId: string, expert: ExpertSeed): Promise<void> {
  await pool.query(
    `INSERT INTO ork_profiles (user_id, ork_role, ork_roles, b24_user_id, active, expert_categories, factory_coordinator)
     VALUES ($1::uuid, 'project_expert', $2::text[], $3, TRUE, $4::text[], $5)
     ON CONFLICT (user_id) DO UPDATE SET
       ork_roles = CASE WHEN ork_profiles.ork_role = 'project_expert' OR 'project_expert' = ANY (ork_profiles.ork_roles)
         THEN EXCLUDED.ork_roles ELSE ork_profiles.ork_roles END,
       expert_categories = CASE WHEN ork_profiles.ork_role = 'project_expert' OR 'project_expert' = ANY (ork_profiles.ork_roles)
         THEN EXCLUDED.expert_categories ELSE ork_profiles.expert_categories END,
       factory_coordinator = CASE WHEN ork_profiles.ork_role = 'project_expert' OR 'project_expert' = ANY (ork_profiles.ork_roles)
         THEN EXCLUDED.factory_coordinator ELSE ork_profiles.factory_coordinator END,
       updated_at = NOW()`,
    [userId, expert.orkRoles, expert.b24UserId, expert.expertCategories, expert.factoryCoordinator],
  );
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("DATABASE_URL is required.");
    process.exit(1);
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  try {
    for (const expert of EXPERTS) {
      if (!expert.email.trim() && !expert.b24UserId) {
        console.log(`SKIP ${expert.fullName}: нет email и B24 — заполнит администратор.`);
        continue;
      }
      const email = expert.email.trim().toLowerCase();
      let userId: string | undefined;
      if (email) {
        const byEmail = await pool.query<{ id: string }>(
          "SELECT id::text FROM users WHERE LOWER(BTRIM(email)) = $1",
          [email],
        );
        userId = byEmail.rows[0]?.id;
      }
      if (!userId && expert.b24UserId) {
        const byB24 = await pool.query<{ id: string }>(
          "SELECT id::text FROM users WHERE b24_user_id = $1",
          [expert.b24UserId],
        );
        userId = byB24.rows[0]?.id;
      }
      if (!userId && email) {
        const password = tempPassword();
        const passwordHash = await hashPassword(password);
        const inserted = await pool.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, full_name, role, status, password_must_change, b24_user_id)
           VALUES ($1, $2, $3, 'manager', 'active', TRUE, $4)
           RETURNING id::text`,
          [email, passwordHash, expert.fullName, expert.b24UserId],
        );
        userId = inserted.rows[0]!.id;
        console.log(`CREATED ${expert.fullName} <${email}> b24=${expert.b24UserId ?? "—"}`);
        console.log(`  temporary_password: ${password}`);
      } else if (!userId && expert.b24UserId) {
        console.log(`SKIP ${expert.fullName}: пользователь с B24 ${expert.b24UserId} не найден, email пуст — создайте вручную.`);
        continue;
      } else {
        console.log(`EXISTING_USER ${expert.fullName} user_id=${userId}`);
      }
      await upsertExpertProfile(pool, userId!, expert);
      console.log(`  profile: ${expert.expertCategories.join(",")}${expert.factoryCoordinator ? " +factory" : ""}`);
    }
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});