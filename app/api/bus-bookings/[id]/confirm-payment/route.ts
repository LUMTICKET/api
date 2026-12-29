import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { busBookings } from "@/drizzle/schema";
import { requireProfile, toBooking } from "@/lib/transport-api";

/** POST /api/bus-bookings/:id/confirm-payment — record that the money arrived. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [booking] = await db
      .select()
      .from(busBookings)
      .where(and(eq(busBookings.id, id), eq(busBookings.businessProfileId, profile.id)))
      .limit(1);
    if (!booking) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json().catch(() => ({}));
    const [updated] = await db
      .update(busBookings)
      .set({
        paymentStatus: "paid",
        paymentMethod: body.paymentMethod ? String(body.paymentMethod) : booking.paymentMethod ?? "cash",
        status: booking.status === "pending" || booking.status === "expired" ? "confirmed" : booking.status,
        holdExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(eq(busBookings.id, id))
      .returning();

    return NextResponse.json(toBooking(updated));
  } catch (err) {
    console.error("Confirm bus booking payment error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
