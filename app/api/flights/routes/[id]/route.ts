import { NextRequest, NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { airports, flightInstances, flightRoutes } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  airportsByCodeMap,
  FlightError,
  toFlightRouteView,
  validateFlightRouteInput,
} from "@/lib/flights";

async function loadOwnedRoute(id: number, profileId: number) {
  const [row] = await db
    .select()
    .from(flightRoutes)
    .where(and(eq(flightRoutes.id, id), eq(flightRoutes.businessProfileId, profileId)))
    .limit(1);
  return row ?? null;
}

/** PUT /api/flights/routes/:id — edit a route. Airports must exist in the active directory. */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedRoute(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    const input = validateFlightRouteInput(body, existing);

    const airportRows = await db
      .select()
      .from(airports)
      .where(inArray(airports.code, [input.originCode, input.destinationCode]));
    const map = airportsByCodeMap(airportRows);
    const origin = map.get(input.originCode);
    const destination = map.get(input.destinationCode);
    if (!origin || !destination || !origin.isActive || !destination.isActive) {
      return NextResponse.json({ error: "Choose origin and destination airports from the active airport directory." }, { status: 400 });
    }

    if (input.originCode !== existing.originCode || input.destinationCode !== existing.destinationCode) {
      const [inUse] = await db
        .select({ id: flightInstances.id })
        .from(flightInstances)
        .where(and(eq(flightInstances.routeId, id), eq(flightInstances.businessProfileId, profile.id)))
        .limit(1);
      if (inUse) {
        return NextResponse.json({ error: "This route is used by a flight. Create a new route to change the airports." }, { status: 409 });
      }
    }

    const [updated] = await db
      .update(flightRoutes)
      .set({
        routeCode: input.routeCode,
        originCode: input.originCode,
        destinationCode: input.destinationCode,
        durationMinutes: input.durationMinutes,
        description: input.description,
        isActive: input.isActive,
        updatedAt: new Date(),
      })
      .where(and(eq(flightRoutes.id, id), eq(flightRoutes.businessProfileId, profile.id)))
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight-route.updated",
      resourceType: "flight-route",
      resourceId: id,
      details: { originCode: updated.originCode, destinationCode: updated.destinationCode, durationMinutes: updated.durationMinutes },
    });

    return NextResponse.json({ route: toFlightRouteView(updated, map) });
  } catch (err) {
    if (err instanceof FlightError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    console.error("Update flight route error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** DELETE /api/flights/routes/:id — only when no flight uses the route. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const existing = await loadOwnedRoute(id, profile.id);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [inUse] = await db
      .select({ id: flightInstances.id })
      .from(flightInstances)
      .where(and(eq(flightInstances.routeId, id), eq(flightInstances.businessProfileId, profile.id)))
      .limit(1);
    if (inUse) {
      return NextResponse.json({ error: "This route is used by a flight. Delete or archive those flights first." }, { status: 409 });
    }

    await db.delete(flightRoutes).where(and(eq(flightRoutes.id, id), eq(flightRoutes.businessProfileId, profile.id)));

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "flight-route.deleted",
      resourceType: "flight-route",
      resourceId: id,
      details: { originCode: existing.originCode, destinationCode: existing.destinationCode },
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete flight route error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
