-- Field agents: login accounts that operate a retail channel point as a POS counter.
CREATE TABLE IF NOT EXISTS "agents" (
  "id" serial PRIMARY KEY,
  "user_id" integer NOT NULL UNIQUE REFERENCES "users"("id") ON DELETE CASCADE,
  "channel_id" integer REFERENCES "retail_channels"("id") ON DELETE SET NULL,
  "name" varchar(255) NOT NULL,
  "email" varchar(255) NOT NULL,
  "phone" varchar(50),
  "location" varchar(500),
  "city" varchar(100),
  "status" varchar(20) DEFAULT 'active' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "agents_channel_idx" ON "agents" ("channel_id");
