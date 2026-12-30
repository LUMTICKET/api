import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { bookingStatusLabel } from "@/lib/admin-labels";

const SERVICE_LABELS: Record<string, string> = {
  bus: "Bus",
  event: "Event",
  parcel: "Parcel",
  flight: "Flight",
};

/**
 * Bookings and tickets (admin Bookings and tickets screen): every booking row
 * (online and counter bus bookings) with its service, provider, amount and status.
 * GET /api/admin/bookings?kind=bus|event|parcel|flight
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const kind = new URL(req.url).searchParams.get("kind");
    const rows = await db.execute<{
      id: number;
      source: string;
      reference: string;
      kind: string;
      title: string;
      provider: string;
      amount: number;
      currency: string;
      raw_status: string;
      created_at: string | Date;
      scheduled_for: string | Date | null;
    }>(sql`
      SELECT * FROM (
        SELECT b."id", 'booking' AS source, b."reference", b."kind", b."title",
          COALESCE(bp."business_name", b."detail", 'Lumticket') AS provider,
          b."amount", b."currency", b."status" AS raw_status, b."created_at", b."scheduled_for"
        FROM "bookings" b
        LEFT JOIN "payments" p ON p."id" = b."payment_id"
        LEFT JOIN "business_profiles" bp ON bp."id" = p."business_profile_id"
        UNION ALL
        SELECT bb."id", 'bus-booking', bb."reference", 'bus',
          COALESCE(br."origin" || ' → ' || br."destination", br."name", 'Bus ticket') AS title,
          COALESCE(bp."business_name", 'Lumticket') AS provider,
          bb."amount", bb."currency", bb."status" AS raw_status, bb."created_at", s."departure_at" AS scheduled_for
        FROM "bus_bookings" bb
        LEFT JOIN "schedules" s ON s."id" = bb."schedule_id"
        LEFT JOIN "bus_routes" br ON br."id" = s."route_id"
        LEFT JOIN "business_profiles" bp ON bp."id" = bb."business_profile_id"
      ) rows
      ${kind && SERVICE_LABELS[kind] ? sql`WHERE rows."kind" = ${kind}` : sql``}
      ORDER BY rows."created_at" DESC
      LIMIT 300
    `);

    return NextResponse.json({
      bookings: rows.map((r) => ({
        id: r.id,
        source: r.source,
        reference: r.reference,
        service: SERVICE_LABELS[r.kind] ?? r.kind,
        title: r.title,
        provider: r.provider,
        amount: r.amount,
        currency: r.currency,
        status: bookingStatusLabel(r.raw_status),
        rawStatus: r.raw_status,
        createdAt: r.created_at,
        scheduledFor: r.scheduled_for,
      })),
    });
  } catch (err) {
    console.error("Admin list bookings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
