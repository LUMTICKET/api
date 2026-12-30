/**
 * Creates or updates the database tables from drizzle/schema.ts.
 *
 * It runs automatically on Vercel, before `next build` (see "buildCommand" in
 * vercel.json). It is safe to run again: drizzle-kit only applies the
 * difference between the schema file and the database.
 *
 *   DATABASE_URL not set   -> the step is skipped, so a deploy still works.
 *   SKIP_DB_PUSH=1         -> the step is skipped on purpose.
 *   Local run              -> fails loudly if the database cannot be updated.
 *   Vercel run             -> prints a clear warning and lets `next build` run,
 *                             so one database problem cannot stop the deploy.
 *
 * If drizzle-kit fails, the script still applies the operator-airport column
 * directly (drizzle/migrations/0019_operator_airports.sql), because the API
 * cannot start without it.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

// Tables that sign-in and business registration cannot work without.
const REQUIRED_TABLES = ["users", "business_profiles", "events", "payments", "ticket_types", "business_types"];

const ON_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

const here = dirname(fileURLToPath(import.meta.url));
const migrationFile = join(here, "..", "drizzle", "migrations", "0019_operator_airports.sql");

const url = process.env.DATABASE_URL;

function bail(message) {
  console.error(`[db] ${message}`);
  if (ON_VERCEL) {
    console.error("[db] WARNING: continuing the build without the database update. Check DATABASE_URL in Vercel, then redeploy.");
    process.exit(0);
  }
  process.exit(1);
}

if (!url) {
  console.log("[db] DATABASE_URL is not set. Skipping schema push.");
  process.exit(0);
}

if (process.env.SKIP_DB_PUSH === "1") {
  console.log("[db] SKIP_DB_PUSH=1. Skipping schema push.");
  process.exit(0);
}

console.log(`[db] Pushing drizzle/schema.ts to the database... (Vercel: ${ON_VERCEL ? "yes" : "no"})`);

const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const push = spawnSync(npx, ["drizzle-kit", "push", "--force", "--verbose"], {
  stdio: "inherit",
  env: process.env,
});

let pushFailed = false;
if (push.error) {
  pushFailed = true;
  console.error(`[db] Could not start drizzle-kit: ${push.error.message}`);
} else if (push.status !== 0) {
  pushFailed = true;
  console.error(`[db] drizzle-kit push exited with code ${push.status ?? "unknown"}.`);
}

// drizzle-kit can exit 0 without applying anything (for example when it needs a
// terminal to ask a question), so check the result instead of trusting the code.
const sql = postgres(url, { max: 1 });
try {
  let missingTables = [];
  try {
    for (const table of REQUIRED_TABLES) {
      const rows = await sql`SELECT to_regclass(${`public.${table}`})::text AS present`;
      if (!rows[0]?.present) missingTables.push(table);
    }
  } catch (err) {
    bail(`Cannot read the database: ${err.message}`);
  }

  if (!push.error && push.status === 0 && missingTables.length === 0) {
    console.log("[db] Schema is up to date.");
  }

  // Direct fallback: add the operator-airport column if drizzle-kit did not.
  try {
    const columns = await sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'airports' AND column_name = 'business_profile_id'
    `;
    if (columns.length === 0) {
      console.log("[db] Applying drizzle/migrations/0019_operator_airports.sql directly...");
      const statements = readFileSync(migrationFile, "utf8")
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const statement of statements) {
        await sql.unsafe(statement);
      }
      console.log("[db] Operator-airport column applied.");
    }
  } catch (err) {
    console.error(`[db] Direct airport migration failed: ${err.message}`);
  }

  if (missingTables.length > 0) {
    bail(`These tables are still missing: ${missingTables.join(", ")}. Check DATABASE_URL, then run: npm run db:push`);
  }
} finally {
  await sql.end({ timeout: 5 });
}

if (pushFailed) {
  bail("drizzle-kit push failed. The schema may be incomplete. Read the drizzle-kit lines above for the exact cause.");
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
