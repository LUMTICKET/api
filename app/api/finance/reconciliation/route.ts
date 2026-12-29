import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { busBookings } from "@/drizzle/schema";
import { requireProfile } from "@/lib/transport-api";

/**
 * GET /api/finance/reconciliation — every live bus booking next to the money
 * recorded for it. A paid booking matches; an unpaid one is listed as unpaid.
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(busBookings)
      .where(eq(busBookings.businessProfileId, profile.id))
      .orderBy(desc(busBookings.createdAt));

    const reconciliation = rows
      .filter((row) => row.status !== "cancelled" && row.status !== "expired")
      .map((row) => {
        const bookingAmount = row.amount;
        const paid = row.paymentStatus === "paid" ? Math.max(0, row.amount - (row.refundAmount ?? 0)) : 0;
        const difference = paid - bookingAmount;
        return {
          bookingId: row.id,
          reference: row.reference,
          bookingAmount,
          paid,
          difference,
          currency: row.currency,
          status:
            row.paymentStatus !== "paid" && paid === 0
              ? ("unpaid" as const)
              : difference === 0
                ? ("matched" as const)
                : difference < 0
                  ? ("short" as const)
                  : ("over" as const),
        };
      });

    return NextResponse.json({
      reconciliation,
      totals: {
        bookings: reconciliation.length,
        matched: reconciliation.filter((row) => row.status === "matched").length,
        unpaid: reconciliation.filter((row) => row.status === "unpaid").length,
        mismatched: reconciliation.filter((row) => row.status === "short" || row.status === "over").length,
      },
    });
  } catch (err) {
    console.error("Reconciliation error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
