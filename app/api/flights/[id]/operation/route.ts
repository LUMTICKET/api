import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightFares, flightInstances } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  activePassengerCountForFlight,
  applyFlightOperation,
  FlightError,
  toFlightView,
  type FlightOperationAction,
} from "@/lib/flights";

const ACTIONS: FlightOperationAction[] = [
  "open-boarding",
  "close-boarding",
  "delay",
  "cancel",
  "depart",
  "arrive",
  "complete",
];

/**
 * POST /api/flights/:id/operation — controlled operational transitions.
 * Body: { action: "open-boarding" | "close-boarding" | "delay" | "cancel" | "depart" | "arrive" | "complete",
 *         delayMinutes?, reason? }
 *
 * delay needs delayMinutes (1-2880) and a reason. cancel needs a reason. Every change is audited.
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
      .select()
      .from(flightInstances)
      .where(and(eq(flightInstances.id, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (!flight) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    const action = String((body as { action?: unknown } | null)?.action ?? "").trim() as FlightOperationAction;
    if (!ACTIONS.includes(action)) {
      return NextResponse.json(
        { error: `action must be one of: ${ACTIONS.join(", ")}` },
        { status: 400 },
      );
    }

    const input = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const updated = await applyFlightOperation(flight, action, input);
    const passengerCount = await activePassengerCountForFlight(id);

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: `flight.${action}`,
      resourceType: "flight",
      resourceId: id,
      details: {
        flightNumber: flight.flightNumber,
        from: flight.operationStatus,
        to: updated.operationStatus,
        delayMinutes: updated.delayMinutes,
        reason: updated.disruptionReason,
        activePassengers: passengerCount,
      },
    });

    const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
    return NextResponse.json({ flight: toFlightView(updated, fares, { passengerCount }) });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    console.error("Flight operation error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
