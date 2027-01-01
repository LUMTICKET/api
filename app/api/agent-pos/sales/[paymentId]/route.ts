import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, payments } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getCurrentAgent } from "@/lib/agent-pos";
import { fulfilTicketPurchase, readAnyIntent } from "@/lib/purchase";
import { settlePaychanguPayment } from "@/lib/paychangu";
import { sendOrganiserPayout } from "@/lib/payouts";
import { emailTicketForPayment } from "@/lib/ticket-email";
import { fulfilParcelShipment, isParcelShipmentPayment, toParcelView } from "@/lib/parcels";
import { linkCustomerForPayment } from "@/lib/customers";

/**
 * GET /api/agent-pos/sales/:paymentId — the agent polls a sale they started.
 * Asks PayChangu itself, then turns a paid sale into one booking and ticket(s).
 * Parcel sales follow the customer parcel flow: the shipment is created and its
 * tracking reference (the printed parcel ticket) is returned.
 * -> { status: "pending" | "failed" }
 * -> { status: "succeeded", booking, tickets }
 * -> { status: "succeeded", booking, parcel }
 * -> { status: "succeeded", problem: "sold-out" | "capacity" | ... }
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ paymentId: string }> }) {
  try {
    await ensureOperationalSchema();
    const who = await getCurrentAgent(req);
    if (!who.ok) return NextResponse.json({ error: who.error }, { status: who.status });

    const id = Number((await params).paymentId);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    let [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    const isParcel = Boolean(payment && isParcelShipmentPayment(payment.metadata));
    if (!payment || (!isParcel && !readAnyIntent(payment.metadata)) || payment.userId !== who.actor.user.id) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    if (payment.provider === "paychangu" && payment.status === "pending") {
      await settlePaychanguPayment(payment.id);
      [payment] = await db.select().from(payments).where(eq(payments.id, id)).limit(1);
    }

    if (payment.status !== "succeeded") return NextResponse.json({ status: payment.status });

    if (isParcel) {
      const parcelResult = await fulfilParcelShipment(payment.id);
      if (parcelResult.parcel) {
        await linkCustomerForPayment(payment.id).catch((err) => console.error("linkCustomerForPayment failed:", err));
        const bookingRef = `PARCEL-${parcelResult.parcel.reference}`;
        const [parcelBooking] = await db.select().from(bookings).where(eq(bookings.reference, bookingRef)).limit(1);
        return NextResponse.json({
          status: "succeeded",
          booking: parcelBooking ?? { reference: bookingRef, title: `Parcel ${parcelResult.parcel.origin} to ${parcelResult.parcel.destination}`, amount: parcelResult.parcel.amount, currency: parcelResult.parcel.currency, scheduledFor: parcelResult.parcel.pickupDate ?? parcelResult.parcel.createdAt, detail: parcelResult.parcel.itemDescription ?? null },
          parcel: toParcelView(parcelResult.parcel, { trackingUrl: `/api/parcels/${parcelResult.parcel.reference}/tracking` }),
          tickets: [{ reference: parcelResult.parcel.reference }],
        });
      }
      return NextResponse.json({ status: "succeeded", problem: parcelResult.problem });
    }

    const result = await fulfilTicketPurchase(payment.id);
    if (result.booking) {
      await emailTicketForPayment(payment.id).catch(() => false);
      const ticketResult = result.booking.kind === "event"
        ? await db.execute(sql`SELECT reference FROM event_ticket_instances WHERE booking_id = ${result.booking.id} ORDER BY id ASC`)
        : result.booking.kind === "bus"
          ? await db.execute(sql`SELECT i.reference, i.seat FROM bus_ticket_instances i INNER JOIN bus_bookings b ON b.id = i.bus_booking_id WHERE b.reference = ${result.booking.reference} ORDER BY i.id ASC`)
          : null;
      const tickets = ticketResult
        ? (ticketResult as unknown as { reference: string; seat?: string }[]).map((row) => ({
            reference: row.reference,
            ...(row.seat ? { seat: row.seat } : {}),
          }))
        : [];
      await sendOrganiserPayout(payment.id);
      return NextResponse.json({ status: "succeeded", booking: result.booking, tickets });
    }
    return NextResponse.json({ status: "succeeded", problem: result.problem });
  } catch (err) {
    console.error("Agent POS sale status error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
