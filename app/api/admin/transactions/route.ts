import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { gatewayName, paymentStatusLabel } from "@/lib/admin-labels";

/**
 * Transactions (admin Transactions screen): every payment row with the
 * provider (business) and gateway names attached.
 * GET /api/admin/transactions?status=pending|succeeded|failed
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rawStatus = new URL(req.url).searchParams.get("status");
    const statusFilter = rawStatus && ["pending", "succeeded", "failed"].includes(rawStatus) ? rawStatus : null;

    const rows = await db.execute<{
      id: number;
      reference: string;
      amount: number;
      currency: string;
      provider: string;
      method: string;
      status: string;
      created_at: string | Date;
      provider_name: string | null;
      gateway_name: string | null;
    }>(sql`
      SELECT p."id", p."reference", p."amount", p."currency", p."provider", p."method",
        p."status", p."created_at",
        bp."business_name" AS provider_name,
        (SELECT g."name" FROM "payment_gateways" g
          WHERE lower(g."provider") = lower(p."provider") LIMIT 1) AS gateway_name
      FROM "payments" p
      LEFT JOIN "business_profiles" bp ON bp."id" = p."business_profile_id"
      ${statusFilter ? sql`WHERE p."status" = ${statusFilter}` : sql``}
      ORDER BY p."created_at" DESC
      LIMIT 300
    `);

    return NextResponse.json({
      transactions: rows.map((r) => ({
        id: r.id,
        reference: r.reference,
        provider: r.provider_name || "—",
        gateway: r.gateway_name || gatewayName(r.provider),
        amount: r.amount,
        currency: r.currency,
        method: r.method,
        status: paymentStatusLabel(r.status),
        rawStatus: r.status,
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("Admin list transactions error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
