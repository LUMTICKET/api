import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

/**
 * Idempotent bootstrap for the transport upgrade: extra columns on the existing
 * operational tables, plus the Operations and Intelligence tables. Safe to call on every
 * request; the work runs once per server process.
 */
let ensurePromise: Promise<void> | null = null;

export function ensureTransportSchema(): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = runEnsure().catch((err) => {
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}

async function runEnsure() {
  /* Fleet: make, model, terminal, seat layout and document dates. */
  const vehicleColumns: [string, string][] = [
    ["make", "varchar(100)"],
    ["model", "varchar(100)"],
    ["year", "integer"],
    ["terminal", "varchar(255)"],
    ["seat_template_id", "integer"],
    ["insurance_expiry", "date"],
    ["registration_expiry", "date"],
    ["photo_url", "text"],
    ["notes", "text"],
  ];
  for (const [name, type] of vehicleColumns) {
    await db.execute(sql.raw(`ALTER TABLE "vehicles" ADD COLUMN IF NOT EXISTS "${name}" ${type}`));
  }

  /* Routes: departure time, duration, operating days, stops. */
  await db.execute(sql.raw(`ALTER TABLE "bus_routes" ADD COLUMN IF NOT EXISTS "name" varchar(255)`));
  await db.execute(sql.raw(`ALTER TABLE "bus_routes" ADD COLUMN IF NOT EXISTS "departure_time" varchar(5) DEFAULT '07:00' NOT NULL`));
  await db.execute(sql.raw(`ALTER TABLE "bus_routes" ADD COLUMN IF NOT EXISTS "duration_minutes" integer DEFAULT 0 NOT NULL`));
  await db.execute(sql.raw(`ALTER TABLE "bus_routes" ADD COLUMN IF NOT EXISTS "operating_days" jsonb DEFAULT '[]'::jsonb`));
  await db.execute(sql.raw(`ALTER TABLE "bus_routes" ADD COLUMN IF NOT EXISTS "stops" jsonb DEFAULT '[]'::jsonb`));
  await db.execute(sql.raw(`ALTER TABLE "bus_routes" ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true NOT NULL`));

  /* Schedules: recurrence, price, seat layout. */
  await db.execute(sql.raw(`ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "recurrence" varchar(10) DEFAULT 'once' NOT NULL`));
  await db.execute(sql.raw(`ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "operating_days" jsonb DEFAULT '[]'::jsonb`));
  await db.execute(sql.raw(`ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "duration_minutes" integer DEFAULT 0 NOT NULL`));
  await db.execute(sql.raw(`ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "price" integer DEFAULT 0 NOT NULL`));
  await db.execute(sql.raw(`ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "seat_template_id" integer`));
  await db.execute(sql.raw(`ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "image" text`));

  /* Bookings: payment state, holds, passengers and notes. */
  await db.execute(sql.raw(`ALTER TABLE "bus_bookings" ADD COLUMN IF NOT EXISTS "payment_status" varchar(20) DEFAULT 'paid' NOT NULL`));
  await db.execute(sql.raw(`ALTER TABLE "bus_bookings" ADD COLUMN IF NOT EXISTS "payment_method" varchar(30)`));
  await db.execute(sql.raw(`ALTER TABLE "bus_bookings" ADD COLUMN IF NOT EXISTS "contact_phone" varchar(50)`));
  await db.execute(sql.raw(`ALTER TABLE "bus_bookings" ADD COLUMN IF NOT EXISTS "passengers" jsonb DEFAULT '[]'::jsonb`));
  await db.execute(sql.raw(`ALTER TABLE "bus_bookings" ADD COLUMN IF NOT EXISTS "hold_expires_at" timestamptz`));
  await db.execute(sql.raw(`ALTER TABLE "bus_bookings" ADD COLUMN IF NOT EXISTS "refund_amount" integer DEFAULT 0 NOT NULL`));
  await db.execute(sql.raw(`ALTER TABLE "bus_bookings" ADD COLUMN IF NOT EXISTS "notes" text`));

  /* Crew: conductor role and licence details share the drivers table. */
  await db.execute(sql.raw(`ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "role" varchar(20) DEFAULT 'driver' NOT NULL`));
  await db.execute(sql.raw(`ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "licence_number" varchar(100)`));
  await db.execute(sql.raw(`ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "licence_expiry" date`));
  await db.execute(sql.raw(`ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "terminal" varchar(255)`));
  await db.execute(sql.raw(`ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "notes" text`));

  /* New Transport core tables. */
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "seat_templates" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "name" varchar(255) NOT NULL,
      "rows" integer NOT NULL DEFAULT 0,
      "columns" integer NOT NULL DEFAULT 0,
      "aisle_after" integer NOT NULL DEFAULT 0,
      "seats" jsonb DEFAULT '[]'::jsonb,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "terminals" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "name" varchar(255) NOT NULL,
      "city" varchar(255) NOT NULL,
      "address" varchar(255),
      "phone" varchar(50),
      "status" varchar(20) NOT NULL DEFAULT 'active',
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  /* Operations tables. */
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "trip_operations" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "schedule_id" integer NOT NULL UNIQUE REFERENCES "schedules"("id") ON DELETE CASCADE,
      "status" varchar(20) NOT NULL DEFAULT 'scheduled',
      "boarding_opened_at" timestamptz,
      "boarding_closed_at" timestamptz,
      "actual_departure_at" timestamptz,
      "actual_arrival_at" timestamptz,
      "delay_minutes" integer,
      "incidents" jsonb DEFAULT '[]'::jsonb,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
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

  /* Intelligence tables. */
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "maintenance_records" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "vehicle_id" integer NOT NULL REFERENCES "vehicles"("id") ON DELETE CASCADE,
      "kind" varchar(20) NOT NULL DEFAULT 'service',
      "odometer" integer,
      "cost" integer NOT NULL DEFAULT 0,
      "currency" varchar(3) NOT NULL DEFAULT 'MWK',
      "note" text,
      "performed_at" date NOT NULL,
      "next_service_at" date,
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "notifications" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "kind" varchar(40) NOT NULL DEFAULT 'general',
      "title" varchar(255) NOT NULL,
      "body" text NOT NULL,
      "severity" varchar(20) NOT NULL DEFAULT 'info',
      "link" varchar(255),
      "read_at" timestamptz,
      "created_at" timestamp DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "role_assignments" (
      "id" serial PRIMARY KEY,
      "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
      "user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
      "name" varchar(255) NOT NULL,
      "email" varchar(255),
      "role" varchar(30) NOT NULL DEFAULT 'dispatcher',
      "permissions" jsonb DEFAULT '[]'::jsonb,
      "status" varchar(20) NOT NULL DEFAULT 'active',
      "created_at" timestamp DEFAULT now() NOT NULL,
      "updated_at" timestamp DEFAULT now() NOT NULL
    )
  `);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS "seat_templates_profile_idx" ON "seat_templates" ("business_profile_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "terminals_profile_idx" ON "terminals" ("business_profile_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "trip_operations_profile_idx" ON "trip_operations" ("business_profile_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "refunds_profile_idx" ON "refunds" ("business_profile_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "maintenance_profile_idx" ON "maintenance_records" ("business_profile_id")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "notifications_profile_idx" ON "notifications" ("business_profile_id")`);
  await db.execute(sql`ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "dedupe_key" varchar(255)`);
  await db.execute(sql`ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "dismissed_at" timestamptz`);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "notifications_dedupe_idx" ON "notifications" ("business_profile_id", "dedupe_key")`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "role_assignments_profile_idx" ON "role_assignments" ("business_profile_id")`);
}
