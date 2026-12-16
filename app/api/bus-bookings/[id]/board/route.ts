import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { busBookings } from "@/drizzle/schema";
import { requireProfile, toBooking } from "@/lib/transport-api";

/** POST /api/bus-bookings/:id/board — mark one passenger on board. */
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
    if (booking.status === "cancelled" || booking.status === "expired") {
      return NextResponse.json({ error: "This booking is not valid for boarding" }, { status: 409 });
    }

    const body = await req.json().catch(() => ({}));
    const passengers = [...(booking.passengers ?? [])];
    const index = passengers.findIndex(
      (passenger) =>
        (body.passengerId !== undefined && String(passenger.id) === String(body.passengerId)) ||
        (body.ticketCode && passenger.ticketCode === String(body.ticketCode)),
    );
    if (index < 0) return NextResponse.json({ error: "Passenger not found on this booking" }, { status: 404 });
    if (passengers[index].boardedAt) return NextResponse.json({ error: "This passenger is already on board" }, { status: 409 });

    const boardedAt = new Date().toISOString();
    passengers[index] = { ...passengers[index], boardedAt };
    const allBoarded = passengers.every((passenger) => Boolean(passenger.boardedAt));

    const [updated] = await db
      .update(busBookings)
      .set({
        passengers,
        status: allBoarded ? "checked-in" : "confirmed",
        updatedAt: new Date(),
      })
      .where(eq(busBookings.id, id))
      .returning();

    return NextResponse.json({ boardedAt, booking: toBooking(updated) });
  } catch (err) {
    console.error("Board passenger error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
