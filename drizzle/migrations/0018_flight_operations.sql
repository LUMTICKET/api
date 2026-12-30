-- Flight operations (Phase 2): airports, aircraft seat maps, routes, dated flights, cabin fares,
-- bookings, passengers/e-tickets, and boarding scans.
-- Payment rules mirror parcel services: flights publish only after a platform publishing-fee
-- payment is verified and atomically claimed; customer fares are collected into the operator's
-- own verified PayChangu merchant account and commission is recorded on the operator's
-- settlement invoice by the shared commission/payout architecture.
--
-- Apply with:
--   psql "$DATABASE_URL" -f drizzle/migrations/0018_flight_operations.sql
-- Fresh databases can also use `npm run db:push` (drizzle/schema.ts is the source of truth).
-- Existing generic events with category = 'flight' are left untouched.

CREATE TABLE IF NOT EXISTS "airports" (
  "code" varchar(3) PRIMARY KEY,
  "icao" varchar(4),
  "name" varchar(255) NOT NULL,
  "city" varchar(120) NOT NULL,
  "country" varchar(120) NOT NULL,
  "timezone" varchar(64) NOT NULL,
  "terminals" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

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
ON CONFLICT ("code") DO NOTHING;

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
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "flight_aircraft_status_check" CHECK ("status" IN ('active', 'inactive')),
  CONSTRAINT "flight_aircraft_seats_version_check" CHECK ("seats_version" >= 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS "flight_aircraft_profile_registration_idx" ON "flight_aircraft" ("business_profile_id", "registration");
CREATE INDEX IF NOT EXISTS "flight_aircraft_profile_idx" ON "flight_aircraft" ("business_profile_id");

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
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "flight_routes_airports_differ_check" CHECK ("origin_code" <> "destination_code"),
  CONSTRAINT "flight_routes_duration_check" CHECK ("duration_minutes" > 0)
);
CREATE INDEX IF NOT EXISTS "flight_routes_profile_idx" ON "flight_routes" ("business_profile_id");
CREATE INDEX IF NOT EXISTS "flight_routes_airports_idx" ON "flight_routes" ("origin_code", "destination_code");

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
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "flight_instances_status_check" CHECK ("status" IN ('draft', 'pending_payment', 'ready_to_publish', 'published', 'paused', 'rejected', 'expired', 'archived')),
  CONSTRAINT "flight_instances_operation_status_check" CHECK ("operation_status" IN ('scheduled', 'delayed', 'cancelled', 'boarding', 'departed', 'arrived', 'completed')),
  CONSTRAINT "flight_instances_arrival_check" CHECK ("arrival_at" > "departure_at"),
  CONSTRAINT "flight_instances_delay_check" CHECK ("delay_minutes" >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS "flight_instances_publishing_payment_idx" ON "flight_instances" ("publishing_payment_id");
CREATE UNIQUE INDEX IF NOT EXISTS "flight_instances_number_departure_idx" ON "flight_instances" ("business_profile_id", "flight_number", "departure_at");
CREATE INDEX IF NOT EXISTS "flight_instances_profile_status_idx" ON "flight_instances" ("business_profile_id", "status", "departure_at");
CREATE INDEX IF NOT EXISTS "flight_instances_search_idx" ON "flight_instances" ("origin_code", "destination_code", "departure_at");
CREATE INDEX IF NOT EXISTS "flight_instances_public_idx" ON "flight_instances" ("status", "operation_status", "departure_at");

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
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "flight_fares_price_check" CHECK ("price" > 0),
  CONSTRAINT "flight_fares_seats_check" CHECK ("seats_allocated" > 0),
  CONSTRAINT "flight_fares_currency_check" CHECK ("currency" = 'MWK'),
  CONSTRAINT "flight_fares_passengers_check" CHECK ("max_passengers_per_booking" >= 1 AND "max_passengers_per_booking" <= 20),
  CONSTRAINT "flight_fares_baggage_check" CHECK ("checked_baggage_kg" >= 0 AND "cabin_baggage_kg" >= 0 AND "change_fee" >= 0),
  CONSTRAINT "flight_fares_cabin_check" CHECK ("cabin_class" IN ('economy', 'premium_economy', 'business', 'first'))
);
CREATE INDEX IF NOT EXISTS "flight_fares_flight_idx" ON "flight_fares" ("flight_id");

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
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "flight_bookings_status_check" CHECK ("status" IN ('confirmed', 'cancelled', 'refunded', 'completed')),
  CONSTRAINT "flight_bookings_amount_check" CHECK ("total_amount" >= 0),
  CONSTRAINT "flight_bookings_passengers_check" CHECK ("passenger_count" >= 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS "flight_bookings_payment_idx" ON "flight_bookings" ("payment_id");
CREATE INDEX IF NOT EXISTS "flight_bookings_flight_idx" ON "flight_bookings" ("flight_id", "status");
CREATE INDEX IF NOT EXISTS "flight_bookings_profile_idx" ON "flight_bookings" ("business_profile_id", "status", "created_at");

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
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "flight_passengers_status_check" CHECK ("status" IN ('booked', 'checked_in', 'boarded', 'cancelled', 'refunded')),
  CONSTRAINT "flight_passengers_type_check" CHECK ("passenger_type" IN ('adult', 'child', 'infant'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "flight_passengers_seat_idx" ON "flight_passengers" ("flight_id", "seat_number") WHERE "seat_number" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "flight_passengers_flight_idx" ON "flight_passengers" ("flight_id", "status");
CREATE INDEX IF NOT EXISTS "flight_passengers_booking_idx" ON "flight_passengers" ("booking_id");

CREATE TABLE IF NOT EXISTS "flight_boarding_scans" (
  "id" serial PRIMARY KEY,
  "flight_id" integer NOT NULL REFERENCES "flight_instances"("id") ON DELETE CASCADE,
  "passenger_id" integer REFERENCES "flight_passengers"("id") ON DELETE SET NULL,
  "token" varchar(255),
  "result" varchar(30) NOT NULL,
  "staff_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "device" varchar(100),
  "scanned_at" timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "flight_boarding_scans_flight_idx" ON "flight_boarding_scans" ("flight_id", "scanned_at");
