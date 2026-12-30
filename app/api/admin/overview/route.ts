import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

/**
 * Admin Overview screen.
 * GET /api/admin/overview — headline numbers, the "Needs attention" rows and
 * the bookings-by-category split, all computed from the live tables.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const [row] = await db.execute<{
      bookings_today: string;
      active_providers: string;
      commission_due: string;
      open_disputes: string;
      pending_verification: string;
      failed_settlements: string;
      open_support: string;
    }>(sql`
      SELECT
        (SELECT COUNT(*) FROM "bookings" WHERE "created_at" >= date_trunc('day', now()))::text AS bookings_today,
        (SELECT COUNT(*) FROM "business_profiles" WHERE "account_status" = 'active')::text AS active_providers,
        (SELECT COALESCE(SUM("amount"), 0) FROM "commission_invoices" WHERE "status" IN ('open', 'sent'))::text AS commission_due,
        (SELECT COUNT(*) FROM "disputes" WHERE "status" = 'open')::text AS open_disputes,
        (SELECT COUNT(*) FROM "business_profiles" WHERE "is_verified" = false AND "account_status" <> 'suspended')::text AS pending_verification,
        (SELECT COUNT(*) FROM "payouts" WHERE "status" = 'failed')::text AS failed_settlements,
        (SELECT COUNT(*) FROM "support_cases" WHERE "status" = 'open')::text AS open_support
    `);

    const byKind = await db.execute<{ kind: string; count: string }>(sql`
      SELECT "kind", COUNT(*)::text AS count FROM "bookings" GROUP BY "kind"
    `);
    const [tours] = await db.execute<{ count: string }>(sql`
      SELECT COUNT(*)::text AS count FROM "events" WHERE "category" = 'tourism'
    `);

    const counts: Record<string, number> = {};
    for (const r of byKind) counts[r.kind] = Number(r.count ?? 0);

    return NextResponse.json({
      stats: {
        bookingsToday: Number(row?.bookings_today ?? 0),
        activeProviders: Number(row?.active_providers ?? 0),
        commissionDue: Number(row?.commission_due ?? 0),
        openDisputes: Number(row?.open_disputes ?? 0),
        currency: "MWK",
      },
      attention: [
        {
          label: "Providers waiting for verification",
          count: Number(row?.pending_verification ?? 0),
          status: "Pending",
        },
        {
          label: "Failed settlements",
          count: Number(row?.failed_settlements ?? 0),
          status: "Failed",
        },
        {
          label: "Open support tickets",
          count: Number(row?.open_support ?? 0),
          status: "Open",
        },
      ],
      categories: [
        { label: "Buses", count: counts.bus ?? 0 },
        { label: "Events", count: counts.event ?? 0 },
        { label: "Tours", count: Number(tours?.count ?? 0) },
        { label: "Parcels", count: counts.parcel ?? 0 },
      ],
    });
  } catch (err) {
    console.error("Admin overview error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
