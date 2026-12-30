import { NextRequest, NextResponse } from "next/server";
import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightInstances, flightPassengers, flightBookings, payments } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { boardingPassView } from "@/lib/flights";
import { loadAuthorizedBooking } from "../route";

/**
 * POST /api/flights/bookings/:reference/check-in — check one passenger in and issue a boarding pass.
 * Body: { passengerId }
 *
 * Rules: the booking must be confirmed and paid, the passenger ticket must still be unused,
 * the flight must not be cancelled or departed, the check-in window must be open, and the
 * passenger's seat must not belong to anyone else on that flight.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  try {
    await ensureOperationalSchema();
    const access = await loadAuthorizedBooking(req, (await params).reference);
    if ("error" in access) return access.error;
    const { user, booking } = access;

    if (booking.status !== "confirmed") {
      return NextResponse.json({ error: `This booking is ${booking.status} and cannot be checked in.` }, { status: 409 });
    }
    if (booking.paymentId) {
      const [payment] = await db.select({ status: payments.status }).from(payments).where(eq(payments.id, booking.paymentId)).limit(1);
      if (!payment || payment.status !== "succeeded") {
        return NextResponse.json({ error: "This booking has no confirmed payment." }, { status: 409 });
      }
    }

    const body = await req.json().catch(() => null);
    const passengerId = Number((body as { passengerId?: unknown } | null)?.passengerId);
    if (!Number.isInteger(passengerId) || passengerId <= 0) {
      return NextResponse.json({ error: "passengerId is required" }, { status: 400 });
    }

    const [passenger] = await db
      .select()
      .from(flightPassengers)
      .where(and(eq(flightPassengers.id, passengerId), eq(flightPassengers.bookingId, booking.id)))
      .limit(1);
    if (!passenger) return NextResponse.json({ error: "Passenger not found on this booking." }, { status: 404 });
    if (passenger.status === "checked_in") {
      return NextResponse.json({ error: `${passenger.name} is already checked in.` }, { status: 409 });
    }
    if (passenger.status !== "booked") {
      return NextResponse.json({ error: `${passenger.name} cannot be checked in (status: ${passenger.status}).` }, { status: 409 });
    }

    const [flight] = await db.select().from(flightInstances).where(eq(flightInstances.id, passenger.flightId)).limit(1);
    if (!flight) return NextResponse.json({ error: "Flight not found." }, { status: 404 });
    if (passenger.flightId !== booking.flightId) {
      return NextResponse.json({ error: "This passenger ticket belongs to another flight." }, { status: 409 });
    }
    if (["cancelled", "departed", "arrived", "completed"].includes(flight.operationStatus)) {
      return NextResponse.json({ error: `This flight is ${flight.operationStatus}. Check-in is closed.` }, { status: 409 });
    }
    const now = new Date();
    if (new Date(flight.departureAt).getTime() <= now.getTime()) {
      return NextResponse.json({ error: "Check-in is closed. The flight has departed." }, { status: 409 });
    }
    if (flight.checkinOpensAt && new Date(flight.checkinOpensAt).getTime() > now.getTime()) {
      return NextResponse.json({ error: "Check-in has not opened yet for this flight." }, { status: 409 });
    }
    if (flight.checkinClosesAt && new Date(flight.checkinClosesAt).getTime() < now.getTime()) {
      return NextResponse.json({ error: "Check-in has closed for this flight." }, { status: 409 });
    }

    if (passenger.seatNumber) {
      const clash = await db
        .select({ id: flightPassengers.id, name: flightPassengers.name })
        .from(flightPassengers)
        .where(
          and(
            eq(flightPassengers.flightId, passenger.flightId),
            eq(flightPassengers.seatNumber, passenger.seatNumber),
            ne(flightPassengers.id, passenger.id),
            sql`${flightPassengers.status} NOT IN ('cancelled', 'refunded')`,
          ),
        )
        .limit(1);
      if (clash.length) {
        return NextResponse.json({ error: `Seat ${passenger.seatNumber} is already assigned to another passenger.` }, { status: 409 });
      }
    }

    const [updated] = await db
      .update(flightPassengers)
      .set({ status: "checked_in", checkedInAt: now, checkedInByUserId: user.id, updatedAt: now })
      .where(and(eq(flightPassengers.id, passenger.id), eq(flightPassengers.status, "booked")))
      .returning();
    if (!updated) {
      return NextResponse.json({ error: "This passenger changed in another request. Refresh and try again." }, { status: 409 });
    }

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: booking.businessProfileId,
      action: "flight.passenger-checked-in",
      resourceType: "flight-passenger",
      resourceId: updated.id,
      details: { bookingReference: booking.reference, flightId: flight.id, seatNumber: updated.seatNumber, byOperator: access.isOperator },
    });

    return NextResponse.json({
      passengerId: updated.id,
      boardingPass: boardingPassView(updated, flight, booking),
    });
  } catch (err) {
    console.error("Flight check-in error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
