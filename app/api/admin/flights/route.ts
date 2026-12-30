import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

/**
 * Platform staff flight oversight (mirrors admin Provider schedules for buses).
 * GET /api/admin/flights
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      flight_number: string;
      provider: string;
      origin_code: string;
      destination_code: string;
      departure_at: string | Date;
      arrival_at: string | Date;
      status: string;
      operation_status: string;
      seats_total: number;
      seats_sold: number;
      checked_in: number;
      boarded: number;
      aircraft: string | null;
    }>(sql`
      SELECT fi."id", fi."flight_number", bp."business_name" AS provider,
        fi."origin_code", fi."destination_code", fi."departure_at", fi."arrival_at",
        fi."status", fi."operation_status",
        (SELECT COALESCE(SUM(ff."seats_allocated"), 0)::int FROM "flight_fares" ff WHERE ff."flight_id" = fi."id") AS seats_total,
        (SELECT COUNT(*)::int FROM "flight_passengers" fp WHERE fp."flight_id" = fi."id" AND fp."status" IN ('booked', 'checked_in', 'boarded')) AS seats_sold,
        (SELECT COUNT(*)::int FROM "flight_passengers" fp WHERE fp."flight_id" = fi."id" AND fp."status" = 'checked_in') AS checked_in,
        (SELECT COUNT(*)::int FROM "flight_passengers" fp WHERE fp."flight_id" = fi."id" AND fp."status" = 'boarded') AS boarded,
        (SELECT fa."registration" FROM "flight_aircraft" fa WHERE fa."id" = fi."aircraft_id") AS aircraft
      FROM "flight_instances" fi
      JOIN "business_profiles" bp ON bp."id" = fi."business_profile_id"
      ORDER BY fi."departure_at" DESC
      LIMIT 300
    `);

    return NextResponse.json({
      flights: rows.map((row) => ({
        id: row.id,
        flightNumber: row.flight_number,
        provider: row.provider,
        route: `${row.origin_code} → ${row.destination_code}`,
        originCode: row.origin_code,
        destinationCode: row.destination_code,
        departureAt: row.departure_at,
        arrivalAt: row.arrival_at,
        status: row.status,
        operationStatus: row.operation_status,
        aircraft: row.aircraft,
        seatsTotal: row.seats_total,
        seatsSold: row.seats_sold,
        checkedIn: row.checked_in,
        boarded: row.boarded,
      })),
    });
  } catch (err) {
    console.error("Admin list flights error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
