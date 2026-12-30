-- Operators and business owners manage the airports and terminals they add.
-- Seeded shared airports keep business_profile_id = NULL and stay read-only for operators.
-- Apply with:
--   psql "$DATABASE_URL" -f drizzle/migrations/0019_operator_airports.sql

ALTER TABLE "airports"
  ADD COLUMN IF NOT EXISTS "business_profile_id" integer REFERENCES "business_profiles"("id") ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS "airports_profile_idx" ON "airports" ("business_profile_id");
