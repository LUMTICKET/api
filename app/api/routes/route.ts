import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { busRoutes } from "@/drizzle/schema";
import type { RouteStopJson } from "@/drizzle/schema";
import { idFrom, requireProfile, toRoute } from "@/lib/transport-api";

/** Reads the stop list from a request body, keeping only valid stops. */
function readStops(value: unknown): RouteStopJson[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((stop) => stop && typeof stop === "object")
    .map((stop) => {
      const row = stop as Record<string, unknown>;
      return {
        name: String(row.name ?? "").trim(),
        arrivalOffsetMinutes: Math.max(0, Number(row.arrivalOffsetMinutes) || 0),
        fareFromOrigin: Math.max(0, Number(row.fareFromOrigin) || 0),
        pickup: Boolean(row.pickup),
        dropOff: Boolean(row.dropOff),
      };
    })
    .filter((stop) => stop.name.length > 0);
}

function readDays(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

/**
 * Operator route CRUD.
 * GET /api/routes — routes for the owned business
 * POST /api/routes — create a route with stops and operating days
 * PUT /api/routes?id=<routeId> — update
 * DELETE /api/routes?id=<routeId> — remove
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(busRoutes)
      .where(eq(busRoutes.businessProfileId, profile.id))
      .orderBy(asc(busRoutes.origin), asc(busRoutes.destination));

    return NextResponse.json({ routes: rows.map(toRoute) });
  } catch (err) {
    console.error("List routes error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const body = await req.json();
    const origin = String(body.origin ?? "").trim();
    const destination = String(body.destination ?? "").trim();
    if (!origin || !destination) {
      return NextResponse.json({ error: "origin and destination are required" }, { status: 400 });
    }
    const durationMinutes = Math.max(0, Number(body.durationMinutes) || 0);

    const [created] = await db
      .insert(busRoutes)
      .values({
        businessProfileId: profile.id,
        name: body.name ? String(body.name) : `${origin} → ${destination}`,
        origin,
        destination,
        duration: durationMinutes ? `${Math.floor(durationMinutes / 60)}h ${durationMinutes % 60}m` : null,
        durationMinutes,
        departureTime: body.departureTime ? String(body.departureTime).slice(0, 5) : "07:00",
        operatingDays: readDays(body.operatingDays),
        stops: readStops(body.stops),
        fromPrice: Number.isInteger(Number(body.baseFare)) ? Number(body.baseFare) : 0,
        currency: String(body.currency ?? "MWK").toUpperCase().slice(0, 3),
        isActive: body.status !== "inactive",
        isPublished: body.status !== "inactive",
      })
      .returning();

    return NextResponse.json(toRoute(created), { status: 201 });
  } catch (err) {
    console.error("Create route error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = idFrom(req);
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [existing] = await db
      .select()
      .from(busRoutes)
      .where(and(eq(busRoutes.id, id), eq(busRoutes.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const active = body.status ? body.status !== "inactive" : existing.isActive;

    const [updated] = await db
      .update(busRoutes)
      .set({
        name: body.name ?? existing.name,
        origin: body.origin ?? existing.origin,
        destination: body.destination ?? existing.destination,
        departureTime: body.departureTime ? String(body.departureTime).slice(0, 5) : existing.departureTime,
        durationMinutes:
          body.durationMinutes !== undefined ? Math.max(0, Number(body.durationMinutes) || 0) : existing.durationMinutes,
        operatingDays: body.operatingDays !== undefined ? readDays(body.operatingDays) : existing.operatingDays,
        stops: body.stops !== undefined ? readStops(body.stops) : existing.stops,
        fromPrice: body.baseFare !== undefined ? Number(body.baseFare) || 0 : existing.fromPrice,
        currency: body.currency ? String(body.currency).toUpperCase().slice(0, 3) : existing.currency,
        isActive: active,
        isPublished: active,
        updatedAt: new Date(),
      })
      .where(eq(busRoutes.id, id))
      .returning();

    return NextResponse.json(toRoute(updated));
  } catch (err) {
    console.error("Update route error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = idFrom(req);
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [deleted] = await db
      .delete(busRoutes)
      .where(and(eq(busRoutes.id, id), eq(busRoutes.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete route error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
