-- Money given to a field agent (for the agent's mobile money number).
-- Agent balance = SUM(agent_funds.amount) - value of the agent's succeeded sales.
CREATE TABLE IF NOT EXISTS "agent_funds" (
  "id" serial PRIMARY KEY,
  "agent_id" integer NOT NULL REFERENCES "agents"("id") ON DELETE CASCADE,
  "amount" integer NOT NULL,
  "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
  "note" text,
  "reference" varchar(64) NOT NULL UNIQUE,
  "recorded_by" varchar(255),
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "agent_funds_agent_idx" ON "agent_funds" ("agent_id");
