import { NextRequest, NextResponse } from "next/server";
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  airports,
  businessProfiles,
  flightFares,
  flightInstances,
  type Airport,
} from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { airportsByCodeMap, fareBookedCounts, toPublicFlightView } from "@/lib/flights";

/**
 * GET /api/catalog/flights — public search for bookable flights.
 * Filters: ?from=LLW &to=JNB &date=YYYY-MM-DD &passengers=1 &cabin=economy
 * Only published, scheduled, active-operator flights inside their booking window with
 * available seats are returned. Drafts, paused, cancelled and departed flights never appear.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const params = req.nextUrl.searchParams;
    const from = (params.get("from") ?? "").trim().toUpperCase();
    const to = (params.get("to") ?? "").trim().toUpperCase();
    const date = (params.get("date") ?? "").trim();
    const cabin = (params.get("cabin") ?? "").trim().toLowerCase();
    const passengersRaw = params.get("passengers");
    const passengers = passengersRaw ? Number(passengersRaw) : 1;

    if (from && !/^[A-Z]{3}$/.test(from)) return NextResponse.json({ error: "from must be a 3-letter airport code" }, { status: 400 });
    if (to && !/^[A-Z]{3}$/.test(to)) return NextResponse.json({ error: "to must be a 3-letter airport code" }, { status: 400 });
    if (cabin && !["economy", "premium_economy", "business", "first"].includes(cabin)) {
      return NextResponse.json({ error: "Unsupported cabin class" }, { status: 400 });
    }
    if (!Number.isInteger(passengers) || passengers < 1 || passengers > 20) {
      return NextResponse.json({ error: "passengers must be a whole number from 1 to 20" }, { status: 400 });
    }

    const now = new Date();
    let windowStart = now;
    let windowEnd = new Date(now.getTime() + 30 * 24 * 3600_000);
    if (date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: "date must be YYYY-MM-DD" }, { status: 400 });
      const start = new Date(`${date}T00:00:00.000Z`);
      if (Number.isNaN(start.getTime())) return NextResponse.json({ error: "date is not valid" }, { status: 400 });
      windowStart = start > now ? start : now;
      windowEnd = new Date(start.getTime() + 24 * 3600_000);
    }

    const rows = await db
      .select({ flight: flightInstances, operator: businessProfiles })
      .from(flightInstances)
      .innerJoin(businessProfiles, eq(flightInstances.businessProfileId, businessProfiles.id))
      .where(
        and(
          eq(flightInstances.status, "published"),
          eq(flightInstances.operationStatus, "scheduled"),
          eq(businessProfiles.accountStatus, "active"),
          gte(flightInstances.departureAt, windowStart),
          lte(flightInstances.departureAt, windowEnd),
          from ? eq(flightInstances.originCode, from) : undefined,
          to ? eq(flightInstances.destinationCode, to) : undefined,
          sql`(${flightInstances.bookingOpensAt} IS NULL OR ${flightInstances.bookingOpensAt} <= now())`,
          sql`(${flightInstances.bookingClosesAt} IS NULL OR ${flightInstances.bookingClosesAt} >= now())`,
        ),
      )
      .orderBy(flightInstances.departureAt)
      .limit(120);

    const flightIds = rows.map((row) => row.flight.id);
    const fareRows = flightIds.length ? await db.select().from(flightFares).where(inArray(flightFares.flightId, flightIds)) : [];
    const booked = await fareBookedCounts(fareRows.map((fare) => fare.id));
    const codes = [...new Set(rows.flatMap((row) => [row.flight.originCode, row.flight.destinationCode]))];
    const airportRows: Airport[] = codes.length ? await db.select().from(airports).where(inArray(airports.code, codes)) : [];
    const airportMap = airportsByCodeMap(airportRows);

    const flights = rows
      .map(({ flight, operator }) => {
        const fares = fareRows.filter((fare) => {
          if (fare.flightId !== flight.id) return false;
          if (cabin && fare.cabinClass !== cabin) return false;
          if (fare.maxPassengersPerBooking < passengers) return false;
          if (fare.salesOpenAt && new Date(fare.salesOpenAt) > now) return false;
          if (fare.salesCloseAt && new Date(fare.salesCloseAt) < now) return false;
          const bookedCount = booked.get(fare.id) ?? 0;
          return Math.max(0, fare.seatsAllocated - bookedCount) >= passengers;
        });
        if (fares.length === 0) return null;
        return toPublicFlightView(flight, fares, {
          bookedByFareId: booked,
          origin: airportMap.get(flight.originCode) ?? null,
          destination: airportMap.get(flight.destinationCode) ?? null,
          operator: { id: operator.id, businessName: operator.businessName, isVerified: operator.isVerified },
        });
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return NextResponse.json({ flights, count: flights.length, passengers, currency: "MWK" });
  } catch (err) {
    console.error("Search flights error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
