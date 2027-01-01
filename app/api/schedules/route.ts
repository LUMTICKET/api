import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq, gt, lt, ne, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { busRoutes, schedules, vehicles } from "@/drizzle/schema";
import { idFrom, requireProfile, toSchedule } from "@/lib/transport-api";
import { validatePoster } from "@/lib/poster";

const RECURRENCES = ["once", "daily", "weekly"] as const;
const STATUSES = ["draft", "scheduled", "published", "cancelled"] as const;

function readDays(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

/** True when another live schedule shares the bus or driver inside the same time window. */
async function hasConflict(
  profileId: number,
  busId: number | null,
  driverId: number | null,
  departAt: Date,
  durationMinutes: number,
  excludeId?: number,
) {
  if (!busId && !driverId) return false;
  const buffer = 30 * 60_000;
  const start = new Date(departAt.getTime() - buffer);
  const end = new Date(departAt.getTime() + Math.max(0, durationMinutes) * 60_000 + buffer);
  const shared = [
    busId ? eq(schedules.vehicleId, busId) : undefined,
    driverId ? eq(schedules.driverId, driverId) : undefined,
  ].filter(Boolean);

  const rows = await db
    .select({ id: schedules.id, busId: schedules.vehicleId, driverId: schedules.driverId, departureAt: schedules.departureAt })
    .from(schedules)
    .where(
      and(
        eq(schedules.businessProfileId, profileId),
        ne(schedules.status, "cancelled"),
        gt(schedules.departureAt, start),
        lt(schedules.departureAt, end),
        or(...(shared as [ReturnType<typeof eq>, ...ReturnType<typeof eq>[]])),
      ),
    );
  return rows.some((row) => row.id !== excludeId);
}

/**
 * Operator schedules.
 * GET /api/schedules — departures with route context
 * POST /api/schedules — create a departure (bus availability is checked)
 * PUT /api/schedules?id=<scheduleId> — change time, crew, price or status
 * DELETE /api/schedules?id=<scheduleId> — remove
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select({ schedule: schedules, currency: busRoutes.currency })
      .from(schedules)
      .innerJoin(busRoutes, eq(schedules.routeId, busRoutes.id))
      .where(eq(schedules.businessProfileId, profile.id))
      .orderBy(asc(schedules.departureAt));

    return NextResponse.json({
      schedules: rows.map((row) => toSchedule(row.schedule, row.currency)),
    });
  } catch (err) {
    console.error("List schedules error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const body = await req.json();
    const routeId = Number(body.routeId);
    const busId = Number(body.busId ?? body.vehicleId) || null;
    const driverId = Number(body.driverId) || null;
    if (!Number.isInteger(routeId) || !body.departAt) {
      return NextResponse.json({ error: "routeId and departAt are required" }, { status: 400 });
    }

    const [route] = await db
      .select()
      .from(busRoutes)
      .where(and(eq(busRoutes.id, routeId), eq(busRoutes.businessProfileId, profile.id)))
      .limit(1);
    if (!route) return NextResponse.json({ error: "Route not found for this operator" }, { status: 404 });

    const departAt = new Date(body.departAt);
    if (Number.isNaN(departAt.getTime())) {
      return NextResponse.json({ error: "Invalid departAt" }, { status: 400 });
    }

    const durationMinutes = Math.max(0, Number(body.durationMinutes) || route.durationMinutes || 0);
    if (body.status === "published") {
      return NextResponse.json({ error: "Save the trip first, then publish it by paying the publishing fee." }, { status: 402 });
    }
    const status = STATUSES.includes(body.status) ? body.status : "scheduled";
    const recurrence = RECURRENCES.includes(body.recurrence) ? body.recurrence : "once";

    if (status !== "cancelled" && (await hasConflict(profile.id, busId, driverId, departAt, durationMinutes))) {
      return NextResponse.json({ error: "This bus or driver is already on another trip at that time" }, { status: 409 });
    }

    const [bus] = busId
      ? await db
          .select({ capacity: vehicles.capacity })
          .from(vehicles)
          .where(and(eq(vehicles.id, busId), eq(vehicles.businessProfileId, profile.id)))
          .limit(1)
      : [];
    if (busId && !bus) return NextResponse.json({ error: "Bus not found for this operator" }, { status: 404 });

    const imageCheck = validatePoster(body.image);
    if (!imageCheck.ok) return NextResponse.json({ error: imageCheck.error }, { status: 400 });

    const [created] = await db
      .insert(schedules)
      .values({
        businessProfileId: profile.id,
        routeId,
        vehicleId: busId,
        driverId,
        departureAt: departAt,
        seatsTotal: Number.isInteger(Number(body.seatsTotal))
          ? Number(body.seatsTotal)
          : bus?.capacity ?? 0,
        seatsSold: 0,
        recurrence,
        operatingDays: readDays(body.operatingDays),
        durationMinutes,
        price: Number.isInteger(Number(body.price)) ? Number(body.price) : route.fromPrice ?? 0,
        seatTemplateId: Number.isInteger(Number(body.seatTemplateId)) ? Number(body.seatTemplateId) : null,
        image: imageCheck.value,
        status,
      })
      .returning();

    return NextResponse.json(toSchedule(created, route.currency), { status: 201 });
  } catch (err) {
    console.error("Create schedule error:", err);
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
      .from(schedules)
      .where(and(eq(schedules.id, id), eq(schedules.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const departAt = body.departAt || body.departureAt ? new Date(body.departAt ?? body.departureAt) : existing.departureAt;
    if (Number.isNaN(departAt.getTime())) return NextResponse.json({ error: "Invalid departAt" }, { status: 400 });

    const busId = body.busId !== undefined ? Number(body.busId) || null : existing.vehicleId;
    const driverId = body.driverId !== undefined ? Number(body.driverId) || null : existing.driverId;
    const durationMinutes =
      body.durationMinutes !== undefined ? Math.max(0, Number(body.durationMinutes) || 0) : existing.durationMinutes;
    const status = STATUSES.includes(body.status) ? body.status : existing.status;
    if (status === "published" && existing.status !== "published") {
      return NextResponse.json({ error: "Publish this trip by paying the publishing fee." }, { status: 402 });
    }

    if (status !== "cancelled" && (await hasConflict(profile.id, busId, driverId, departAt, durationMinutes, id))) {
      return NextResponse.json({ error: "This bus or driver is already on another trip at that time" }, { status: 409 });
    }

    // image: omitted = keep, null/"" = remove, data URL = replace, /api/... = keep existing.
    const keepsExisting = typeof body.image === "string" && body.image.startsWith("/api/");
    let image = existing.image;
    if (body.image !== undefined && !keepsExisting) {
      const imageCheck = validatePoster(body.image);
      if (!imageCheck.ok) return NextResponse.json({ error: imageCheck.error }, { status: 400 });
      image = imageCheck.value;
    }

    const [updated] = await db
      .update(schedules)
      .set({
        vehicleId: busId,
        driverId,
        departureAt: departAt,
        seatsTotal: body.seatsTotal !== undefined ? Number(body.seatsTotal) : existing.seatsTotal,
        seatsSold: body.seatsSold !== undefined ? Number(body.seatsSold) : existing.seatsSold,
        recurrence: RECURRENCES.includes(body.recurrence) ? body.recurrence : existing.recurrence,
        operatingDays: body.operatingDays !== undefined ? readDays(body.operatingDays) : existing.operatingDays,
        durationMinutes,
        price: body.price !== undefined ? Number(body.price) || 0 : existing.price,
        seatTemplateId:
          body.seatTemplateId !== undefined ? Number(body.seatTemplateId) || null : existing.seatTemplateId,
        image,
        status,
        updatedAt: new Date(),
      })
      .where(eq(schedules.id, id))
      .returning();

    return NextResponse.json(toSchedule(updated));
  } catch (err) {
    console.error("Update schedule error:", err);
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
      .delete(schedules)
      .where(and(eq(schedules.id, id), eq(schedules.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete schedule error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
