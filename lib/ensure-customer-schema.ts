import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

/**
 * Idempotent bootstrap for customer accounts (mirrors migration 0020).
 * The `customers` table already exists for admin-managed buyers; this adds
 * the columns needed for email-code and Google sign-in.
 */
let ensurePromise: Promise<void> | null = null;

export function ensureCustomerSchema(): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = runEnsure().catch((err) => {
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}

async function runEnsure() {
  await ensureOperationalSchema();

  await db.execute(sql`ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "password_hash" text`);
  await db.execute(sql`ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "must_change_password" boolean DEFAULT false NOT NULL`);
  await db.execute(sql`ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "google_id" varchar(255)`);
  await db.execute(sql`ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "avatar" text`);
  await db.execute(sql`ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "email_verified_at" timestamp`);
  await db.execute(sql`ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "last_login_at" timestamp`);
  await db.execute(sql`ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "provider" varchar(20) DEFAULT 'email' NOT NULL`);
  await db.execute(sql`ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "preferences" jsonb DEFAULT '{}'::jsonb`);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS "customers_email_lower_idx" ON "customers" (lower("email"))`);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "customers_google_id_unique" ON "customers" ("google_id") WHERE "google_id" IS NOT NULL`);
}
