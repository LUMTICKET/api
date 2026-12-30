import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightInstances } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { rateLimited } from "@/lib/rate-limit";
import { scanBoardingToken, toPassengerView } from "@/lib/flights";

/**
 * POST /api/flights/:id/boarding/scan — validate a boarding-pass token at the gate.
 * Body: { token, device? }
 *
 * Always returns a clear result: boarded, already-boarded, invalid, wrong-flight, cancelled,
 * not-paid or flight-closed. Boarding is atomic and idempotent, and every attempt is logged in
 * flight_boarding_scans with staff user, device, flight and timestamp.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const [flight] = await db
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (!flight) return NextResponse.json({ error: "Not found" }, { status: 404 });

    if (rateLimited(`flight-boarding-scan:${user.id}:${id}`, 240, 60_000)) {
      return NextResponse.json({ error: "Too many scans. Wait a moment and try again." }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    const token = typeof (body as { token?: unknown } | null)?.token === "string" ? String((body as { token: string }).token) : "";
    if (!token.trim()) {
      return NextResponse.json({ error: "Scan or enter the boarding-pass token." }, { status: 400 });
    }
    const deviceRaw = typeof (body as { device?: unknown } | null)?.device === "string" ? String((body as { device: string }).device) : null;

    const outcome = await scanBoardingToken(id, token, user.id, deviceRaw);

    if (outcome.result === "boarded" && outcome.passenger) {
      await createAuditLog({
        actorUserId: user.id,
        businessProfileId: profile.id,
        action: "flight.passenger-boarded",
        resourceType: "flight-passenger",
        resourceId: outcome.passenger.id,
        details: { flightId: id, seatNumber: outcome.passenger.seatNumber, device: deviceRaw },
      }).catch(() => undefined);
    }

    return NextResponse.json({
      result: outcome.result,
      message: outcome.message,
      ...(outcome.passenger ? { passenger: toPassengerView(outcome.passenger) } : {}),
      flight: outcome.flight
        ? {
            id: outcome.flight.id,
            flightNumber: outcome.flight.flightNumber,
            operationStatus: outcome.flight.operationStatus,
          }
        : null,
    });
  } catch (err) {
    console.error("Flight boarding scan error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
