import { NextRequest, NextResponse } from "next/server";
import { and, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { flightAircraft, flightInstances } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import { FlightError, toAircraftView, validateAircraftInput } from "@/lib/flights";

async function loadOwnedAircraft(id: number, profileId: number) {
  const [row] = await db
    .select()
    .from(flightAircraft)
    .where(and(eq(flightAircraft.id, id), eq(flightAircraft.businessProfileId, profileId)))
    .limit(1);
  return row ?? null;
}

/** PUT /api/flights/aircraft/:id — update the aircraft. The seat map locks once a live flight uses it. */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedAircraft(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    const input = validateAircraftInput(body, existing);

    const sameRegistration = await db
      .select({ id: flightAircraft.id })
      .from(flightAircraft)
      .where(
        and(
          eq(flightAircraft.businessProfileId, profile.id),
          eq(flightAircraft.registration, input.registration),
          ne(flightAircraft.id, id),
        ),
      )
      .limit(1);
    if (sameRegistration.length) {
      return NextResponse.json({ error: `Aircraft ${input.registration} is already registered.` }, { status: 409 });
    }

    const seatsChanged = JSON.stringify(input.seats) !== JSON.stringify(existing.seats ?? []);
    if (seatsChanged) {
      const [inUse] = await db
        .select({ id: flightInstances.id, flightNumber: flightInstances.flightNumber })
        .from(flightInstances)
        .where(
          and(
            eq(flightInstances.aircraftId, id),
            eq(flightInstances.businessProfileId, profile.id),
            ne(flightInstances.status, "archived"),
          ),
        )
        .limit(1);
      if (inUse) {
        return NextResponse.json(
          {
            error: `The seat map is locked because aircraft ${existing.registration} is used by flight ${inUse.flightNumber}. Keep this seat map and register a new aircraft for a different layout.`,
          },
          { status: 409 },
        );
      }
    }

    const [updated] = await db
      .update(flightAircraft)
      .set({
        registration: input.registration,
        model: input.model,
        displayName: input.displayName,
        status: input.status,
        seats: input.seats,
        seatsVersion: seatsChanged ? existing.seatsVersion + 1 : existing.seatsVersion,
        updatedAt: new Date(),
      })
      .where(and(eq(flightAircraft.id, id), eq(flightAircraft.businessProfileId, profile.id)))
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight-aircraft.updated",
      resourceType: "flight-aircraft",
      resourceId: id,
      details: { registration: updated.registration, seatsChanged, seats: updated.seats.length },
    });

    return NextResponse.json({ aircraft: toAircraftView(updated) });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    console.error("Update aircraft error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** DELETE /api/flights/aircraft/:id — only when no flight uses it. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedAircraft(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [inUse] = await db
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(and(eq(flightInstances.aircraftId, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (inUse) {
      return NextResponse.json({ error: "This aircraft is used by a flight. Remove or archive those flights first." }, { status: 409 });
    }

    await db.delete(flightAircraft).where(and(eq(flightAircraft.id, id), eq(flightAircraft.businessProfileId, profile.id)));

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight-aircraft.deleted",
      resourceType: "flight-aircraft",
      resourceId: id,
      details: { registration: existing.registration },
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete aircraft error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
