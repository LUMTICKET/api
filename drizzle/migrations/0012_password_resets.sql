-- Forgotten-password codes. Mirrors lib/ensure-auth-schema.ts.
CREATE TABLE IF NOT EXISTS "password_resets" (
  "id" serial PRIMARY KEY,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "token" varchar(255) NOT NULL UNIQUE,
  "code_hash" varchar(255) NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "expires_at" timestamp NOT NULL,
  "verified_at" timestamp,
  "consumed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "password_resets_user_idx" ON "password_resets" ("user_id");
