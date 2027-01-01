import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

/**
 * Idempotent schema bootstrap for the operational tables. Safe to call on
 * every request path that needs these tables (mirrors migration 0006).
 * Runs once per server process; failures reset the cached promise.
 */
let ensurePromise: Promise<void> | null = null;

export function ensureOperationalSchema(): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = runEnsure().catch((err) => {
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}

async function runEnsure() {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "countries" (
      "code" varchar(2) PRIMARY KEY,
      "name" text NOT NULL,
      "currency" varchar(3) NOT NULL,
      "flag" varchar(8),
      "live" boolean DEFAULT false NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "bus_routes" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "origin" varchar(255) NOT NULL,
      "destination" varchar(255) NOT NULL,
      "duration" varchar(50),
      "from_price" integer,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "departures_per_day" integer DEFAULT 1 NOT NULL,
      "rating" numeric(2,1),
      "is_published" boolean DEFAULT true NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "bookings" (
      "id" serial PRIMARY KEY,
      "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "kind" varchar(20) NOT NULL,
      "reference" varchar(64) NOT NULL UNIQUE,
      "title" text NOT NULL,
      "detail" text,
      "scheduled_for" timestamptz NOT NULL,
      "amount" integer DEFAULT 0 NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "status" varchar(20) DEFAULT 'upcoming' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "event_ticket_instances" (
      "id" serial PRIMARY KEY,
      "booking_id" integer NOT NULL REFERENCES "bookings"("id") ON DELETE CASCADE,
      "reference" varchar(64) NOT NULL UNIQUE,
      "status" varchar(20) NOT NULL DEFAULT 'valid',
      "checked_in_at" timestamptz,
      "scanned_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "entrance" varchar(100),
      "created_at" timestamptz NOT NULL DEFAULT now()
    )
  `);

  // Event lifecycle + per-ticket sales windows (draft save, pause, atomic check-in).
  await db.execute(sql`
    ALTER TABLE "events"
      ADD COLUMN IF NOT EXISTS "sales_paused" boolean DEFAULT false NOT NULL
  `);
  await db.execute(sql`
    ALTER TABLE "ticket_types"
      ADD COLUMN IF NOT EXISTS "description" text,
      ADD COLUMN IF NOT EXISTS "sales_opens_at" timestamp,
      ADD COLUMN IF NOT EXISTS "sales_closes_at" timestamp,
      ADD COLUMN IF NOT EXISTS "max_per_purchase" integer
  `);
  await db.execute(sql`
    ALTER TABLE "event_ticket_instances"
      ADD COLUMN IF NOT EXISTS "checked_in_at" timestamptz,
      ADD COLUMN IF NOT EXISTS "scanned_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS "entrance" varchar(100)
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "event_ticket_instances_booking_idx" ON "event_ticket_instances" ("booking_id")`);
  await db.execute(sql`
    ALTER TABLE "scan_events"
      ADD COLUMN IF NOT EXISTS "scanned_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS "entrance" varchar(100),
      ADD COLUMN IF NOT EXISTS "event_id" integer
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "vehicles" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "plate" varchar(30) NOT NULL,
      "type" varchar(100),
      "capacity" integer DEFAULT 0 NOT NULL,
      "status" varchar(20) DEFAULT 'active' NOT NULL,
      "roadworthy_expiry" date,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "drivers" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "name" varchar(255) NOT NULL,
      "phone" varchar(50),
      "status" varchar(20) DEFAULT 'available' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "schedules" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "route_id" integer NOT NULL REFERENCES "bus_routes"("id") ON DELETE CASCADE,
      "vehicle_id" integer REFERENCES "vehicles"("id") ON DELETE SET NULL,
      "driver_id" integer REFERENCES "drivers"("id") ON DELETE SET NULL,
      "departure_at" timestamptz NOT NULL,
      "seats_total" integer DEFAULT 0 NOT NULL,
      "seats_sold" integer DEFAULT 0 NOT NULL,
      "status" varchar(20) DEFAULT 'scheduled' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

    await db.execute(sql`
    ALTER TABLE "schedules"
      ADD COLUMN IF NOT EXISTS "image" text,
      ADD COLUMN IF NOT EXISTS "recurrence" varchar(10) DEFAULT 'once' NOT NULL,
      ADD COLUMN IF NOT EXISTS "operating_days" jsonb DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS "duration_minutes" integer DEFAULT 0 NOT NULL,
      ADD COLUMN IF NOT EXISTS "price" integer DEFAULT 0 NOT NULL,
      ADD COLUMN IF NOT EXISTS "seat_template_id" integer
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "bus_bookings" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "reference" varchar(64) NOT NULL UNIQUE,
      "customer_name" varchar(255) NOT NULL,
      "schedule_id" integer REFERENCES "schedules"("id") ON DELETE SET NULL,
      "seats" jsonb DEFAULT '[]'::jsonb,
      "amount" integer DEFAULT 0 NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "channel" varchar(20) DEFAULT 'online' NOT NULL,
      "status" varchar(20) DEFAULT 'confirmed' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "bus_ticket_instances" (
      "id" serial PRIMARY KEY,
      "bus_booking_id" integer NOT NULL REFERENCES "bus_bookings"("id") ON DELETE CASCADE,
      "reference" varchar(64) NOT NULL UNIQUE,
      "seat" varchar(20) NOT NULL,
      "status" varchar(20) NOT NULL DEFAULT 'valid',
      "created_at" timestamptz NOT NULL DEFAULT now()
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "couriers" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "name" varchar(255) NOT NULL,
      "zone" varchar(255),
      "vehicle" varchar(255),
      "status" varchar(20) DEFAULT 'available' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "parcels" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "reference" varchar(64) NOT NULL UNIQUE,
      "sender_name" varchar(255) NOT NULL,
      "recipient_name" varchar(255) NOT NULL,
      "origin" varchar(255) NOT NULL,
      "destination" varchar(255) NOT NULL,
      "weight_kg" numeric(6,2),
      "courier_id" integer REFERENCES "couriers"("id") ON DELETE SET NULL,
      "status" varchar(30) DEFAULT 'registered' NOT NULL,
      "amount" integer DEFAULT 0 NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "parcel_events" (
      "id" serial PRIMARY KEY,
      "parcel_id" integer NOT NULL REFERENCES "parcels"("id") ON DELETE CASCADE,
      "location" varchar(255),
      "status" varchar(30) NOT NULL,
      "scanned_by" varchar(255),
      "occurred_at" timestamptz DEFAULT now() NOT NULL
    )
  `);

  // Parcel courier services + shipment lifecycle (mirrors migration 0017).
  await db.execute(sql`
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
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "parcel_services_publishing_payment_idx" ON "parcel_services" ("publishing_payment_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "parcel_services_profile_status_idx" ON "parcel_services" ("business_profile_id", "status", "created_at")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "parcel_services_public_idx" ON "parcel_services" ("status", "published_at")`);
  await db.execute(sql`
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
      ADD COLUMN IF NOT EXISTS "created_by_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL
  `);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "parcels_payment_idx" ON "parcels" ("payment_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "parcels_profile_status_idx" ON "parcels" ("business_profile_id", "status", "created_at")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "parcels_service_idx" ON "parcels" ("service_id")`);
  await db.execute(sql`
    ALTER TABLE "parcel_events"
      ADD COLUMN IF NOT EXISTS "note" text,
      ADD COLUMN IF NOT EXISTS "created_by_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "parcel_events_parcel_idx" ON "parcel_events" ("parcel_id", "occurred_at")`);

  // Flight operations (mirrors migration 0018). Payment rules match parcel services.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "airports" (
      "code" varchar(3) PRIMARY KEY,
      "business_profile_id" integer REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "icao" varchar(4),
      "name" varchar(255) NOT NULL,
      "city" varchar(120) NOT NULL,
      "country" varchar(120) NOT NULL,
      "timezone" varchar(64) NOT NULL,
      "terminals" jsonb DEFAULT '[]'::jsonb NOT NULL,
      "is_active" boolean DEFAULT true NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`ALTER TABLE "airports" ADD COLUMN IF NOT EXISTS "business_profile_id" integer REFERENCES "business_profiles"("id") ON DELETE CASCADE`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "airports_profile_idx" ON "airports" ("business_profile_id")`);
  await db.execute(sql`
    INSERT INTO "airports" ("code", "icao", "name", "city", "country", "timezone", "terminals") VALUES
      ('LLW', 'FWKI', 'Kamuzu International Airport', 'Lilongwe', 'Malawi', 'Africa/Blantyre', '["International","Domestic"]'::jsonb),
      ('BLZ', 'FWCL', 'Chileka International Airport', 'Blantyre', 'Malawi', 'Africa/Blantyre', '["International","Domestic"]'::jsonb),
      ('MZU', 'FWMZ', 'Mzuzu Airport', 'Mzuzu', 'Malawi', 'Africa/Blantyre', '["Domestic"]'::jsonb),
      ('JNB', 'FAOR', 'O. R. Tambo International Airport', 'Johannesburg', 'South Africa', 'Africa/Johannesburg', '["International","Domestic"]'::jsonb),
      ('CPT', 'FACT', 'Cape Town International Airport', 'Cape Town', 'South Africa', 'Africa/Johannesburg', '["International","Domestic"]'::jsonb),
      ('NBO', 'HKJK', 'Jomo Kenyatta International Airport', 'Nairobi', 'Kenya', 'Africa/Nairobi', '["International","Domestic"]'::jsonb),
      ('DAR', 'HTDA', 'Julius Nyerere International Airport', 'Dar es Salaam', 'Tanzania', 'Africa/Dar_es_Salaam', '["International","Domestic"]'::jsonb),
      ('LUN', 'FLKK', 'Kenneth Kaunda International Airport', 'Lusaka', 'Zambia', 'Africa/Lusaka', '["International","Domestic"]'::jsonb),
      ('HRE', 'FVHA', 'Robert Gabriel Mugabe International Airport', 'Harare', 'Zimbabwe', 'Africa/Harare', '["International"]'::jsonb),
      ('EBB', 'HUEN', 'Entebbe International Airport', 'Entebbe', 'Uganda', 'Africa/Kampala', '["International"]'::jsonb),
      ('ADD', 'HAAB', 'Addis Ababa Bole International Airport', 'Addis Ababa', 'Ethiopia', 'Africa/Addis_Ababa', '["International"]'::jsonb),
      ('DXB', 'OMDB', 'Dubai International Airport', 'Dubai', 'United Arab Emirates', 'Asia/Dubai', '["International"]'::jsonb)
    ON CONFLICT ("code") DO NOTHING
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "flight_aircraft" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "registration" varchar(30) NOT NULL,
      "model" varchar(100),
      "display_name" varchar(160),
      "status" varchar(20) DEFAULT 'active' NOT NULL,
      "seats" jsonb DEFAULT '[]'::jsonb NOT NULL,
      "seats_version" integer DEFAULT 1 NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "flight_aircraft_profile_registration_idx" ON "flight_aircraft" ("business_profile_id", "registration")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_aircraft_profile_idx" ON "flight_aircraft" ("business_profile_id")`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "flight_routes" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "route_code" varchar(30),
      "origin_code" varchar(3) NOT NULL REFERENCES "airports"("code") ON DELETE RESTRICT,
      "destination_code" varchar(3) NOT NULL REFERENCES "airports"("code") ON DELETE RESTRICT,
      "duration_minutes" integer NOT NULL,
      "description" text,
      "is_active" boolean DEFAULT true NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_routes_profile_idx" ON "flight_routes" ("business_profile_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_routes_airports_idx" ON "flight_routes" ("origin_code", "destination_code")`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "flight_instances" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "flight_number" varchar(20) NOT NULL,
      "route_id" integer NOT NULL REFERENCES "flight_routes"("id") ON DELETE RESTRICT,
      "aircraft_id" integer REFERENCES "flight_aircraft"("id") ON DELETE SET NULL,
      "origin_code" varchar(3) NOT NULL REFERENCES "airports"("code") ON DELETE RESTRICT,
      "destination_code" varchar(3) NOT NULL REFERENCES "airports"("code") ON DELETE RESTRICT,
      "departure_at" timestamptz NOT NULL,
      "arrival_at" timestamptz NOT NULL,
      "booking_opens_at" timestamptz,
      "booking_closes_at" timestamptz,
      "checkin_opens_at" timestamptz,
      "checkin_closes_at" timestamptz,
      "boarding_opens_at" timestamptz,
      "boarding_closes_at" timestamptz,
      "status" varchar(30) DEFAULT 'draft' NOT NULL,
      "operation_status" varchar(20) DEFAULT 'scheduled' NOT NULL,
      "delay_minutes" integer DEFAULT 0 NOT NULL,
      "disruption_reason" text,
      "image" text,
      "tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
      "publishing_payment_id" integer REFERENCES "payments"("id") ON DELETE SET NULL,
      "published_at" timestamp,
      "paused_at" timestamp,
      "archived_at" timestamp,
      "cancelled_at" timestamptz,
      "rejected_reason" text,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "flight_instances_publishing_payment_idx" ON "flight_instances" ("publishing_payment_id")`);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "flight_instances_number_departure_idx" ON "flight_instances" ("business_profile_id", "flight_number", "departure_at")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_instances_profile_status_idx" ON "flight_instances" ("business_profile_id", "status", "departure_at")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_instances_search_idx" ON "flight_instances" ("origin_code", "destination_code", "departure_at")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_instances_public_idx" ON "flight_instances" ("status", "operation_status", "departure_at")`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "flight_fares" (
      "id" serial PRIMARY KEY,
      "flight_id" integer NOT NULL REFERENCES "flight_instances"("id") ON DELETE CASCADE,
      "cabin_class" varchar(30) NOT NULL,
      "fare_name" varchar(100) NOT NULL,
      "fare_basis" varchar(30) NOT NULL,
      "price" integer NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "seats_allocated" integer NOT NULL,
      "checked_baggage_kg" integer DEFAULT 0 NOT NULL,
      "cabin_baggage_kg" integer DEFAULT 7 NOT NULL,
      "refundable" boolean DEFAULT false NOT NULL,
      "changeable" boolean DEFAULT false NOT NULL,
      "change_fee" integer DEFAULT 0 NOT NULL,
      "seat_selection" boolean DEFAULT true NOT NULL,
      "sales_open_at" timestamptz,
      "sales_close_at" timestamptz,
      "max_passengers_per_booking" integer DEFAULT 9 NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_fares_flight_idx" ON "flight_fares" ("flight_id")`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "flight_bookings" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "flight_id" integer NOT NULL REFERENCES "flight_instances"("id") ON DELETE RESTRICT,
      "fare_id" integer REFERENCES "flight_fares"("id") ON DELETE SET NULL,
      "reference" varchar(64) NOT NULL UNIQUE,
      "payment_id" integer REFERENCES "payments"("id") ON DELETE SET NULL,
      "cabin_class" varchar(30) NOT NULL,
      "contact_name" varchar(255) NOT NULL,
      "contact_email" varchar(255),
      "contact_phone" varchar(50),
      "passenger_count" integer DEFAULT 1 NOT NULL,
      "total_amount" integer DEFAULT 0 NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "commission_rate" numeric(5,2),
      "commission_amount" integer DEFAULT 0 NOT NULL,
      "status" varchar(20) DEFAULT 'confirmed' NOT NULL,
      "created_by_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "booked_at" timestamptz DEFAULT now() NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "flight_bookings_payment_idx" ON "flight_bookings" ("payment_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_bookings_flight_idx" ON "flight_bookings" ("flight_id", "status")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_bookings_profile_idx" ON "flight_bookings" ("business_profile_id", "status", "created_at")`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "flight_passengers" (
      "id" serial PRIMARY KEY,
      "booking_id" integer NOT NULL REFERENCES "flight_bookings"("id") ON DELETE CASCADE,
      "flight_id" integer NOT NULL REFERENCES "flight_instances"("id") ON DELETE RESTRICT,
      "name" varchar(255) NOT NULL,
      "passenger_type" varchar(10) DEFAULT 'adult' NOT NULL,
      "document_type" varchar(30),
      "document_number" varchar(60),
      "seat_number" varchar(10),
      "ticket_number" varchar(64) NOT NULL UNIQUE,
      "boarding_token" varchar(64) NOT NULL UNIQUE,
      "status" varchar(20) DEFAULT 'booked' NOT NULL,
      "checked_in_at" timestamptz,
      "checked_in_by_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "boarded_at" timestamptz,
      "boarded_by_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "flight_passengers_seat_idx" ON "flight_passengers" ("flight_id", "seat_number") WHERE "seat_number" IS NOT NULL`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_passengers_flight_idx" ON "flight_passengers" ("flight_id", "status")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_passengers_booking_idx" ON "flight_passengers" ("booking_id")`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "flight_boarding_scans" (
      "id" serial PRIMARY KEY,
      "flight_id" integer NOT NULL REFERENCES "flight_instances"("id") ON DELETE CASCADE,
      "passenger_id" integer REFERENCES "flight_passengers"("id") ON DELETE SET NULL,
      "token" varchar(255),
      "result" varchar(30) NOT NULL,
      "staff_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "device" varchar(100),
      "scanned_at" timestamptz DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "flight_boarding_scans_flight_idx" ON "flight_boarding_scans" ("flight_id", "scanned_at")`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "scan_events" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "code" varchar(255) NOT NULL,
      "kind" varchar(20) NOT NULL,
      "result" varchar(20) NOT NULL,
      "mode" varchar(20) DEFAULT 'auto' NOT NULL,
      "device" varchar(100),
      "synced" boolean DEFAULT true NOT NULL,
      "occurred_at" timestamptz DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "pos_transactions" (
      "id" serial PRIMARY KEY,
      "agent_profile_id" integer REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "channel_id" integer,
      "occurred_at" timestamptz DEFAULT now() NOT NULL,
      "kind" varchar(20) NOT NULL,
      "reference" varchar(64),
      "amount" integer NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "method" varchar(20) DEFAULT 'cash' NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "till_sessions" (
      "id" serial PRIMARY KEY,
      "agent_profile_id" integer REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "channel_id" integer,
      "opened_at" timestamptz DEFAULT now() NOT NULL,
      "closed_at" timestamptz,
      "opening_float" integer DEFAULT 0 NOT NULL,
      "limit_amount" integer,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "cash_sales" integer,
      "mobile_sales" integer,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "driver_assignments" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL CONSTRAINT "driver_assignments_profile_fk" REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "driver_id" integer NOT NULL REFERENCES "drivers"("id") ON DELETE CASCADE,
      "vehicle_id" integer REFERENCES "vehicles"("id") ON DELETE SET NULL,
      "schedule_id" integer REFERENCES "schedules"("id") ON DELETE SET NULL,
      "status" varchar(20) DEFAULT 'upcoming' NOT NULL,
      "passenger_count" integer DEFAULT 0 NOT NULL,
      "parcel_count" integer DEFAULT 0 NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "compliance_documents" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL CONSTRAINT "compliance_documents_profile_fk" REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "subject" varchar(255) NOT NULL,
      "kind" varchar(255) NOT NULL,
      "expires_at" date NOT NULL,
      "document_url" text,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "settlements" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "period_start" date NOT NULL,
      "period_end" date NOT NULL,
      "gross_amount" integer DEFAULT 0 NOT NULL,
      "commission_amount" integer DEFAULT 0 NOT NULL,
      "net_amount" integer DEFAULT 0 NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "status" varchar(20) DEFAULT 'pending' NOT NULL,
      "paid_at" timestamptz,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "commission_rules" (
      "id" serial PRIMARY KEY,
      "service" varchar(20) NOT NULL UNIQUE,
      "rate" numeric(4,2) NOT NULL,
      "effective_from" timestamptz DEFAULT now() NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "reconciliation_flags" (
      "id" serial PRIMARY KEY,
      "gateway_ref" varchar(100) NOT NULL UNIQUE,
      "amount" integer DEFAULT 0 NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "issue" text,
      "status" varchar(30) DEFAULT 'needs-review' NOT NULL,
      "detected_at" timestamptz DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "kyc_reviews" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL UNIQUE REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "submitted_at" timestamptz DEFAULT now() NOT NULL,
      "risk_tier" varchar(10) DEFAULT 'low' NOT NULL,
      "status" varchar(20) DEFAULT 'pending' NOT NULL,
      "reviewer_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "decided_at" timestamptz,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "permissions" (
      "id" serial PRIMARY KEY,
      "key" varchar(64) NOT NULL UNIQUE,
      "created_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "platform_roles" (
      "id" serial PRIMARY KEY,
      "name" varchar(100) NOT NULL UNIQUE,
      "scope" varchar(20) DEFAULT 'platform' NOT NULL,
      "tabs" jsonb,
      "created_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`ALTER TABLE "platform_roles" ADD COLUMN IF NOT EXISTS "tabs" jsonb`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "platform_role_permissions" (
      "id" serial PRIMARY KEY,
      "role_id" integer NOT NULL REFERENCES "platform_roles"("id") ON DELETE CASCADE,
      "permission_id" integer NOT NULL REFERENCES "permissions"("id") ON DELETE CASCADE,
      CONSTRAINT "platform_role_permissions_role_permission_unique" UNIQUE ("role_id", "permission_id")
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "user_platform_roles" (
      "id" serial PRIMARY KEY,
      "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "role_id" integer NOT NULL REFERENCES "platform_roles"("id") ON DELETE CASCADE,
      CONSTRAINT "user_platform_roles_user_role_unique" UNIQUE ("user_id", "role_id")
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "platform_audit_log" (
      "id" serial PRIMARY KEY,
      "actor" varchar(255) NOT NULL,
      "action" text NOT NULL,
      "target" text,
      "occurred_at" timestamptz DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "support_cases" (
      "id" serial PRIMARY KEY,
      "reference" varchar(64),
      "customer_name" varchar(255) NOT NULL,
      "subject" text NOT NULL,
      "kind" varchar(20) DEFAULT 'bus' NOT NULL,
      "status" varchar(20) DEFAULT 'open' NOT NULL,
      "opened_at" timestamptz DEFAULT now() NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  // Ticket purchases: link a booking to the payment/ticket type that created it (mirrors 0008)
  await db.execute(sql`
    ALTER TABLE "bookings"
      ADD COLUMN IF NOT EXISTS "payment_id" integer UNIQUE REFERENCES "payments"("id") ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS "ticket_type_id" integer REFERENCES "ticket_types"("id") ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS "quantity" integer DEFAULT 1 NOT NULL
  `);

  // New columns on existing tables
  await db.execute(sql`
    ALTER TABLE "events"
      ADD COLUMN IF NOT EXISTS "venue" varchar(255),
      ADD COLUMN IF NOT EXISTS "city" varchar(100),
      ADD COLUMN IF NOT EXISTS "country_code" varchar(2)
  `);
  await db.execute(sql`
    ALTER TABLE "business_profiles"
      ADD COLUMN IF NOT EXISTS "commission_rate" numeric(5,2),
      ADD COLUMN IF NOT EXISTS "account_status" varchar(20) DEFAULT 'active' NOT NULL
  `);

  // Commission tier per event and the organiser's payout account (mirrors 0010)
  await db.execute(sql`ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "tier" varchar(10) DEFAULT 'standard' NOT NULL`);
  // Drafts are saved before the publishing fee is paid, so payment_id may be null.
  await db.execute(sql`ALTER TABLE "events" ALTER COLUMN "payment_id" DROP NOT NULL`);
  await db.execute(sql`
    ALTER TABLE "business_profiles"
      ADD COLUMN IF NOT EXISTS "payout_method" varchar(10),
      ADD COLUMN IF NOT EXISTS "payout_account_name" varchar(255),
      ADD COLUMN IF NOT EXISTS "payout_account_number" varchar(50),
      ADD COLUMN IF NOT EXISTS "payout_bank_uuid" varchar(100)
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "payouts" (
      "id" serial PRIMARY KEY,
      "payment_id" integer NOT NULL UNIQUE REFERENCES "payments"("id") ON DELETE RESTRICT,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "event_id" integer,
      "tier" varchar(10) NOT NULL,
      "gross_amount" integer NOT NULL,
      "commission_rate" numeric(5,2) NOT NULL,
      "commission_amount" integer NOT NULL,
      "net_amount" integer NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "status" varchar(20) DEFAULT 'pending' NOT NULL,
      "charge_id" varchar(100) NOT NULL UNIQUE,
      "attempts" integer DEFAULT 0 NOT NULL,
      "last_error" text,
      "sent_at" timestamp,
      "paid_email_at" timestamp,
      "details_email_at" timestamp,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    ALTER TABLE "payouts"
      ADD COLUMN IF NOT EXISTS "paid_email_at" timestamp,
      ADD COLUMN IF NOT EXISTS "details_email_at" timestamp
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "refunds" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "booking_id" integer REFERENCES "bus_bookings"("id") ON DELETE SET NULL,
      "reference" varchar(64) NOT NULL,
      "amount" integer NOT NULL DEFAULT 0,
      "currency" varchar(3) NOT NULL DEFAULT 'MWK',
      "status" varchar(20) NOT NULL DEFAULT 'pending',
      "reason" text,
      "requested_at" timestamptz DEFAULT now() NOT NULL,
      "paid_at" timestamptz,
      "created_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`ALTER TABLE "events" ALTER COLUMN "payment_id" DROP NOT NULL`).catch(() => undefined);

  // The business's own PayChangu merchant account, set in Settings (mirrors 0013).
  await db.execute(sql`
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
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "business_documents" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "doc_type" varchar(60) NOT NULL,
      "title" varchar(255) NOT NULL,
      "file_name" varchar(255),
      "mime_type" varchar(100) NOT NULL,
      "size_bytes" integer DEFAULT 0 NOT NULL,
      "data_url" text NOT NULL,
      "status" varchar(20) DEFAULT 'pending' NOT NULL,
      "uploaded_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  // Commission the business owes the platform after collecting sales in its own account.
  await db.execute(sql`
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
    )
  `);

  await db.execute(sql`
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
    )
  `);

  // Reference data
  await db.execute(sql`
    INSERT INTO "countries" ("code", "name", "currency", "flag", "live") VALUES
      ('MW', 'Malawi', 'MWK', 'MW', true),
      ('ZM', 'Zambia', 'ZMW', 'ZM', true),
      ('ZW', 'Zimbabwe', 'USD', 'ZW', true),
      ('MZ', 'Mozambique', 'MZN', 'MZ', false),
      ('TZ', 'Tanzania', 'TZS', 'TZ', false),
      ('ZA', 'South Africa', 'ZAR', 'ZA', false),
      ('BW', 'Botswana', 'BWP', 'BW', false),
      ('NA', 'Namibia', 'NAD', 'NA', false)
    ON CONFLICT ("code") DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO "permissions" ("key") VALUES
      ('manage-commission'), ('review-kyc'), ('manage-roles'), ('view-bookings'),
      ('process-bookings'), ('view-finance'), ('dispatch'), ('validate-tickets'),
      ('sell-at-pos'), ('support-actions')
    ON CONFLICT ("key") DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO "commission_rules" ("service", "rate") VALUES
      ('bus', 10), ('events', 8), ('parcels', 12), ('agent', 2), ('gateway', 2.5)
    ON CONFLICT ("service") DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO "platform_roles" ("name", "scope") VALUES ('Super Admin', 'platform')
    ON CONFLICT ("name") DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO "platform_role_permissions" ("role_id", "permission_id")
    SELECT r.id, p.id FROM "platform_roles" r CROSS JOIN "permissions" p
    WHERE r.name = 'Super Admin'
    ON CONFLICT DO NOTHING
  `);

  // Ticket buyers confirm their email with a code before they can pay (see lib/email-verify.ts).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "email_verifications" (
      "id" serial PRIMARY KEY,
      "email" varchar(255) NOT NULL,
      "token" varchar(255) NOT NULL UNIQUE,
      "code_hash" varchar(255) NOT NULL,
      "attempts" integer NOT NULL DEFAULT 0,
      "expires_at" timestamp NOT NULL,
      "consumed_at" timestamp,
      "created_at" timestamp NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "email_verifications_email_idx" ON "email_verifications" ("email")`);

  // PayChangu is the only payment provider; new rows default to it (existing rows keep their provider).
  await db.execute(sql`ALTER TABLE "payments" ALTER COLUMN "provider" SET DEFAULT 'paychangu'`);

  /* ── Admin management tables (customers, gateways, retail channels, disputes, settings) ── */
  await db.execute(sql`
    ALTER TABLE "pos_transactions"
      ADD COLUMN IF NOT EXISTS "channel_id" integer,
      ALTER COLUMN "agent_profile_id" DROP NOT NULL
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "pos_transactions_channel_idx" ON "pos_transactions" ("channel_id")`);
  await db.execute(sql`
    ALTER TABLE "till_sessions"
      ADD COLUMN IF NOT EXISTS "channel_id" integer,
      ALTER COLUMN "agent_profile_id" DROP NOT NULL
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "till_sessions_channel_idx" ON "till_sessions" ("channel_id")`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "customers" (
      "id" serial PRIMARY KEY,
      "user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "name" varchar(255) NOT NULL,
      "phone" varchar(50),
      "email" varchar(255),
      "country" varchar(100),
      "status" varchar(20) DEFAULT 'active' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "customers_user_idx" ON "customers" ("user_id")`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "payment_gateways" (
      "id" serial PRIMARY KEY,
      "name" varchar(100) NOT NULL UNIQUE,
      "provider" varchar(50) DEFAULT 'paychangu' NOT NULL,
      "countries" jsonb DEFAULT '[]'::jsonb,
      "status" varchar(20) DEFAULT 'active' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "retail_channels" (
      "id" serial PRIMARY KEY,
      "name" varchar(255) NOT NULL,
      "kind" varchar(20) DEFAULT 'retailer' NOT NULL,
      "business_profile_id" integer REFERENCES "business_profiles"("id") ON DELETE SET NULL,
      "location" varchar(255),
      "city" varchar(100),
      "phone" varchar(50),
      "status" varchar(20) DEFAULT 'active' NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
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
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "agents_channel_idx" ON "agents" ("channel_id")`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "agent_funds" (
      "id" serial PRIMARY KEY,
      "agent_id" integer NOT NULL REFERENCES "agents"("id") ON DELETE CASCADE,
      "amount" integer NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "note" text,
      "reference" varchar(64) NOT NULL UNIQUE,
      "recorded_by" varchar(255),
      "created_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "agent_funds_agent_idx" ON "agent_funds" ("agent_id")`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "disputes" (
      "id" serial PRIMARY KEY,
      "reference" varchar(64) NOT NULL UNIQUE,
      "customer_name" varchar(255) NOT NULL,
      "business_profile_id" integer REFERENCES "business_profiles"("id") ON DELETE SET NULL,
      "booking_ref" varchar(64),
      "subject" varchar(255),
      "amount" integer DEFAULT 0 NOT NULL,
      "currency" varchar(3) DEFAULT 'MWK' NOT NULL,
      "status" varchar(20) DEFAULT 'open' NOT NULL,
      "note" text,
      "resolved_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "resolved_at" timestamp,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`ALTER TABLE "kyc_reviews" ADD COLUMN IF NOT EXISTS "note" text`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "platform_settings" (
      "id" integer PRIMARY KEY DEFAULT 1,
      "platform_name" varchar(255) DEFAULT 'Lumticket' NOT NULL,
      "support_phone" varchar(50),
      "support_email" varchar(255),
      "default_commission" numeric(5, 2) DEFAULT 7.00 NOT NULL,
      "require_provider_verification" boolean DEFAULT true NOT NULL,
      "allow_guest_checkout" boolean DEFAULT true NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "platform_invitations" (
      "id" serial PRIMARY KEY,
      "email" varchar(255) NOT NULL,
      "role_id" integer REFERENCES "platform_roles"("id") ON DELETE SET NULL,
      "token" varchar(255) NOT NULL UNIQUE,
      "status" varchar(20) DEFAULT 'pending' NOT NULL,
      "invited_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "expires_at" timestamp NOT NULL,
      "accepted_at" timestamp,
      "created_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  // Default settings row and payment gateway (idempotent).
  await db.execute(sql`
    INSERT INTO "platform_settings" ("id", "platform_name") VALUES (1, 'Lumticket')
    ON CONFLICT ("id") DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO "payment_gateways" ("name", "provider", "countries", "status")
    VALUES ('PayChangu', 'paychangu', '["Malawi"]'::jsonb, 'active')
    ON CONFLICT ("name") DO NOTHING
  `);

  // Admin console permissions and default staff roles for the Roles screen.
  await db.execute(sql`
    INSERT INTO "permissions" ("key") VALUES
      ('manage-customers'), ('manage-providers'), ('manage-settings')
    ON CONFLICT ("key") DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO "platform_roles" ("name", "scope") VALUES
      ('Finance', 'platform'), ('Support', 'platform'), ('Verifier', 'platform')
    ON CONFLICT ("name") DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO "platform_role_permissions" ("role_id", "permission_id")
    SELECT r.id, p.id FROM "platform_roles" r CROSS JOIN "permissions" p
    WHERE r.name = 'Super Admin'
    ON CONFLICT DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO "platform_role_permissions" ("role_id", "permission_id")
    SELECT r.id, p.id FROM "platform_roles" r JOIN "permissions" p ON p.key = ANY(ARRAY[
      CASE r.name WHEN 'Finance' THEN 'manage-commission'
                  WHEN 'Support' THEN 'manage-customers'
                  WHEN 'Verifier' THEN 'manage-providers'
      END
    ])
    WHERE r.name IN ('Finance', 'Support', 'Verifier')
    ON CONFLICT DO NOTHING
  `);
  await db.execute(sql`
    INSERT INTO "platform_role_permissions" ("role_id", "permission_id")
    SELECT r.id, p.id FROM "platform_roles" r JOIN "permissions" p ON p.key = ANY(ARRAY[
      CASE r.name WHEN 'Finance' THEN 'view-finance'
                  WHEN 'Support' THEN 'support-actions'
                  WHEN 'Verifier' THEN 'review-kyc'
      END
    ])
    WHERE r.name IN ('Finance', 'Support', 'Verifier')
    ON CONFLICT DO NOTHING
  `);

  // Admins now live in admin_lumticket, so sessions must not require a users.id FK.
  await db.execute(sql`ALTER TABLE "sessions" DROP CONSTRAINT IF EXISTS "sessions_user_id_users_id_fk"`).catch(() => undefined);

  // Platform administrators live in their own table, separate from business users.
  await db.execute(sql`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM "admin_lumticket" WHERE id >= 1000000) THEN UPDATE "admin_lumticket" SET id = 1000000 + id WHERE id < 1000000; END IF; END $$`).catch(() => undefined);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "admin_lumticket" (
      "id" serial PRIMARY KEY,
      "email" varchar(255) NOT NULL UNIQUE,
      "password" text,
      "name" varchar(255),
      "role_id" integer REFERENCES "platform_roles" ("id") ON DELETE SET NULL,
      "two_factor_enabled" boolean DEFAULT false NOT NULL,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`ALTER SEQUENCE IF EXISTS "admin_lumticket_id_seq" RESTART WITH 10000000`).catch(() => undefined);

  // Seed the first platform administrators (idempotent).
  await db.execute(sql`
    INSERT INTO "admin_lumticket" ("id", "email", "password", "name", "two_factor_enabled")
    VALUES (1000001, 'preciousnamondwe@gmail.com', '$2b$12$id5HFLDOcR/QX4e1gh9z6eQiZBhiOAdYFUd4LfcGhpox4h3jbfo3y', 'Admin', false),
           (1000002, 'preciousnamondwe8@gmail.com', '$2b$12$id5HFLDOcR/QX4e1gh9z6eQiZBhiOAdYFUd4LfcGhpox4h3jbfo3y', 'Admin', false),
           (1000003, 'admin@gmail.com', '$2b$12$id5HFLDOcR/QX4e1gh9z6eQiZBhiOAdYFUd4LfcGhpox4h3jbfo3y', 'Admin', false)
    ON CONFLICT ("email") DO NOTHING
  `);
  await db.execute(sql`
    UPDATE "admin_lumticket" a
    SET "role_id" = r.id
    FROM "platform_roles" r
    WHERE r.name = 'Super Admin' AND a.role_id IS NULL
  `);
}
