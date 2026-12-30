import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { retryOpenPayouts } from "@/lib/payouts";

/**
 * Platform view of ticket money.
 *  GET  /api/admin/payouts — latest payouts and what Lumticket (the system owners) has earned:
 *       platformCommission (commission paid to us on ticket sales) + publishingFees (listing / republish fees)
 *  POST /api/admin/payouts — retry every payout that failed or was waiting for payout details
 */
export async function GET(req: NextRequest) {
  try {
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const rows = await db.execute<{
      id: number;
      payment_id: number;
      business_profile_id: number;
      event_id: number | null;
      tier: string;
      gross_amount: number;
      commission_rate: string;
      commission_amount: number;
      net_amount: number;
      currency: string;
      status: string;
      charge_id: string;
      attempts: number;
      last_error: string | null;
      sent_at: string | Date | null;
      created_at: string | Date;
      provider_name: string | null;
    }>(sql`
      SELECT p."id", p."payment_id", p."business_profile_id", p."event_id", p."tier",
        p."gross_amount", p."commission_rate", p."commission_amount", p."net_amount",
        p."currency", p."status", p."charge_id", p."attempts", p."last_error",
        p."sent_at", p."created_at", bp."business_name" AS provider_name
      FROM "payouts" p
      LEFT JOIN "business_profiles" bp ON bp."id" = p."business_profile_id"
      ORDER BY p."created_at" DESC
      LIMIT 200
    `);
    const [totals] = await db.execute<{ gross: string; commission: string; net: string; open: string; publishing_fees: string }>(sql`
      SELECT COALESCE(SUM(gross_amount),0)::text AS gross, COALESCE(SUM(commission_amount),0)::text AS commission,
             COALESCE(SUM(net_amount),0)::text AS net,
             COUNT(*) FILTER (WHERE status NOT IN ('sent','paid'))::text AS open,
             (SELECT COALESCE(SUM(amount),0)::text FROM payments
               WHERE status = 'succeeded' AND metadata->>'paymentType' = 'publishing-fee'
                 AND COALESCE(metadata->>'reversed','false') <> 'true') AS publishing_fees
      FROM payouts`);
    const platformCommission = Number(totals?.commission ?? 0);
    const publishingFees = Number(totals?.publishing_fees ?? 0);
    return NextResponse.json({
      // `commission` kept for older clients; platformCommission is the same number, named for who receives it.
      totals: { ...totals, platformCommission, publishingFees, platformRevenue: platformCommission + publishingFees },
      payouts: rows.map((r) => ({
        id: r.id,
        paymentId: r.payment_id,
        businessProfileId: r.business_profile_id,
        provider: r.provider_name ?? "—",
        eventId: r.event_id,
        tier: r.tier,
        grossAmount: r.gross_amount,
        commissionRate: Number(r.commission_rate ?? 0),
        commissionAmount: r.commission_amount,
        netAmount: r.net_amount,
        currency: r.currency,
        status:
          r.status === "needs-details"
            ? "Needs details"
            : r.status === "failed"
              ? "Failed"
              : r.status.charAt(0).toUpperCase() + r.status.slice(1),
        rawStatus: r.status,
        chargeId: r.charge_id,
        attempts: r.attempts,
        lastError: r.last_error ?? "",
        sentAt: r.sent_at,
        createdAt: r.created_at,
      })),
    });

  } catch (err) {
    console.error("Admin list payouts error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json(await retryOpenPayouts());
  } catch (err) {
    console.error("Admin retry payouts error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
