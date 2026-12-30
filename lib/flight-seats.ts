import { and, eq, gte, isNotNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightPassengers, payments, type FlightCabinClass, type FlightSeatJson } from "@/drizzle/schema";
import { SEAT_HOLD_MINUTES } from "@/lib/bus-seats";

/** Seats held by a flight payment that is still in progress, as for bus seats. */
export async function heldFlightSeats(flightId: number, client: Pick<typeof db, "select"> = db) {
  const cutoff = new Date(Date.now() - SEAT_HOLD_MINUTES * 60_000);
  const pending = await client
    .select({ metadata: payments.metadata })
    .from(payments)
    .where(
      and(
        eq(payments.status, "pending"),
        gte(payments.createdAt, cutoff),
        sql`${payments.metadata}->'intent'->>'kind' = 'flight-booking'`,
        sql`${payments.metadata}->'intent'->>'flightId' = ${String(flightId)}`,
      ),
    );
  const held = new Set<string>();
  for (const row of pending) {
    const intent = ((row.metadata ?? {}) as { intent?: { seats?: unknown[] } }).intent;
    for (const seat of intent?.seats ?? []) held.add(String(seat).toUpperCase());
  }
  return held;
}

/** Seats already assigned to a passenger, plus seats on hold. */
export async function takenFlightSeats(flightId: number) {
  const rows = await db
    .select({ seatNumber: flightPassengers.seatNumber })
    .from(flightPassengers)
    .where(and(eq(flightPassengers.flightId, flightId), isNotNull(flightPassengers.seatNumber)));
  const taken = await heldFlightSeats(flightId);
  for (const row of rows) if (row.seatNumber) taken.add(row.seatNumber.toUpperCase());
  return taken;
}

/** One distinct, unblocked seat in the fare's cabin per passenger, or null if the choice is invalid. */
export function parseFlightSeatChoice(
  input: unknown,
  passengers: number,
  seats: FlightSeatJson[],
  cabinClass: FlightCabinClass,
): string[] | null {
  if (!Array.isArray(input) || input.length !== passengers) return null;
  const sellable = new Map(
    seats.filter((s) => !s.blocked && s.cabinClass === cabinClass).map((s) => [s.seatNumber.toUpperCase(), s.seatNumber]),
  );
  const chosen = input.map((value) => sellable.get(String(value).trim().toUpperCase()));
  if (chosen.some((seat) => !seat) || new Set(chosen).size !== chosen.length) return null;
  return chosen as string[];
}
