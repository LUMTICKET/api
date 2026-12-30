import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { ensureTransportSchema } from "@/lib/ensure-transport";

interface TripIncident {
  kind?: string;
  minutes?: number;
  note?: string;
}

function statusLabel(status: string) {
  switch (status) {
    case "cancelled":
      return "Cancelled";
    case "completed":
      return "Completed";
    case "draft":
      return "Pending";
    default:
      return "Active";
  }
}

function readIncidents(value: unknown): TripIncident[] {
  if (Array.isArray(value)) return value as TripIncident[];
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as TripIncident[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function changeLabel(status: string, incidents: TripIncident[]): string {
  if (status === "cancelled") return "Departure cancelled";
  const latest = incidents[incidents.length - 1];
  if (!latest) return "None";
  if (latest.note) return latest.note;
  if (latest.kind === "delay") return latest.minutes ? `Delayed ${latest.minutes} min` : "Delayed";
  if (latest.kind) return latest.kind.charAt(0).toUpperCase() + latest.kind.slice(1);
  return "None";
}

/**
 * Provider schedules (admin Provider schedules screen): a read-only view of
 * provider departures with the latest change from trip operations.
 * GET /api/admin/schedules
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    await ensureTransportSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      departure_at: string | Date;
      status: string;
      price: number;
      seats_total: number;
      seats_sold: number;
      service: string;
      provider: string;
      incidents: unknown;
    }>(sql`
      SELECT s."id", s."departure_at", s."status", s."price", s."seats_total", s."seats_sold",
        COALESCE(br."origin" || ' → ' || br."destination", br."name", 'Service') AS service,
        bp."business_name" AS provider,
        (SELECT ti."incidents" FROM "trip_operations" ti WHERE ti."schedule_id" = s."id" LIMIT 1) AS incidents
      FROM "schedules" s
      JOIN "bus_routes" br ON br."id" = s."route_id"
      JOIN "business_profiles" bp ON bp."id" = s."business_profile_id"
      ORDER BY s."departure_at" ASC
      LIMIT 300
    `);

    const flights = await db.execute<{
      id: number;
      departure_at: string | Date;
      status: string;
      operation_status: string;
      delay_minutes: number;
      disruption_reason: string | null;
      price: number;
      seats_total: number;
      seats_sold: number;
      service: string;
      provider: string;
    }>(sql`
      SELECT f."id", f."departure_at", f."status", f."operation_status", f."delay_minutes", f."disruption_reason",
        COALESCE((SELECT MIN(ff."price") FROM "flight_fares" ff WHERE ff."flight_id" = f."id"), 0)::int AS price,
        COALESCE((SELECT SUM(ff."seats_allocated") FROM "flight_fares" ff WHERE ff."flight_id" = f."id"), 0)::int AS seats_total,
        (SELECT COUNT(*) FROM "flight_passengers" fp WHERE fp."flight_id" = f."id"
          AND fp."status" IN ('booked', 'checked_in', 'boarded'))::int AS seats_sold,
        f."flight_number" || ' · ' || f."origin_code" || ' → ' || f."destination_code" AS service,
        bp."business_name" AS provider
      FROM "flight_instances" f
      JOIN "business_profiles" bp ON bp."id" = f."business_profile_id"
      ORDER BY f."departure_at" ASC
      LIMIT 300
    `);

    const flightRows = flights.map((f) => {
      const operation = f.operation_status;
      const state =
        operation === "cancelled" ? "cancelled" : operation === "completed" ? "completed" : f.status;
      return {
        id: `flight-${f.id}`,
        kind: "flight",
        provider: f.provider,
        service: f.service,
        nextDate: f.departure_at,
        change:
          operation === "cancelled"
            ? (f.disruption_reason ?? "Departure cancelled")
            : f.delay_minutes
              ? `Delayed ${f.delay_minutes} min`
              : "None",
        status: statusLabel(state === "pending_payment" || state === "ready_to_publish" ? "draft" : state),
        rawStatus: state,
        price: f.price,
        seatsTotal: f.seats_total,
        seatsSold: f.seats_sold,
      };
    });

    const busRows = rows.map((r) => {
        const incidents = readIncidents(r.incidents);
        return {
          id: r.id,
          kind: "bus",
          provider: r.provider,
          service: r.service,
          nextDate: r.departure_at,
          change: changeLabel(r.status, incidents),
          status: statusLabel(r.status),
          rawStatus: r.status,
          price: r.price,
          seatsTotal: r.seats_total,
          seatsSold: r.seats_sold,
        };
    });

    return NextResponse.json({
      schedules: [...busRows, ...flightRows].sort(
        (a, b) => new Date(a.nextDate).getTime() - new Date(b.nextDate).getTime(),
      ),
    });
  } catch (err) {
    console.error("Admin list schedules error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
