import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { airports, flightAircraft, flightFares, flightInstances, flightRoutes } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  aircraftHasOverlap,
  airportsByCodeMap,
  fareBookedCounts,
  FLIGHT_LISTING_STATUSES,
  FlightError,
  flightOperatorReadiness,
  validateFaresAgainstAircraft,
  validateFlightInput,
  toFlightView,
  type NormalizedFlight,
} from "@/lib/flights";

/**
 * GET /api/flights — dated flights owned by the signed-in business, with fares, remaining
 * seats, passenger counts and readiness. Drafts never leave the owner's dashboard.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const status = req.nextUrl.searchParams.get("status");
    if (status && !FLIGHT_LISTING_STATUSES.includes(status as (typeof FLIGHT_LISTING_STATUSES)[number])) {
      return NextResponse.json({ error: "Unknown flight status" }, { status: 400 });
    }

    const rows = await db
      .select()
      .from(flightInstances)
      .where(
        status
          ? and(eq(flightInstances.businessProfileId, profile.id), eq(flightInstances.status, status as (typeof FLIGHT_LISTING_STATUSES)[number]))
          : eq(flightInstances.businessProfileId, profile.id),
      )
      .orderBy(desc(flightInstances.departureAt));

    const flightIds = rows.map((row) => row.id);
    const fareRows = flightIds.length ? await db.select().from(flightFares).where(inArray(flightFares.flightId, flightIds)) : [];
    const booked = await fareBookedCounts(fareRows.map((fare) => fare.id));
    const routeIds = [...new Set(rows.map((row) => row.routeId))];
    const aircraftIds = [...new Set(rows.map((row) => row.aircraftId).filter((id): id is number => typeof id === "number"))];
    const airportCodes = [...new Set(rows.flatMap((row) => [row.originCode, row.destinationCode]))];
    const airportRows = airportCodes.length ? await db.select().from(airports).where(inArray(airports.code, airportCodes)) : [];
    const airportMap = airportsByCodeMap(airportRows);
    const routeRows = routeIds.length ? await db.select().from(flightRoutes).where(inArray(flightRoutes.id, routeIds)) : [];
    const aircraftRows = aircraftIds.length ? await db.select().from(flightAircraft).where(inArray(flightAircraft.id, aircraftIds)) : [];
    const routeMap = new Map(routeRows.map((row) => [row.id, row]));
    const aircraftMap = new Map(aircraftRows.map((row) => [row.id, row]));

    const readiness = await flightOperatorReadiness(profile);
    return NextResponse.json({
      flights: rows.map((row) =>
        toFlightView(
          row,
          fareRows.filter((fare) => fare.flightId === row.id),
          {
            bookedByFareId: booked,
            bookedCount: [...booked.entries()].filter(([fareId]) => fareRows.some((fare) => fare.id === fareId && fare.flightId === row.id)).reduce((n, [, count]) => n + count, 0),
            origin: airportMap.get(row.originCode) ?? null,
            destination: airportMap.get(row.destinationCode) ?? null,
            route: routeMap.get(row.routeId) ?? null,
            aircraft: row.aircraftId ? aircraftMap.get(row.aircraftId) ?? null : null,
          },
        ),
      ),
      readiness,
    });
  } catch (err) {
    console.error("List flights error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * POST /api/flights — create a private draft flight with its cabin fares.
 * Status, ownership and publishing payment are always set by the server.
 */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    const input = validateFlightInput(body);

    const [route] = await db
      .select()
      .from(flightRoutes)
      .where(and(eq(flightRoutes.id, input.routeId), eq(flightRoutes.businessProfileId, profile.id)))
      .limit(1);
    if (!route) return NextResponse.json({ error: "Choose one of your flight routes." }, { status: 404 });
    if (!route.isActive) return NextResponse.json({ error: "This route is inactive. Activate it or choose another route." }, { status: 409 });
    if (input.originCode !== route.originCode || input.destinationCode !== route.destinationCode) {
      return NextResponse.json({ error: "Origin and destination airports must match the selected route." }, { status: 400 });
    }

    const [aircraft] = await db
      .select()
      .from(flightAircraft)
      .where(and(eq(flightAircraft.id, input.aircraftId), eq(flightAircraft.businessProfileId, profile.id)))
      .limit(1);
    if (!aircraft) return NextResponse.json({ error: "Choose one of your aircraft." }, { status: 404 });
    if (aircraft.status !== "active") return NextResponse.json({ error: "This aircraft is inactive." }, { status: 409 });
    validateFaresAgainstAircraft(input.fares, aircraft);

    const overlap = await aircraftHasOverlap(profile.id, aircraft.id, input.departureAt, input.arrivalAt);
    if (overlap) {
      return NextResponse.json(
        { error: `Aircraft ${aircraft.registration} is already assigned to flight ${overlap.flightNumber} at that time.` },
        { status: 409 },
      );
    }
    const sameNumber = await db
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(
        and(
          eq(flightInstances.businessProfileId, profile.id),
          eq(flightInstances.flightNumber, input.flightNumber),
          eq(flightInstances.departureAt, input.departureAt),
        ),
      )
      .limit(1);
    if (sameNumber.length) {
      return NextResponse.json({ error: `Flight ${input.flightNumber} already exists at this departure time.` }, { status: 409 });
    }

    const created = await db.transaction(async (tx) => {
      const [flight] = await tx
        .insert(flightInstances)
        .values({
          businessProfileId: profile.id,
          flightNumber: input.flightNumber,
          routeId: route.id,
          aircraftId: aircraft.id,
          originCode: route.originCode,
          destinationCode: route.destinationCode,
          departureAt: input.departureAt,
          arrivalAt: input.arrivalAt,
          bookingOpensAt: input.bookingOpensAt,
          bookingClosesAt: input.bookingClosesAt,
          checkinOpensAt: input.checkinOpensAt,
          checkinClosesAt: input.checkinClosesAt,
          boardingOpensAt: input.boardingOpensAt,
          boardingClosesAt: input.boardingClosesAt,
          image: input.image,
          tags: input.tags,
          status: "draft",
          operationStatus: "scheduled",
          publishingPaymentId: null,
        })
        .returning();
      const fares = await tx
        .insert(flightFares)
        .values(input.fares.map((fare) => ({ ...fare, flightId: flight.id })))
        .returning();
      return { flight, fares };
    });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight.created",
      resourceType: "flight",
      resourceId: created.flight.id,
      details: { flightNumber: created.flight.flightNumber, departureAt: created.flight.departureAt, fares: created.fares.length },
    });

    const readiness = await flightOperatorReadiness(profile);
    return NextResponse.json(
      {
        flight: toFlightView(created.flight, created.fares, { aircraft, route, origin: null, destination: null }),
        readiness,
      },
      { status: 201 },
    );
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    const pgCode = (err as { code?: string; cause?: { code?: string } })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
    if (pgCode === "23505") {
      return NextResponse.json({ error: "A flight with this number and departure time already exists." }, { status: 409 });
    }
    console.error("Create flight error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export type { NormalizedFlight };
