/**
 * Creates or updates the database tables from drizzle/schema.ts.
 *
 * It runs automatically on Vercel, before `next build` (see "vercel-build" in
 * package.json). It is safe to run again: drizzle-kit only applies the
 * difference between the schema file and the database.
 *
 *   DATABASE_URL not set   -> the step is skipped, so a deploy still works.
 *   SKIP_DB_PUSH=1         -> the step is skipped on purpose.
 *   Tables still missing   -> the step fails the build and says what is wrong.
 */
import { spawnSync } from "node:child_process";
import postgres from "postgres";

// Tables that sign-in and business registration cannot work without.
const REQUIRED_TABLES = ["users", "business_profiles", "events", "payments", "ticket_types", "business_types"];

const url = process.env.DATABASE_URL;

if (!url) {
  console.log("[db] DATABASE_URL is not set. Skipping schema push.");
  process.exit(0);
}

if (process.env.SKIP_DB_PUSH === "1") {
  console.log("[db] SKIP_DB_PUSH=1. Skipping schema push.");
  process.exit(0);
}

console.log("[db] Pushing drizzle/schema.ts to the database...");

const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const push = spawnSync(npx, ["drizzle-kit", "push", "--force", "--verbose"], {
  stdio: "inherit",
  env: process.env,
});

if (push.error) {
  console.error(`[db] Could not start drizzle-kit: ${push.error.message}`);
  process.exit(1);
}

// drizzle-kit can exit 0 without applying anything (for example when it needs a
// terminal to ask a question), so check the result instead of trusting the code.
const sql = postgres(url, { max: 1 });
let missing = [];
try {
  for (const table of REQUIRED_TABLES) {
    const rows = await sql`SELECT to_regclass(${`public.${table}`})::text AS present`;
    if (!rows[0]?.present) missing.push(table);
  }
} catch (err) {
  console.error(`[db] Cannot read the database: ${err.message}`);
  process.exit(1);
} finally {
  await sql.end({ timeout: 5 });
}

if (missing.length > 0) {
  console.error(`[db] These tables are still missing: ${missing.join(", ")}`);
  console.error("[db] Check DATABASE_URL, then run: npm run db:push");
  process.exit(1);
}

// Seed the platform administrators (idempotent) so they exist right after deploy.
try {
  const seedSql = postgres(url, { max: 1 });
  await seedSql`ALTER TABLE "sessions" DROP CONSTRAINT IF EXISTS "sessions_user_id_users_id_fk"`.catch(() => {});
  await seedSql`DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name='admin_lumticket') AND NOT EXISTS (SELECT 1 FROM "admin_lumticket" WHERE id >= 1000000) THEN UPDATE "admin_lumticket" SET id = 1000000 + id WHERE id < 1000000; END IF; END $$`.catch(() => {});
  await seedSql`
    CREATE TABLE IF NOT EXISTS "admin_lumticket" (
      "id" serial PRIMARY KEY,
      "email" varchar(255) NOT NULL UNIQUE,
      "password" text,
      "name" varchar(255),
      "role_id" integer,
      "two_factor_enabled" boolean DEFAULT false NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `;
  await seedSql`
    INSERT INTO "admin_lumticket" ("id", "email", "password", "name", "two_factor_enabled")
    VALUES (1000001, 'preciousnamondwe@gmail.com', '$2b$12$id5HFLDOcR/QX4e1gh9z6eQiZBhiOAdYFUd4LfcGhpox4h3jbfo3y', 'Admin', false),
           (1000002, 'preciousnamondwe8@gmail.com', '$2b$12$id5HFLDOcR/QX4e1gh9z6eQiZBhiOAdYFUd4LfcGhpox4h3jbfo3y', 'Admin', false),
           (1000003, 'admin@gmail.com', '$2b$12$id5HFLDOcR/QX4e1gh9z6eQiZBhiOAdYFUd4LfcGhpox4h3jbfo3y', 'Admin', false)
    ON CONFLICT ("email") DO NOTHING
  `;
  await seedSql.end({ timeout: 5 });
  console.log("[db] Platform admin seed applied.");
} catch (err) {
  console.error(`[db] Platform admin seed failed: ${err.message}`);
}

console.log("[db] Schema is up to date.");
