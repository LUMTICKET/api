-- Customer accounts on the existing customers table: email-code sign-in/sign-up,
-- Google sign-in, and saved preferences. Guest checkout still works without a row.
-- Applied idempotently at request time by lib/ensure-customer-schema.ts as well.
ALTER TABLE "customers"
  ADD COLUMN IF NOT EXISTS "password_hash" text,
  ADD COLUMN IF NOT EXISTS "google_id" varchar(255),
  ADD COLUMN IF NOT EXISTS "avatar" text,
  ADD COLUMN IF NOT EXISTS "email_verified_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_login_at" timestamp,
  ADD COLUMN IF NOT EXISTS "provider" varchar(20) DEFAULT 'email' NOT NULL,
  ADD COLUMN IF NOT EXISTS "preferences" jsonb DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS "customers_email_lower_idx" ON "customers" (lower("email"));
CREATE UNIQUE INDEX IF NOT EXISTS "customers_google_id_unique" ON "customers" ("google_id") WHERE "google_id" IS NOT NULL;
