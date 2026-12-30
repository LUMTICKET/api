import { NextRequest, NextResponse } from "next/server";
import { asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightInstances, flightPassengers, flightBookings, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { toFlightBookingView } from "@/lib/flights";

/** Resolves a booking the signed-in user may see: the operator that owns it, or the paying buyer. */
export async function loadAuthorizedBooking(req: NextRequest, referenceRaw: string) {
  const user = await getCurrentUser(req);
  if (!user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const reference = decodeURIComponent(referenceRaw).trim().toUpperCase();
  const [booking] = await db.select().from(flightBookings).where(eq(flightBookings.reference, reference)).limit(1);
  if (!booking) return { error: NextResponse.json({ error: "Booking not found" }, { status: 404 }) };
  const profile = await getProfileByUserId(user.ownerId);
  const isOperator = Boolean(profile && profile.id === booking.businessProfileId);
  let isBuyer = false;
  if (!isOperator && booking.paymentId) {
    const [payment] = await db.select({ userId: payments.userId }).from(payments).where(eq(payments.id, booking.paymentId)).limit(1);
    isBuyer = Boolean(payment && payment.userId === user.id);
  }
  if (!isOperator && !isBuyer) return { error: NextResponse.json({ error: "Booking not found" }, { status: 404 }) };
  return { user, profile, booking, isOperator, isBuyer };
}

/** GET /api/flights/bookings/:reference — booking, passengers, e-tickets and boarding passes. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  try {
    await ensureOperationalSchema();
    const access = await loadAuthorizedBooking(req, (await params).reference);
    if ("error" in access) return access.error;
    const { booking } = access;

    const passengers = await db
      .select()
      .from(flightPassengers)
      .where(eq(flightPassengers.bookingId, booking.id))
      .orderBy(asc(flightPassengers.id));
    const [flight] = await db.select().from(flightInstances).where(eq(flightInstances.id, booking.flightId)).limit(1);

    return NextResponse.json({
      booking: toFlightBookingView(booking, passengers, {
        flight: flight
          ? {
              id: flight.id,
              flightNumber: flight.flightNumber,
              originCode: flight.originCode,
              destinationCode: flight.destinationCode,
              departureAt: flight.departureAt,
              arrivalAt: flight.arrivalAt,
              status: flight.status,
              operationStatus: flight.operationStatus,
              delayMinutes: flight.delayMinutes,
            }
          : null,
      }),
    });
  } catch (err) {
    console.error("Read flight booking error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
