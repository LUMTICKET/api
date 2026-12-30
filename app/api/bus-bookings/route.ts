import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { busBookings, schedules } from "@/drizzle/schema";
import type { BusPassengerJson } from "@/drizzle/schema";
import { makeReference } from "@/lib/ownership";
import { ensureCustomerRecord } from "@/lib/customers";
import { idFrom, requireProfile, toBooking } from "@/lib/transport-api";

const CHANNELS = ["online", "pos", "counter", "phone", "agent"] as const;
const STATUSES = ["pending", "confirmed", "checked-in", "completed", "expired", "cancelled"] as const;
const PAYMENT_STATUSES = ["unpaid", "pending", "paid", "refunded", "failed"] as const;

function readPassengers(value: unknown, reference: string, seats: string[]): BusPassengerJson[] {
  const rows = Array.isArray(value) ? value : [];
  const passengers: BusPassengerJson[] = [];
  rows.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") return;
    const row = raw as Record<string, unknown>;
    const seatNumber = String(row.seatNumber ?? seats[index] ?? "").trim();
    if (!seatNumber) return;
    passengers.push({
      id: Number(row.id) || index + 1,
      name: String(row.name ?? "").trim() || `Passenger ${index + 1}`,
      phone: row.phone ? String(row.phone) : null,
      seatNumber,
      ticketCode: String(row.ticketCode ?? `${reference}-${seatNumber}`),
      boardedAt: row.boardedAt ? String(row.boardedAt) : null,
    });
  });
  return passengers;
}

/** Seats on one schedule that another live booking already holds. */
async function takenSeats(profileId: number, scheduleId: number, ignoreBookingId?: number) {
  const rows = await db
    .select({ id: busBookings.id, status: busBookings.status, seats: busBookings.seats, passengers: busBookings.passengers })
    .from(busBookings)
    .where(and(eq(busBookings.businessProfileId, profileId), eq(busBookings.scheduleId, scheduleId)));
  const taken = new Set<string>();
  for (const row of rows) {
    if (ignoreBookingId && row.id === ignoreBookingId) continue;
    if (row.status === "cancelled" || row.status === "expired") continue;
    for (const seat of row.seats ?? []) taken.add(String(seat));
    for (const passenger of row.passengers ?? []) taken.add(String(passenger.seatNumber));
  }
  return taken;
}

async function addSeatsSold(scheduleId: number | null, delta: number) {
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

/**
 * Operator bus bookings.
 * GET /api/bus-bookings — every booking with its passengers
 * POST /api/bus-bookings — manual booking (duplicate seats are refused)
 * PUT /api/bus-bookings?id=<id> — change status or payment
 * DELETE /api/bus-bookings?id=<id> — remove
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(busBookings)
      .where(eq(busBookings.businessProfileId, profile.id))
      .orderBy(desc(busBookings.createdAt));

    return NextResponse.json({ bookings: rows.map(toBooking) });
  } catch (err) {
    console.error("List bus bookings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const body = await req.json();
    const contactName = String(body.contactName ?? body.customerName ?? "").trim();
    if (!contactName) return NextResponse.json({ error: "contactName is required" }, { status: 400 });

    const channel = CHANNELS.includes(body.channel) ? body.channel : "counter";
    const paymentStatus = PAYMENT_STATUSES.includes(body.paymentStatus)
      ? body.paymentStatus
      : body.paymentStatus === undefined
        ? "paid"
        : "unpaid";
    const scheduleId = Number(body.scheduleId) || null;
    const seats: string[] = Array.isArray(body.passengers)
      ? body.passengers.map((row: { seatNumber?: unknown }) => String(row.seatNumber ?? "").trim()).filter(Boolean)
      : Array.isArray(body.seats)
        ? body.seats.map(String)
        : [];
    if (seats.length === 0) return NextResponse.json({ error: "At least one seat is required" }, { status: 400 });

    if (!scheduleId) return NextResponse.json({ error: "scheduleId is required" }, { status: 400 });
    const [schedule] = await db
      .select({ id: schedules.id, seatsTotal: schedules.seatsTotal })
      .from(schedules)
      .where(and(eq(schedules.id, scheduleId), eq(schedules.businessProfileId, profile.id)))
      .limit(1);
    if (!schedule) return NextResponse.json({ error: "Schedule not found for this operator" }, { status: 404 });

    const taken = await takenSeats(profile.id, scheduleId);
    const clash = seats.filter((seat) => taken.has(seat));
    if (clash.length) {
      return NextResponse.json({ error: `These seats are already booked: ${clash.join(", ")}` }, { status: 409 });
    }

    const reference = makeReference("BUS");
    const status = paymentStatus === "paid" ? "confirmed" : "pending";
    const passengers = readPassengers(body.passengers, reference, seats);

    const [created] = await db
      .insert(busBookings)
      .values({
        businessProfileId: profile.id,
        reference,
        customerName: contactName,
        scheduleId,
        seats,
        passengers,
        amount: Number.isInteger(Number(body.amount)) ? Number(body.amount) : 0,
        currency: String(body.currency ?? "MWK").toUpperCase().slice(0, 3),
        channel,
        status,
        paymentStatus,
        paymentMethod: body.paymentMethod ? String(body.paymentMethod) : null,
        contactPhone: body.contactPhone ? String(body.contactPhone) : null,
        holdExpiresAt: body.holdExpiresAt ? new Date(body.holdExpiresAt) : null,
        notes: body.notes ? String(body.notes) : null,
      })
      .returning();

    await addSeatsSold(scheduleId, seats.length);

    await ensureCustomerRecord({
      name: contactName,
      phone: body.contactPhone ? String(body.contactPhone) : null,
      country: profile.country,
    }).catch((err) => console.error("ensureCustomerRecord failed:", err));

    return NextResponse.json(toBooking(created), { status: 201 });
  } catch (err) {
    console.error("Create bus booking error:", err);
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
      .from(busBookings)
      .where(and(eq(busBookings.id, id), eq(busBookings.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const status = STATUSES.includes(body.status) ? body.status : existing.status;
    const paymentStatus = PAYMENT_STATUSES.includes(body.paymentStatus) ? body.paymentStatus : existing.paymentStatus;
    const seats = Array.isArray(body.seats) ? body.seats.map(String) : existing.seats;

    if (status !== "cancelled" && seats && existing.scheduleId) {
      const taken = await takenSeats(profile.id, existing.scheduleId, id);
      const clash = (seats as string[]).filter((seat) => taken.has(seat));
      if (clash.length) {
        return NextResponse.json({ error: `These seats are already booked: ${clash.join(", ")}` }, { status: 409 });
      }
    }

    if (existing.status !== "cancelled" && status === "cancelled") {
      await addSeatsSold(existing.scheduleId, -(existing.seats?.length ?? 0));
    } else if (existing.status === "cancelled" && status !== "cancelled") {
      await addSeatsSold(existing.scheduleId, seats?.length ?? 0);
    }

    const [updated] = await db
      .update(busBookings)
      .set({
        customerName: body.contactName ?? body.customerName ?? existing.customerName,
        seats,
        amount: body.amount !== undefined ? Number(body.amount) : existing.amount,
        channel: CHANNELS.includes(body.channel) ? body.channel : existing.channel,
        status,
        paymentStatus,
        paymentMethod: body.paymentMethod !== undefined ? body.paymentMethod : existing.paymentMethod,
        contactPhone: body.contactPhone !== undefined ? body.contactPhone : existing.contactPhone,
        refundAmount: body.refundAmount !== undefined ? Number(body.refundAmount) : existing.refundAmount,
        notes: body.notes !== undefined ? body.notes : existing.notes,
        updatedAt: new Date(),
      })
      .where(eq(busBookings.id, id))
      .returning();

    return NextResponse.json(toBooking(updated));
  } catch (err) {
    console.error("Update bus booking error:", err);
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
      .delete(busBookings)
      .where(and(eq(busBookings.id, id), eq(busBookings.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (deleted.status !== "cancelled") await addSeatsSold(deleted.scheduleId, -(deleted.seats?.length ?? 0));
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete bus booking error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
