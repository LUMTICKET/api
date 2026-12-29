import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { driverAssignments, drivers, schedules } from "@/drizzle/schema";
import { requireProfile } from "@/lib/transport-api";

/** POST /api/assignments/:id/complete — crew finished the trip; they are free again. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [existing] = await db
      .select()
      .from(driverAssignments)
      .where(and(eq(driverAssignments.id, id), eq(driverAssignments.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [updated] = await db
      .update(driverAssignments)
      .set({ status: "completed", updatedAt: new Date() })
      .where(eq(driverAssignments.id, id))
      .returning();

    await db
      .update(drivers)
      .set({ status: "available", updatedAt: new Date() })
      .where(and(eq(drivers.id, existing.driverId), eq(drivers.businessProfileId, profile.id)));

    if (existing.scheduleId) {
      await db
        .update(schedules)
        .set({ status: "completed", updatedAt: new Date() })
        .where(and(eq(schedules.id, existing.scheduleId), eq(schedules.businessProfileId, profile.id)));
    }

    return NextResponse.json({ ...updated, completedAt: updated.updatedAt });
  } catch (err) {
    console.error("Complete assignment error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
