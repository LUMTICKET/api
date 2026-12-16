import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNotNull, lte, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { busBookings } from "@/drizzle/schema";
import { adjustSeatsSold } from "@/lib/booking-status";
import { requireProfile } from "@/lib/transport-api";

/**
 * POST /api/bus-bookings/release-expired
 * Expires every unpaid hold whose hold_expires_at has passed and frees its seats.
 */
export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const now = new Date();
    const rows = await db
      .select()
      .from(busBookings)
      .where(
        and(
          eq(busBookings.businessProfileId, profile.id),
          eq(busBookings.status, "pending"),
          ne(busBookings.paymentStatus, "paid"),
          isNotNull(busBookings.holdExpiresAt),
          lte(busBookings.holdExpiresAt, now),
        ),
      );

    for (const booking of rows) {
      await db
        .update(busBookings)
        .set({ status: "expired", paymentStatus: booking.paymentStatus === "paid" ? "paid" : "failed", updatedAt: new Date() })
        .where(eq(busBookings.id, booking.id));
      await adjustSeatsSold(booking.scheduleId, -(booking.seats?.length ?? 0));
    }

    return NextResponse.json({ released: rows.length });
  } catch (err) {
    console.error("Release expired holds error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
