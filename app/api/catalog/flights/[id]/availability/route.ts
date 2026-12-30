import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { airports, businessProfiles, flightAircraft, flightFares, flightInstances } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { takenFlightSeats } from "@/lib/flight-seats";
import { airportsByCodeMap, fareBookedCounts, isFlightBookable, toPublicFlightView } from "@/lib/flights";

/**
 * GET /api/catalog/flights/:id/availability — public fares and remaining seats for one
 * bookable flight. Paused, cancelled, departed and draft flights return 404.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [row] = await db
      .select({ flight: flightInstances, operator: businessProfiles })
      .from(flightInstances)
      .innerJoin(businessProfiles, eq(flightInstances.businessProfileId, businessProfiles.id))
      .where(eq(flightInstances.id, id))
      .limit(1);
    if (!row || !isFlightBookable(row.flight.status, row.flight.operationStatus) || row.operator.accountStatus !== "active") {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const now = new Date();
    if (new Date(row.flight.departureAt).getTime() <= now.getTime()) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (row.flight.bookingClosesAt && new Date(row.flight.bookingClosesAt).getTime() < now.getTime()) {
      return NextResponse.json({ error: "Booking is closed for this flight." }, { status: 404 });
    }

    const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
    const booked = await fareBookedCounts(fares.map((fare) => fare.id));
    const airportRows = await db
      .select()
      .from(airports)
      .where(eq(airports.code, row.flight.originCode))
      .then(async (originRows) => [
        ...originRows,
        ...(await db.select().from(airports).where(eq(airports.code, row.flight.destinationCode))),
      ]);
    const map = airportsByCodeMap(airportRows);

    const view = toPublicFlightView(row.flight, fares, {
      bookedByFareId: booked,
      origin: map.get(row.flight.originCode) ?? null,
      destination: map.get(row.flight.destinationCode) ?? null,
      operator: { id: row.operator.id, businessName: row.operator.businessName, isVerified: row.operator.isVerified },
    });
    const [aircraft] = row.flight.aircraftId
      ? await db.select().from(flightAircraft).where(eq(flightAircraft.id, row.flight.aircraftId)).limit(1)
      : [];
    const taken = await takenFlightSeats(id);
    const seatMap = (aircraft?.seats ?? []).map((seat) => ({
      ...seat,
      available: !seat.blocked && !taken.has(seat.seatNumber.toUpperCase()),
    }));

    return NextResponse.json({
      seatMap,
      flight: {
        ...view,
        fares: view.fares.filter(
          (fare) =>
            fare.remainingSeats > 0 &&
            (!fare.salesOpenAt || new Date(fare.salesOpenAt) <= now) &&
            (!fare.salesCloseAt || new Date(fare.salesCloseAt) >= now),
        ),
      },
    });
  } catch (err) {
    console.error("Flight availability error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
