/**
 * Manual seed for ORK project experts. NOT run by migrations.
 * Usage: DATABASE_URL=postgres://... npx tsx server/seeds/ork-experts.ts
 */
import crypto from "crypto";
import { Pool } from "pg";
import { hashPassword } from "../../src/auth/password";

type ExpertSeed = {
  fullName: string;
  email: string;
  b24UserId: number;
  expertCategories: string[];
  factoryCoordinator: boolean;
};

const EXPERTS: ExpertSeed[] = [
  { fullName: "Лазукин Александр", email: "a.lazukin@tandoors.ru", b24UserId: 176, expertCategories: ["VH"], factoryCoordinator: false },
  { fullName: "Коваленко Юлия", email: "y.kovalenko@tandoors.ru", b24UserId: 120717, expertCategories: ["VH"], factoryCoordinator: true },
  { fullName: "Оанца Инна", email: "i.oanca@tandoors.ru", b24UserId: 42, expertCategories: ["MK"], factoryCoordinator: false },
  { fullName: "Яншина Ирина", email: "i.yanshina@tandoors.ru", b24UserId: 133185, expertCategories: ["MK"], factoryCoordinator: false },
  { fullName: "Корниенко Екатерина", email: "e.kornienko@tandoors.ru", b24UserId: 122381, expertCategories: ["NP"], factoryCoordinator: false },
];

function tempPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";
  const bytes = crypto.randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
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
      const email = expert.email.trim().toLowerCase();
      const byEmail = await pool.query<{ id: string }>(
        "SELECT id::text FROM users WHERE LOWER(BTRIM(email)) = $1",
        [email],
      );
      const byB24 = await pool.query<{ id: string }>(
        "SELECT id::text FROM users WHERE b24_user_id = $1",
        [expert.b24UserId],
      );
      if (byEmail.rowCount && byB24.rowCount && byEmail.rows[0]!.id !== byB24.rows[0]!.id) {
        console.log(`SKIP ${expert.fullName}: email and b24 id belong to different users.`);
        continue;
      }
      let userId = byEmail.rows[0]?.id ?? byB24.rows[0]?.id;
      if (!userId) {
        const password = tempPassword();
        const passwordHash = await hashPassword(password);
        const inserted = await pool.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, full_name, role, status, password_must_change, b24_user_id)
           VALUES ($1, $2, $3, 'manager', 'active', TRUE, $4)
           RETURNING id::text`,
          [email, passwordHash, expert.fullName, expert.b24UserId],
        );
        userId = inserted.rows[0]!.id;
        console.log(`CREATED ${expert.fullName} <${email}> b24=${expert.b24UserId}`);
        console.log(`  temporary_password: ${password}`);
      } else {
        console.log(`EXISTING_USER ${expert.fullName} <${email}> user_id=${userId}`);
      }
      await pool.query(
        `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active, expert_categories, factory_coordinator)
         VALUES ($1::uuid, 'project_expert', $2, TRUE, $3::text[], $4)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, expert.b24UserId, expert.expertCategories, expert.factoryCoordinator],
      );
      const prof = await pool.query(
        `SELECT ork_role FROM ork_profiles WHERE user_id = $1::uuid`,
        [userId],
      );
      if (prof.rows[0]?.ork_role !== "project_expert") {
        console.log(`  profile: kept existing ork_role (${prof.rows[0]?.ork_role ?? "none"}), not overwritten.`);
      } else {
        console.log(`  profile: project_expert ${expert.expertCategories.join(",")}${expert.factoryCoordinator ? " +factory" : ""}`);
      }
    }
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});