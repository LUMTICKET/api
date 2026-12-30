import { NextRequest, NextResponse } from "next/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { airports, flightAircraft, flightFares, flightInstances, flightRoutes } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  activePassengerCountForFlight,
  aircraftHasOverlap,
  airportsByCodeMap,
  fareBookedCounts,
  FlightError,
  flightOperatorReadiness,
  flightPublishingPaymentsFor,
  materialFlightChanges,
  toFlightView,
  validateFaresAgainstAircraft,
  validateFlightInput,
} from "@/lib/flights";

async function loadOwnedFlight(id: number, profileId: number) {
  const [row] = await db
    .select()
    .from(flightInstances)
    .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profileId)))
    .limit(1);
  return row ?? null;
}

async function flightDetailPayload(flightId: number, profileId: number) {
  const [flight] = await db.select().from(flightInstances).where(eq(flightInstances.id, flightId)).limit(1);
  if (!flight) return null;
  const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, flight.id));
  const booked = await fareBookedCounts(fares.map((fare) => fare.id));
  const airportRows = await db
    .select()
    .from(airports)
    .where(inArray(airports.code, [flight.originCode, flight.destinationCode]));
  const airportMap = airportsByCodeMap(airportRows);
  const [route] = await db.select().from(flightRoutes).where(eq(flightRoutes.id, flight.routeId)).limit(1);
  const [aircraft] = flight.aircraftId
    ? await db.select().from(flightAircraft).where(eq(flightAircraft.id, flight.aircraftId)).limit(1)
    : [];
  const passengerCount = await activePassengerCountForFlight(flight.id);
  return {
    flight,
    fares,
    booked,
    passengerCount,
    route: route ?? null,
    aircraft: aircraft ?? null,
    origin: airportMap.get(flight.originCode) ?? null,
    destination: airportMap.get(flight.destinationCode) ?? null,
    publishingPayments: await flightPublishingPaymentsFor(flight.id, profileId),
  };
}

/** GET /api/flights/:id — one owned flight with fares, readiness and recent publishing payments. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const detail = await flightDetailPayload(id, profile.id);
    if (!detail || detail.flight.businessProfileId !== profile.id) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const readiness = await flightOperatorReadiness(profile);
    return NextResponse.json({
      flight: toFlightView(detail.flight, detail.fares, {
        bookedByFareId: detail.booked,
        passengerCount: detail.passengerCount,
        origin: detail.origin,
        destination: detail.destination,
        route: detail.route,
        aircraft: detail.aircraft,
      }),
      readiness,
      publishingPayments: detail.publishingPayments,
    });
  } catch (err) {
    console.error("Read flight error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * PUT /api/flights/:id — edit a flight.
 * Material changes to a live listing need `republish: true` and a fresh publishing fee.
 * A flight with paid passengers cannot change schedule, aircraft or fares.
 */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedFlight(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (existing.status === "archived") {
      return NextResponse.json({ error: "An archived flight cannot be edited. Create a new flight instead." }, { status: 409 });
    }
    const existingFares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));

    const body = await req.json().catch(() => null);
    const input = validateFlightInput(body, existing, existingFares);

    const [route] = await db
      .select()
      .from(flightRoutes)
      .where(and(eq(flightRoutes.id, input.routeId), eq(flightRoutes.businessProfileId, profile.id)))
      .limit(1);
    if (!route) return NextResponse.json({ error: "Choose one of your flight routes." }, { status: 404 });
    if (input.originCode !== route.originCode || input.destinationCode !== route.destinationCode) {
      return NextResponse.json({ error: "Origin and destination airports must match the selected route." }, { status: 400 });
    }
    const [aircraft] = await db
      .select()
      .from(flightAircraft)
      .where(and(eq(flightAircraft.id, input.aircraftId), eq(flightAircraft.businessProfileId, profile.id)))
      .limit(1);
    if (!aircraft) return NextResponse.json({ error: "Choose one of your aircraft." }, { status: 404 });
    validateFaresAgainstAircraft(input.fares, aircraft);

    const changes = materialFlightChanges(existing, existingFares, input);
    const activeListing = existing.status === "published" || existing.status === "paused" || existing.status === "ready_to_publish";

    if (existing.status === "pending_payment" && changes.length > 0) {
      return NextResponse.json(
        {
          error: "A publishing payment is pending for this flight. Wait for it to settle, then edit and republish if needed.",
          code: "PAYMENT_PENDING",
        },
        { status: 409 },
      );
    }

    if (activeListing && changes.length > 0) {
      const republish = Boolean((body as { republish?: unknown } | null)?.republish);
      if (!republish) {
        return NextResponse.json(
          {
            error: "This change affects the schedule, aircraft, route or fares. Confirm republish and pay the publishing fee again.",
            code: "REPUBLISH_REQUIRED",
            changes,
          },
          { status: 409 },
        );
      }
    }

    // A flight with paid passengers keeps its schedule, aircraft and fares until it is cancelled/refunded.
    if (changes.length > 0 && activeListing) {
      const passengerCount = await activePassengerCountForFlight(id);
      if (passengerCount > 0) {
        return NextResponse.json(
          {
            error:
              "This flight has paid passengers. Its schedule, aircraft and fares cannot change. You can still edit booking windows, tags or the image.",
            code: "FLIGHT_HAS_BOOKINGS",
            passengerCount,
          },
          { status: 409 },
        );
      }
    }

    const departureChanged = new Date(existing.departureAt).getTime() !== input.departureAt.getTime();
    const arrivalChanged = new Date(existing.arrivalAt).getTime() !== input.arrivalAt.getTime();
    if (existing.aircraftId !== aircraft.id || departureChanged || arrivalChanged) {
      const overlap = await aircraftHasOverlap(profile.id, aircraft.id, input.departureAt, input.arrivalAt, id);
      if (overlap) {
        return NextResponse.json(
          { error: `Aircraft ${aircraft.registration} is already assigned to flight ${overlap.flightNumber} at that time.` },
          { status: 409 },
        );
      }
    }
    const sameNumber = await db
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(
        and(
          eq(flightInstances.businessProfileId, profile.id),
          eq(flightInstances.flightNumber, input.flightNumber),
          eq(flightInstances.departureAt, input.departureAt),
          sql`${flightInstances.id} <> ${id}`,
        ),
      )
      .limit(1);
    if (sameNumber.length) {
      return NextResponse.json({ error: `Flight ${input.flightNumber} already exists at this departure time.` }, { status: 409 });
    }

    const republishing = activeListing && changes.length > 0;
    const nextStatus = republishing ? "pending_payment" : existing.status;
    const faresChanged = changes.includes("fares");

    await db.transaction(async (tx) => {
      await tx
        .update(flightInstances)
        .set({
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
          status: nextStatus,
          ...(republishing ? { publishingPaymentId: null, publishedAt: null, pausedAt: null } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)));

      if (faresChanged) {
        await tx.delete(flightFares).where(eq(flightFares.flightId, id));
        await tx.insert(flightFares).values(input.fares.map((fare) => ({ ...fare, flightId: id })));
      }
    });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight.updated",
      resourceType: "flight",
      resourceId: id,
      details: { changes, republishRequired: republishing, previousStatus: existing.status, status: nextStatus },
    });

    const detail = await flightDetailPayload(id, profile.id);
    const readiness = await flightOperatorReadiness(profile);
    return NextResponse.json({
      flight: detail
        ? toFlightView(detail.flight, detail.fares, {
            bookedByFareId: detail.booked,
            passengerCount: detail.passengerCount,
            origin: detail.origin,
            destination: detail.destination,
            route: detail.route,
            aircraft: detail.aircraft,
          })
        : null,
      readiness,
      publishingPayments: detail?.publishingPayments ?? [],
      ...(republishing ? { republishRequired: true, changes } : {}),
    });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    const pgCode = (err as { code?: string; cause?: { code?: string } })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
    if (pgCode === "23505") {
      return NextResponse.json({ error: "A flight with this number and departure time already exists." }, { status: 409 });
    }
    console.error("Update flight error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** DELETE /api/flights/:id — archive safely. Bookings, passengers and payments are preserved. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedFlight(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    if (existing.status === "archived") {
      const detail = await flightDetailPayload(id, profile.id);
      return NextResponse.json({
        success: true,
        flight: detail ? toFlightView(detail.flight, detail.fares) : null,
      });
    }

    const [updated] = await db
      .update(flightInstances)
      .set({ status: "archived", archivedAt: new Date(), pausedAt: null, updatedAt: new Date() })
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)))
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight.archived",
      resourceType: "flight",
      resourceId: id,
      details: { previousStatus: existing.status, publishingPaymentId: existing.publishingPaymentId },
    });

    const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
    return NextResponse.json({ success: true, flight: toFlightView(updated, fares) });
  } catch (err) {
    console.error("Archive flight error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
