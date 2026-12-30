-- Parcel courier services, shipment lifecycle fields, and tracking timeline details.
-- A parcel service is a courier listing owned by a business. It stays private until a
-- platform publishing-fee payment is verified and atomically claimed.
--
-- Apply with:
--   psql "$DATABASE_URL" -f drizzle/migrations/0017_parcel_services.sql
-- Fresh databases can also use `npm run db:push` (drizzle/schema.ts is the source of truth).

CREATE TABLE IF NOT EXISTS "parcel_services" (
  "id" serial PRIMARY KEY,
  "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
  "name" varchar(160) NOT NULL,
  "description" text NOT NULL,
  "origin_coverage" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "destination_coverage" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "accepted_parcel_categories" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "prohibited_items_policy" text NOT NULL,
  "pricing_model" varchar(30) DEFAULT 'base_per_kg' NOT NULL,
  "base_fee" integer DEFAULT 0 NOT NULL,
  "per_kg_fee" integer DEFAULT 0 NOT NULL,
  "per_km_fee" integer DEFAULT 0 NOT NULL,
  "pickup_surcharge" integer DEFAULT 0 NOT NULL,
  "handling_fee" integer DEFAULT 0 NOT NULL,
  "insurance_rate_percent" numeric(5,2) DEFAULT '0' NOT NULL,
  "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
  "minimum_weight_kg" numeric(8,2) NOT NULL,
  "maximum_weight_kg" numeric(8,2) NOT NULL,
  "expected_delivery_min_days" integer NOT NULL,
  "expected_delivery_max_days" integer NOT NULL,
  "operating_days" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "branches" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "contact_name" varchar(160) NOT NULL,
  "contact_phone" varchar(50) NOT NULL,
  "cancellation_policy" text NOT NULL,
  "failed_delivery_policy" text NOT NULL,
  "refund_policy" text NOT NULL,
  "max_length_cm" integer,
  "max_width_cm" integer,
  "max_height_cm" integer,
  "declared_value_limit" integer,
  "pickup_enabled" boolean DEFAULT false NOT NULL,
  "local_delivery" boolean DEFAULT false NOT NULL,
  "daily_capacity" integer,
  "image" text,
  "tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "status" varchar(30) DEFAULT 'draft' NOT NULL,
  "publishing_payment_id" integer REFERENCES "payments"("id") ON DELETE SET NULL,
  "published_at" timestamp,
  "paused_at" timestamp,
  "archived_at" timestamp,
  "rejected_reason" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "parcel_services_status_check" CHECK (
    "status" IN ('draft', 'pending_payment', 'ready_to_publish', 'published', 'paused', 'rejected', 'expired', 'archived')
  ),
  CONSTRAINT "parcel_services_pricing_model_check" CHECK ("pricing_model" IN ('base_per_kg', 'flat', 'distance')),
  CONSTRAINT "parcel_services_base_fee_check" CHECK ("base_fee" >= 0),
  CONSTRAINT "parcel_services_per_kg_fee_check" CHECK ("per_kg_fee" >= 0),
  CONSTRAINT "parcel_services_per_km_fee_check" CHECK ("per_km_fee" >= 0),
  CONSTRAINT "parcel_services_pickup_surcharge_check" CHECK ("pickup_surcharge" >= 0),
  CONSTRAINT "parcel_services_handling_fee_check" CHECK ("handling_fee" >= 0),
  CONSTRAINT "parcel_services_insurance_rate_check" CHECK ("insurance_rate_percent" >= 0 AND "insurance_rate_percent" <= 100),
  CONSTRAINT "parcel_services_weight_bounds_check" CHECK ("minimum_weight_kg" > 0 AND "minimum_weight_kg" <= "maximum_weight_kg"),
  CONSTRAINT "parcel_services_delivery_days_check" CHECK ("expected_delivery_min_days" >= 0 AND "expected_delivery_min_days" <= "expected_delivery_max_days"),
  CONSTRAINT "parcel_services_limits_check" CHECK (
    ("max_length_cm" IS NULL OR "max_length_cm" > 0)
    AND ("max_width_cm" IS NULL OR "max_width_cm" > 0)
    AND ("max_height_cm" IS NULL OR "max_height_cm" > 0)
    AND ("declared_value_limit" IS NULL OR "declared_value_limit" >= 0)
    AND ("daily_capacity" IS NULL OR "daily_capacity" > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS "parcel_services_publishing_payment_idx"
  ON "parcel_services" ("publishing_payment_id");
CREATE INDEX IF NOT EXISTS "parcel_services_profile_status_idx"
  ON "parcel_services" ("business_profile_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "parcel_services_public_idx"
  ON "parcel_services" ("status", "published_at");

-- Existing parcel shipments are extended in place so old rows stay valid.
ALTER TABLE "parcels"
  ADD COLUMN IF NOT EXISTS "service_id" integer REFERENCES "parcel_services"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "sender_phone" varchar(50),
  ADD COLUMN IF NOT EXISTS "sender_email" varchar(255),
  ADD COLUMN IF NOT EXISTS "recipient_phone" varchar(50),
  ADD COLUMN IF NOT EXISTS "recipient_email" varchar(255),
  ADD COLUMN IF NOT EXISTS "pickup_address" text,
  ADD COLUMN IF NOT EXISTS "delivery_address" text,
  ADD COLUMN IF NOT EXISTS "category" varchar(50),
  ADD COLUMN IF NOT EXISTS "item_description" text,
  ADD COLUMN IF NOT EXISTS "declared_value" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "pricing_breakdown" jsonb,
  ADD COLUMN IF NOT EXISTS "pickup_type" varchar(20) DEFAULT 'drop_off' NOT NULL,
  ADD COLUMN IF NOT EXISTS "pickup_date" timestamptz,
  ADD COLUMN IF NOT EXISTS "pickup_window" varchar(100),
  ADD COLUMN IF NOT EXISTS "delivery_instructions" text,
  ADD COLUMN IF NOT EXISTS "payment_id" integer REFERENCES "payments"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "payment_status" varchar(20) DEFAULT 'unpaid' NOT NULL,
  ADD COLUMN IF NOT EXISTS "commission_rate" numeric(5,2),
  ADD COLUMN IF NOT EXISTS "commission_amount" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "delivery_attempts" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "proof_of_delivery" jsonb,
  ADD COLUMN IF NOT EXISTS "delivered_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "cancelled_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL;

ALTER TABLE "parcels"
  ADD CONSTRAINT "parcels_amount_non_negative_check" CHECK ("amount" >= 0);
ALTER TABLE "parcels"
  ADD CONSTRAINT "parcels_declared_value_non_negative_check" CHECK ("declared_value" >= 0);
ALTER TABLE "parcels"
  ADD CONSTRAINT "parcels_delivery_attempts_non_negative_check" CHECK ("delivery_attempts" >= 0);

CREATE UNIQUE INDEX IF NOT EXISTS "parcels_payment_idx" ON "parcels" ("payment_id");
CREATE INDEX IF NOT EXISTS "parcels_profile_status_idx" ON "parcels" ("business_profile_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "parcels_service_idx" ON "parcels" ("service_id");

ALTER TABLE "parcel_events"
  ADD COLUMN IF NOT EXISTS "note" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "parcel_events_parcel_idx" ON "parcel_events" ("parcel_id", "occurred_at");
