ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "dedupe_key" varchar(255);
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "dismissed_at" timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS "notifications_dedupe_idx" ON "notifications" ("business_profile_id", "dedupe_key");
