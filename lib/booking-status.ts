import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { schedules } from "@/drizzle/schema";

/** Moves a schedule's seats_sold count by delta, kept inside 0..seats_total. */
export async function adjustSeatsSold(scheduleId: number | null, delta: number) {
  if (!scheduleId || delta === 0) return;
  const [schedule] = await db
    .select({ seatsSold: schedules.seatsSold, seatsTotal: schedules.seatsTotal })
    .from(schedules)
    .where(eq(schedules.id, scheduleId))
    .limit(1);
  if (!schedule) return;
  await db
    .update(schedules)
    .set({
      seatsSold: Math.max(0, Math.min(schedule.seatsTotal, schedule.seatsSold + delta)),
      updatedAt: new Date(),
    })
    .where(eq(schedules.id, scheduleId));
}
