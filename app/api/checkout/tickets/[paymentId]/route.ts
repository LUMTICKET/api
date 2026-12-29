import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { accessTokenMatches } from "@/lib/buyer";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { fulfilTicketPurchase, readAnyIntent } from "@/lib/purchase";
import { settlePaychanguPayment } from "@/lib/paychangu";
import { sendOrganiserPayout } from "@/lib/payouts";
import { emailTicketForPayment } from "@/lib/ticket-email";

/**
 * GET /api/checkout/tickets/:paymentId — the buyer polls this after starting a payment.
 * Email buyers send the `accessToken` they were given when they started the payment as ?token=…; signed-in customers send their Bearer token.
 * -> { status: "pending" | "failed" }
 * -> { status: "succeeded", booking, emailed }       ticket issued (reference = QR payload); `emailed` = copy sent to the buyer's email
 * -> { status: "succeeded", problem: "sold-out" }    paid but stock ran out; flagged for refund
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ paymentId: string }> }) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).paymentId);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    let [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    if (!payment || !readAnyIntent(payment.metadata)) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const token = req.nextUrl.searchParams.get("token");
    const asEmailBuyer = accessTokenMatches(payment.metadata, token);
    if (!asEmailBuyer) {
      const user = await getCurrentUser(req);
      if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      if (user.id !== payment.userId) return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // PayChangu: ask PayChangu itself, so a missed webhook can't leave the buyer stuck on "pending".
    if (payment.provider === "paychangu" && payment.status === "pending") {
      await settlePaychanguPayment(payment.id);
      [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    }

    if (payment.status !== "succeeded") return NextResponse.json({ status: payment.status });

    const result = await fulfilTicketPurchase(payment.id);
    if (result.booking) {
      const emailed = await emailTicketForPayment(payment.id).catch(() => false);
      const ticketResult = result.booking.kind === "event"
        ? await db.execute(sql`SELECT reference FROM event_ticket_instances WHERE booking_id = ${result.booking.id} ORDER BY id ASC`)
        : result.booking.kind === "bus"
          ? await db.execute(sql`SELECT i.reference, i.seat FROM bus_ticket_instances i INNER JOIN bus_bookings b ON b.id = i.bus_booking_id WHERE b.reference = ${result.booking.reference} ORDER BY i.id ASC`)
          : null;
      const tickets = ticketResult ? (ticketResult as unknown as { reference: string; seat?: string }[]).map((row) => ({ reference: row.reference, ...(row.seat ? { seat: row.seat } : {}) })) : [];
      // No-op once the organiser has been paid; retries a payout that failed earlier.
      await sendOrganiserPayout(payment.id);
      return NextResponse.json({ status: "succeeded", booking: result.booking, tickets, emailed });
    }
    return NextResponse.json({ status: "succeeded", problem: result.problem });
  } catch (err) {
    console.error("Ticket checkout status error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
