import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { schedules, tripOperations } from "@/drizzle/schema";
import type { TripIncidentJson } from "@/drizzle/schema";

/**
 * Applies a change to the live operation of one schedule. Creates the trip
 * operation row on first use, after checking the schedule belongs to the owner.
 */
export async function patchOperation(
  profileId: number,
  scheduleId: number,
  patch: Partial<{
    status: "scheduled" | "boarding" | "departed" | "arrived" | "cancelled";
    boardingOpenedAt: Date | null;
    boardingClosedAt: Date | null;
    actualDepartureAt: Date | null;
    actualArrivalAt: Date | null;
    delayMinutes: number | null;
    incidents: TripIncidentJson[];
  }>,
  scheduleStatus?: "boarding" | "departed" | "completed",
) {
  const [schedule] = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(and(eq(schedules.id, scheduleId), eq(schedules.businessProfileId, profileId)))
    .limit(1);
  if (!schedule) return null;

  const [operation] = await db
    .insert(tripOperations)
    .values({ businessProfileId: profileId, scheduleId, ...patch })
    .onConflictDoUpdate({
      target: tripOperations.scheduleId,
      set: { ...patch, updatedAt: new Date() },
    })
    .returning();

  if (scheduleStatus) {
    await db.update(schedules).set({ status: scheduleStatus, updatedAt: new Date() }).where(eq(schedules.id, scheduleId));
  }

  return operation;
}
