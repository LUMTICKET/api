-- Business merchant accounts and commission invoices.
-- A business connects its own PayChangu account so ticket sales are paid into it directly.
-- The platform invoices the commission for those sales. Applied idempotently at request time
-- by lib/ensure-schema.ts as well.

CREATE TABLE IF NOT EXISTS "business_payment_settings" (
  "id" serial PRIMARY KEY,
  "business_profile_id" integer NOT NULL UNIQUE REFERENCES "business_profiles"("id") ON DELETE CASCADE,
  "provider" varchar(30) DEFAULT 'paychangu' NOT NULL,
  "secret_key_enc" text,
  "webhook_secret_enc" text,
  "account_name" varchar(255),
  "mobile_money_number" varchar(50),
  "mobile_money_operator" varchar(10),
  "status" varchar(20) DEFAULT 'pending' NOT NULL,
  "last_error" text,
  "verified_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "commission_invoices" (
  "id" serial PRIMARY KEY,
  "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
  "invoice_number" varchar(60) NOT NULL UNIQUE,
  "period_start" date NOT NULL,
  "period_end" date NOT NULL,
  "gross_sales" integer DEFAULT 0 NOT NULL,
  "commission_rate" numeric(5,2) NOT NULL,
  "amount" integer DEFAULT 0 NOT NULL,
  "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
  "status" varchar(20) DEFAULT 'open' NOT NULL,
  "due_at" timestamp,
  "issued_at" timestamp,
  "paid_at" timestamp,
  "payment_id" integer REFERENCES "payments"("id") ON DELETE SET NULL,
  "emailed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "commission_charges" (
  "id" serial PRIMARY KEY,
  "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
  "payment_id" integer NOT NULL UNIQUE REFERENCES "payments"("id") ON DELETE CASCADE,
  "invoice_id" integer REFERENCES "commission_invoices"("id") ON DELETE SET NULL,
  "gross_amount" integer NOT NULL,
  "rate" numeric(5,2) NOT NULL,
  "amount" integer NOT NULL,
  "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
  "description" varchar(255),
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "commission_charges_invoice_idx" ON "commission_charges" ("invoice_id");
CREATE INDEX IF NOT EXISTS "commission_invoices_profile_idx" ON "commission_invoices" ("business_profile_id");
