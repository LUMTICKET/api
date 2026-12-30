import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parsePeriod } from "@/lib/admin-labels";

/** Runs one report query. A broken optional table must not turn the whole report into a 500. */
async function reportRows<T>(label: string, run: () => Promise<T[]>): Promise<T[]> {
  try {
    return await run();
  } catch (err) {
    console.error(`Admin reports (${label}) error:`, err);
    return [];
  }
}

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
    // Plain date strings keep the timestamp/date comparisons simple and timezone-safe.
    const startDay = hasRange ? day(period.start!) : "";
    const endDay = hasRange ? day(period.end!) : "";
    const likeCountry = country ? `%${country.toLowerCase()}%` : "";

    const bookingDate = hasRange
      ? sql` AND b."created_at" >= ${startDay}::date AND b."created_at" < ${endDay}::date`
      : sql``;
    const commissionDate = hasRange
      ? sql` AND ci."period_start" >= ${startDay}::date AND ci."period_start" < ${endDay}::date`
      : sql``;
    const eventDate = hasRange
      ? sql` AND e."created_at" >= ${startDay}::date AND e."created_at" < ${endDay}::date`
      : sql``;
    const bookingCountry = country
      ? sql` AND lower(COALESCE(bp."country", '')) LIKE ${likeCountry}`
      : sql``;
    const eventCountry = country
      ? sql` AND lower(COALESCE(bp."country", '')) LIKE ${likeCountry}`
      : sql``;

    const totalsRows = await reportRows("totals", () =>
      db.execute<{ bookings: string; value: string }>(sql`
        SELECT COUNT(*)::text AS bookings, COALESCE(SUM(b."amount"), 0)::text AS value
        FROM "bookings" b
        LEFT JOIN "payments" p ON p."id" = b."payment_id"
        LEFT JOIN "business_profiles" bp ON bp."id" = p."business_profile_id"
        WHERE 1 = 1 ${bookingDate} ${bookingCountry}
      `)
    );
    const totals = totalsRows[0];

    const commissionRows = await reportRows("commission", () =>
      db.execute<{ amount: string }>(sql`
        SELECT COALESCE(SUM(ci."amount"), 0)::text AS amount
        FROM "commission_invoices" ci
        JOIN "business_profiles" bp ON bp."id" = ci."business_profile_id"
        WHERE 1 = 1 ${commissionDate} ${bookingCountry}
      `)
    );
    const commission = commissionRows[0];

    const byKind = await reportRows("categories", () =>
      db.execute<{ kind: string; count: string }>(sql`
        SELECT b."kind", COUNT(*)::text AS count
        FROM "bookings" b
        LEFT JOIN "payments" p ON p."id" = b."payment_id"
        LEFT JOIN "business_profiles" bp ON bp."id" = p."business_profile_id"
        WHERE 1 = 1 ${bookingDate} ${bookingCountry}
        GROUP BY b."kind"
      `)
    );

    const toursRows = await reportRows("tours", () =>
      db.execute<{ count: string }>(sql`
        SELECT COUNT(*)::text AS count
        FROM "events" e
        JOIN "business_profiles" bp ON bp."id" = e."business_profile_id"
        WHERE e."category" = 'tourism' ${eventDate} ${eventCountry}
      `)
    );
    const tours = toursRows[0];

    const counts: Record<string, number> = {};
    for (const r of byKind) {
      if (r.kind) counts[r.kind] = Number(r.count ?? 0);
    }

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
    // Never leave the Reports screen with a server error: send empty figures instead.
    return NextResponse.json({
      period: "All time",
      country: "All",
      totals: { bookings: 0, bookingValue: 0, commission: 0, currency: "MWK" },
      categories: [
        { label: "Buses", count: 0 },
        { label: "Events", count: 0 },
        { label: "Tours", count: 0 },
        { label: "Parcels", count: 0 },
      ],
      warning: "Some report data could not be loaded. Check the API logs.",
    });
  }
}
