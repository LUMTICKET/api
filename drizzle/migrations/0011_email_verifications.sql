-- Ticket buyers confirm their email (6-digit code) before paying. Mirrors lib/ensure-schema.ts.
CREATE TABLE IF NOT EXISTS "email_verifications" (
  "id" serial PRIMARY KEY,
  "email" varchar(255) NOT NULL,
  "token" varchar(255) NOT NULL UNIQUE,
  "code_hash" varchar(255) NOT NULL,
  "attempts" integer NOT NULL DEFAULT 0,
  "expires_at" timestamp NOT NULL,
  "consumed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "email_verifications_email_idx" ON "email_verifications" ("email");
