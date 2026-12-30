import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightAircraft } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { FlightError, toAircraftView, validateAircraftInput } from "@/lib/flights";

/** GET /api/flights/aircraft — the operator's aircraft with seat maps. */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const rows = await db
      .select()
      .from(flightAircraft)
      .where(eq(flightAircraft.businessProfileId, profile.id))
      .orderBy(desc(flightAircraft.updatedAt));
    return NextResponse.json({ aircraft: rows.map((row) => toAircraftView(row)) });
  } catch (err) {
    console.error("List aircraft error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** POST /api/flights/aircraft — register an aircraft and its unique seat map. */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    const input = validateAircraftInput(body);

    const existingRows = await db
      .select({ id: flightAircraft.id, registration: flightAircraft.registration })
      .from(flightAircraft)
      .where(eq(flightAircraft.businessProfileId, profile.id));
    if (existingRows.some((row) => row.registration.toUpperCase() === input.registration)) {
      return NextResponse.json({ error: `Aircraft ${input.registration} is already registered.` }, { status: 409 });
    }

    const [created] = await db
      .insert(flightAircraft)
      .values({
        businessProfileId: profile.id,
        registration: input.registration,
        model: input.model,
        displayName: input.displayName,
        status: input.status,
        seats: input.seats,
        seatsVersion: 1,
      })
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight-aircraft.created",
      resourceType: "flight-aircraft",
      resourceId: created.id,
      details: { registration: created.registration, seats: created.seats.length },
    });

    return NextResponse.json({ aircraft: toAircraftView(created) }, { status: 201 });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    console.error("Create aircraft error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
