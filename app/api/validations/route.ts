import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, busBookings, events, parcels, scanEvents, ticketTypes } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getProfileByUserId, parseId } from "@/lib/ownership";

const kinds = ["ticket", "parcel"] as const;
const modes = ["auto", "manual"] as const;

/**
 * Scan/validation log (all three ScanPanels: bus tickets, deliveries, entry).
 * POST /api/validations — resolve a scanned code and record the result.
 *   Body: {code required, kind required, mode?, device?, synced?, occurredAt?}
 *   Duplicate = the same code already has a prior valid scan on this profile.
 * GET /api/validations — validation log for the owned profile, newest first.
 */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const body = await req.json();
    if (!body.code || !body.kind) {
      return NextResponse.json({ error: "code and kind are required" }, { status: 400 });
    }
    const kind = body.kind;
    if (!kinds.includes(kind)) {
      return NextResponse.json({ error: "kind must be ticket or parcel" }, { status: 400 });
    }
    const mode = body.mode ?? "auto";
    if (!modes.includes(mode)) {
      return NextResponse.json({ error: "mode must be auto or manual" }, { status: 400 });
    }

    const code = String(body.code);
    const occurredAt = body.occurredAt && !Number.isNaN(new Date(body.occurredAt).getTime())
      ? new Date(body.occurredAt)
      : new Date();

    // Resolve the code: ticket via ticket_types.id (numeric codes) or parcel
    // via reference. Also detect duplicates from prior valid scans.
    let exists = false;
    let admits = 1; // a booking for N tickets can be scanned N times
    if (kind === "ticket") {
      // Purchased tickets carry their booking reference (LMT-EVT-...) in the QR code.
      const individualResult = await db.execute(sql`
        SELECT i.reference, i.status AS ticket_status, b.status AS booking_status
        FROM event_ticket_instances i
        INNER JOIN bookings b ON b.id = i.booking_id
        INNER JOIN ticket_types tt ON tt.id = b.ticket_type_id
        INNER JOIN events e ON e.id = tt.event_id
        WHERE i.reference = ${code} AND e.business_profile_id = ${profile.id}
        LIMIT 1
      `);
      const individual = (individualResult as unknown as { reference: string; ticket_status: string; booking_status: string }[])[0];
      if (individual && individual.ticket_status === "valid" && individual.booking_status !== "cancelled") {
        exists = true;
        admits = 1;
      }
      // Backwards compatibility for older orders that were issued before individual ticket QR codes.
      if (!exists) {
        const [booked] = await db
          .select({ quantity: bookings.quantity, status: bookings.status })
          .from(bookings)
          .innerJoin(ticketTypes, eq(bookings.ticketTypeId, ticketTypes.id))
          .innerJoin(events, eq(ticketTypes.eventId, events.id))
          .where(and(eq(bookings.reference, code), eq(events.businessProfileId, profile.id)))
          .limit(1);
        if (booked && booked.status !== "cancelled") { exists = true; admits = booked.quantity; }
      }
    }
    if (kind === "ticket" && !exists) {
      // Bus tickets carry their booking reference (LMT-BUS-...): one boarding scan per seat.
      const [bus] = await db
        .select({ seats: busBookings.seats, status: busBookings.status })
        .from(busBookings)
        .where(and(eq(busBookings.reference, code), eq(busBookings.businessProfileId, profile.id)))
        .limit(1);
      if (!bus) {
        const busInstanceResult = await db.execute(sql`
          SELECT i.reference, i.status AS ticket_status, b.status AS booking_status
          FROM bus_ticket_instances i
          INNER JOIN bus_bookings b ON b.id = i.bus_booking_id
          WHERE i.reference = ${code} AND b.business_profile_id = ${profile.id}
          LIMIT 1
        `);
        const busInstance = (busInstanceResult as unknown as { reference: string; ticket_status: string; booking_status: string }[])[0];
        if (busInstance && busInstance.ticket_status === "valid" && busInstance.booking_status !== "cancelled") {
          exists = true;
          admits = 1;
        }
      }
      if (bus && bus.status !== "cancelled") {
        exists = true;
        admits = Math.max(1, bus.seats?.length ?? 1);
      }
    }
    if (kind === "parcel") {
      const [parcel] = await db
        .select({ id: parcels.id })
        .from(parcels)
        .where(and(eq(parcels.reference, code), eq(parcels.businessProfileId, profile.id)))
        .limit(1);
      exists = Boolean(parcel);
    } else if (!exists) {
      const numericId = parseId(code.replace(/\D/g, ""));
      if (numericId) {
        const [ticket] = await db
          .select({ id: ticketTypes.id })
          .from(ticketTypes)
          .innerJoin(events, eq(ticketTypes.eventId, events.id))
          .where(and(eq(ticketTypes.id, numericId), eq(events.businessProfileId, profile.id)))
          .limit(1);
        exists = Boolean(ticket);
      }
    }

    const [{ validScans }] = await db
      .select({ validScans: sql<number>`count(*)::int` })
      .from(scanEvents)
      .where(
        and(
          eq(scanEvents.businessProfileId, profile.id),
          eq(scanEvents.code, code),
          eq(scanEvents.result, "valid")
        )
      );

    const result = validScans >= admits ? "duplicate" : exists ? "valid" : "invalid";

    const [created] = await db
      .insert(scanEvents)
      .values({
        businessProfileId: profile.id,
        code,
        kind,
        result,
        mode,
        device: body.device ?? null,
        synced: body.synced === undefined ? true : Boolean(body.synced),
        occurredAt,
      })
      .returning();

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Record validation error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const rows = await db
      .select()
      .from(scanEvents)
      .where(eq(scanEvents.businessProfileId, profile.id))
      .orderBy(desc(scanEvents.occurredAt))
      .limit(200);

    return NextResponse.json({ validations: rows });
  } catch (err) {
    console.error("List validations error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
