import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightBookings, flightFares, flightInstances, flightPassengers } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { ACTIVE_BOOKING_STATUSES, ACTIVE_PASSENGER_STATUSES } from "@/lib/flights";

/**
 * GET /api/flights/:id/manifest — operator passenger manifest with booked, checked-in and
 * boarded counts shown separately.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const [flight] = await db
      .select()
      .from(flightInstances)
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (!flight) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
    const rows = await db
      .select({
        passenger: flightPassengers,
        booking: flightBookings,
      })
      .from(flightPassengers)
      .innerJoin(flightBookings, eq(flightPassengers.bookingId, flightBookings.id))
      .where(eq(flightPassengers.flightId, id))
      .orderBy(asc(flightPassengers.id));

    const active = rows.filter(
      (row) =>
        (ACTIVE_BOOKING_STATUSES as readonly string[]).includes(row.booking.status) &&
        (ACTIVE_PASSENGER_STATUSES as readonly string[]).includes(row.passenger.status),
    );
    const checkedIn = active.filter((row) => ["checked_in", "boarded"].includes(row.passenger.status));
    const boarded = active.filter((row) => row.passenger.status === "boarded");

    return NextResponse.json({
      flight: {
        id: flight.id,
        flightNumber: flight.flightNumber,
        originCode: flight.originCode,
        destinationCode: flight.destinationCode,
        departureAt: flight.departureAt,
        arrivalAt: flight.arrivalAt,
        status: flight.status,
        operationStatus: flight.operationStatus,
        delayMinutes: flight.delayMinutes,
        disruptionReason: flight.disruptionReason ?? null,
      },
      fares: fares.map((fare) => ({
        id: fare.id,
        cabinClass: fare.cabinClass,
        fareName: fare.fareName,
        price: fare.price,
        seatsAllocated: fare.seatsAllocated,
      })),
      counts: {
        booked: active.length,
        checkedIn: checkedIn.length,
        boarded: boarded.length,
        notBoarded: active.length - boarded.length,
      },
      passengers: rows.map(({ passenger, booking }) => ({
        id: passenger.id,
        bookingId: booking.id,
        bookingReference: booking.reference,
        bookingStatus: booking.status,
        cabinClass: booking.cabinClass,
        name: passenger.name,
        passengerType: passenger.passengerType,
        documentType: passenger.documentType ?? null,
        documentNumber: passenger.documentNumber ?? null,
        seatNumber: passenger.seatNumber ?? null,
        ticketNumber: passenger.ticketNumber,
        boardingToken: passenger.boardingToken,
        status: passenger.status,
        checkedInAt: passenger.checkedInAt ?? null,
        boardedAt: passenger.boardedAt ?? null,
        contactName: booking.contactName,
        contactEmail: booking.contactEmail ?? null,
        contactPhone: booking.contactPhone ?? null,
        bookedAt: booking.bookedAt,
        totalAmount: booking.totalAmount,
      })),
    });
  } catch (err) {
    console.error("Flight manifest error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
