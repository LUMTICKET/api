import { NextRequest, NextResponse } from "next/server";
import { and, eq, gt, lt, ne, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { schedules } from "@/drizzle/schema";
import { requireProfile } from "@/lib/transport-api";

/**
 * GET /api/schedules/availability?busId=&driverId=&departAt=&durationMinutes=
 * Server-side clash check before a schedule is saved. Looks 30 minutes either
 * side of the trip for another live schedule with the same bus or driver.
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const params = new URL(req.url).searchParams;
    const busId = Number(params.get("busId")) || null;
    const driverId = Number(params.get("driverId")) || null;
    const departAt = new Date(params.get("departAt") ?? "");
    const durationMinutes = Math.max(0, Number(params.get("durationMinutes")) || 0);
    if (!busId && !driverId) return NextResponse.json({ available: true, conflicts: [] });
    if (Number.isNaN(departAt.getTime())) {
      return NextResponse.json({ error: "departAt must be a valid date" }, { status: 400 });
    }

    const buffer = 30 * 60_000;
    const start = new Date(departAt.getTime() - buffer);
    const end = new Date(departAt.getTime() + durationMinutes * 60_000 + buffer);
    const shared = [
      busId ? eq(schedules.vehicleId, busId) : undefined,
      driverId ? eq(schedules.driverId, driverId) : undefined,
    ].filter(Boolean);

    const rows = await db
      .select({ id: schedules.id, busId: schedules.vehicleId, driverId: schedules.driverId, departureAt: schedules.departureAt })
      .from(schedules)
      .where(
        and(
          eq(schedules.businessProfileId, profile.id),
          ne(schedules.status, "cancelled"),
          gt(schedules.departureAt, start),
          lt(schedules.departureAt, end),
          or(...(shared as [ReturnType<typeof eq>, ...ReturnType<typeof eq>[]])),
        ),
      );

    const conflicts = rows.map(
      (row) =>
        `Schedule ${row.id} at ${new Date(row.departureAt).toISOString()} uses the same ${
          row.busId === busId ? "bus" : "driver"
        }.`,
    );

    return NextResponse.json({ available: conflicts.length === 0, conflicts });
  } catch (err) {
    console.error("Availability error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
