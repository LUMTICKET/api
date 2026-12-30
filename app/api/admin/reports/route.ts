import { NextRequest, NextResponse } from "next/server";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parsePeriod } from "@/lib/admin-labels";

/**
 * Reports and analytics (admin Reports screen).
 * GET /api/admin/reports?period=December|2026-12|all&country=Malawi
 * Returns totals (bookings, booking value, commission) and the category split
 * for the selected period and country.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const params = new URL(req.url).searchParams;
    const period = parsePeriod(params.get("period"));
    const country = (params.get("country") ?? "").trim();
    const hasRange = Boolean(period.start && period.end);
    const day = (d: Date) => d.toISOString().slice(0, 10);

    const bookingDate = hasRange
      ? sql` AND b."created_at" >= ${period.start!} AND b."created_at" < ${period.end!}`
      : sql``;
    const commissionDate = hasRange
      ? sql` AND ci."period_start" >= ${day(period.start!)} AND ci."period_start" < ${day(period.end!)}`
      : sql``;
    const eventDate = hasRange
      ? sql` AND e."created_at" >= ${period.start!} AND e."created_at" < ${period.end!}`
      : sql``;
    const bookingCountry = country
      ? sql` AND lower(COALESCE(bp."country", '')) LIKE ${"%" + country.toLowerCase() + "%"}`
      : sql``;
    const eventCountry = country
      ? sql` AND lower(COALESCE(bp."country", '')) LIKE ${"%" + country.toLowerCase() + "%"}`
      : sql``;

    const [totals] = await db.execute<{ bookings: string; value: string }>(sql`
      SELECT COUNT(*)::text AS bookings, COALESCE(SUM(b."amount"), 0)::text AS value
      FROM "bookings" b
      LEFT JOIN "payments" p ON p."id" = b."payment_id"
      LEFT JOIN "business_profiles" bp ON bp."id" = p."business_profile_id"
      WHERE 1 = 1 ${bookingDate} ${bookingCountry}
    `);

    const [commission] = await db.execute<{ amount: string }>(sql`
      SELECT COALESCE(SUM(ci."amount"), 0)::text AS amount
      FROM "commission_invoices" ci
      JOIN "business_profiles" bp ON bp."id" = ci."business_profile_id"
      WHERE 1 = 1 ${commissionDate} ${bookingCountry}
    `);

    const byKind = await db.execute<{ kind: string; count: string }>(sql`
      SELECT b."kind", COUNT(*)::text AS count
      FROM "bookings" b
      LEFT JOIN "payments" p ON p."id" = b."payment_id"
      LEFT JOIN "business_profiles" bp ON bp."id" = p."business_profile_id"
      WHERE 1 = 1 ${bookingDate} ${bookingCountry}
      GROUP BY b."kind"
    `);

    const [tours] = await db.execute<{ count: string }>(sql`
      SELECT COUNT(*)::text AS count
      FROM "events" e
      JOIN "business_profiles" bp ON bp."id" = e."business_profile_id"
      WHERE e."category" = 'tourism' ${eventDate} ${eventCountry}
    `);

    const counts: Record<string, number> = {};
    for (const r of byKind) counts[r.kind] = Number(r.count ?? 0);

    return NextResponse.json({
      period: period.label,
      country: country || "All",
      totals: {
        bookings: Number(totals?.bookings ?? 0),
        bookingValue: Number(totals?.value ?? 0),
        commission: Number(commission?.amount ?? 0),
        currency: "MWK",
      },
      categories: [
        { label: "Buses", count: counts.bus ?? 0 },
        { label: "Events", count: counts.event ?? 0 },
        { label: "Tours", count: Number(tours?.count ?? 0) },
        { label: "Parcels", count: counts.parcel ?? 0 },
      ],
    });
  } catch (err) {
    console.error("Admin reports error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
