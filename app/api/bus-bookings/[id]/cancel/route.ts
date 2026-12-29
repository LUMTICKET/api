import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { busBookings, refunds } from "@/drizzle/schema";
import { adjustSeatsSold } from "@/lib/booking-status";
import { requireProfile, toBooking } from "@/lib/transport-api";

/** POST /api/bus-bookings/:id/cancel — cancel a booking, free its seats and record a refund. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [booking] = await db
      .select()
      .from(busBookings)
      .where(and(eq(busBookings.id, id), eq(busBookings.businessProfileId, profile.id)))
      .limit(1);
    if (!booking) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (booking.status === "cancelled") return NextResponse.json(toBooking(booking));

    const body = await req.json().catch(() => ({}));
    const refundAmount = Math.max(
      0,
      Number(body.refundAmount) ||
        (booking.paymentStatus === "paid" ? Math.round(booking.amount * 0.5) : 0),
    );

    const [updated] = await db
      .update(busBookings)
      .set({
        status: "cancelled",
        refundAmount,
        paymentStatus: refundAmount > 0 ? "refunded" : booking.paymentStatus,
        notes: body.reason ? String(body.reason) : booking.notes,
        updatedAt: new Date(),
      })
      .where(eq(busBookings.id, id))
      .returning();

    await adjustSeatsSold(booking.scheduleId, -(booking.seats?.length ?? 0));

    if (refundAmount > 0) {
      await db.insert(refunds).values({
        businessProfileId: profile.id,
        bookingId: booking.id,
        reference: booking.reference,
        amount: refundAmount,
        currency: booking.currency,
        status: "pending",
        reason: body.reason ? String(body.reason) : "Booking cancelled",
      });
    }

    return NextResponse.json(toBooking(updated));
  } catch (err) {
    console.error("Cancel bus booking error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
