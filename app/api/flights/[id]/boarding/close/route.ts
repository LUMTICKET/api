import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightFares, flightInstances } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { activePassengerCountForFlight, applyFlightOperation, FlightError, toFlightView } from "@/lib/flights";

/** POST /api/flights/:id/boarding/close — close the gate and stop further boarding scans. */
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
    if (flight.operationStatus !== "boarding") {
      return NextResponse.json({ error: "Boarding is not open for this flight." }, { status: 409 });
    }

    const updated = await applyFlightOperation(flight, "close-boarding", {});
    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight.boarding-closed",
      resourceType: "flight",
      resourceId: id,
      details: { flightNumber: flight.flightNumber, activePassengers: await activePassengerCountForFlight(id) },
    });

    const fares = await db.select().from(flightFares).where(eq(flightFares.flightId, id));
    return NextResponse.json({ flight: toFlightView(updated, fares), boardingClosed: true });
  } catch (err) {
    if (err instanceof FlightError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error("Close boarding error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
