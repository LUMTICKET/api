import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, events, scanEvents, ticketTypes, users, teamMembers } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getProfileByUserId, parseId } from "@/lib/ownership";

/**
 * POST /api/events/:id/scan — atomic gate check-in for ONE event.
 *
 * Body: { code, entrance? }
 * Result codes (exactly what the scanner shows):
 *   valid            admitted (ticket flipped valid -> checked-in in one UPDATE)
 *   already-scanned  this ticket was already admitted
 *   invalid          code not found for this business
 *   wrong-event      ticket belongs to another event
 *   cancelled        order cancelled/refunded ticket
 *   unpaid           payment not succeeded (no ticket should exist, but be safe)
 *
 * The flip happens with `UPDATE ... WHERE status='valid' RETURNING`, so two
 * phones scanning the same QR at once can only admit once. Owner, admin team
 * members and ticket scanners (role assignment / team role containing
 * "validate-tickets" or a member of this business) may scan.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Please sign in again to scan tickets." }, { status: 401 });
    const eventId = Number((await params).id);
    if (!Number.isInteger(eventId)) return NextResponse.json({ error: "Invalid event ID" }, { status: 400 });

    const profile = await getProfileByUserId(user.ownerId);
    let businessProfileId = profile?.id ?? null;
    let allowed = Boolean(profile);
    if (!allowed) {
      const [membership] = await db
        .select({ businessProfileId: teamMembers.businessProfileId })
        .from(teamMembers)
        .where(eq(teamMembers.userId, user.id))
        .limit(1);
      if (membership) {
        businessProfileId = membership.businessProfileId;
        allowed = true;
      }
    }
    if (!allowed || !businessProfileId) {
      return NextResponse.json({ error: "Your account is not part of this business." }, { status: 403 });
    }

    const [event] = await db
      .select({ id: events.id, title: events.title, businessProfileId: events.businessProfileId, status: events.status })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);
    if (!event || event.businessProfileId !== businessProfileId) {
      return NextResponse.json({ error: "This event does not belong to your business." }, { status: 404 });
    }

    const body = await req.json().catch(() => null);
    const code = String(body?.code ?? "").trim();
    if (!code) return NextResponse.json({ error: "Scan or type a ticket code first." }, { status: 400 });
    const entrance = body?.entrance ? String(body.entrance).slice(0, 100) : null;

    const logScan = async (result: string, bookingRef?: string | null) => {
      await db.insert(scanEvents).values({
        businessProfileId,
        code,
        kind: "ticket",
        result: result === "valid" ? "valid" : result === "already-scanned" ? "duplicate" : "invalid",
        mode: "auto",
        scannedBy: user.id,
        entrance,
        eventId,
        device: body?.device ? String(body.device).slice(0, 100) : null,
      }).catch(() => undefined);
      void bookingRef;
    };

    // 1) Atomic flip on the individual ticket instance.
    const flipped = (await db.execute(sql`
      UPDATE event_ticket_instances i
         SET status = 'checked-in', checked_in_at = now(), scanned_by = ${user.id}, entrance = ${entrance}
        FROM bookings b
        JOIN ticket_types tt ON tt.id = b.ticket_type_id
       WHERE i.booking_id = b.id
         AND i.reference = ${code}
         AND tt.event_id = ${eventId}
         AND i.status = 'valid'
         AND b.status <> 'cancelled'
      RETURNING i.id, i.reference, b.reference AS booking_reference, b.quantity, tt.name AS ticket_name
    `)) as unknown as { id: number; reference: string; booking_reference: string; quantity: number; ticket_name: string }[];

    if (flipped.length) {
      await logScan("valid", flipped[0].booking_reference);
      return NextResponse.json({
        result: "valid",
        message: "Admit customer",
        ticket: { reference: flipped[0].reference, ticketName: flipped[0].ticket_name },
        event: { id: event.id, title: event.title },
        bookingReference: flipped[0].booking_reference,
        entrance,
      });
    }

    // 2) Work out WHY it did not flip.
    const rows = (await db.execute(sql`
      SELECT i.reference, i.status AS ticket_status, b.reference AS booking_reference,
             b.status AS booking_status, b.ticket_type_id, tt.event_id,
             p.status AS payment_status
        FROM event_ticket_instances i
        JOIN bookings b ON b.id = i.booking_id
        JOIN ticket_types tt ON tt.id = b.ticket_type_id
        LEFT JOIN payments p ON p.id = b.payment_id
       WHERE i.reference = ${code}
       LIMIT 1
    `)) as unknown as {
      reference: string; ticket_status: string; booking_reference: string; booking_status: string;
      ticket_type_id: number | null; event_id: number; payment_status: string | null;
    }[];

    if (!rows.length) {
      // Legacy order-level code (booking reference) for orders issued before
      // per-ticket QR codes: count admits against the booked quantity.
      const [legacy] = await db
        .select({ quantity: bookings.quantity, status: bookings.status, ticketTypeId: bookings.ticketTypeId })
        .from(bookings)
        .innerJoin(ticketTypes, eq(bookings.ticketTypeId, ticketTypes.id))
        .where(and(eq(bookings.reference, code), eq(ticketTypes.eventId, eventId)))
        .limit(1);
      if (legacy) {
        if (legacy.status === "cancelled") {
          await logScan("cancelled");
          return NextResponse.json({ result: "cancelled", message: "Reject — ticket cancelled" });
        }
        const [{ validScans }] = await db
          .select({ validScans: sql<number>`count(*)::int` })
          .from(scanEvents)
          .where(and(eq(scanEvents.businessProfileId, businessProfileId), eq(scanEvents.code, code), eq(scanEvents.result, "valid")));
        if (validScans >= Math.max(1, legacy.quantity)) {
          await logScan("already-scanned");
          return NextResponse.json({ result: "already-scanned", message: "Reject — already scanned" });
        }
        await logScan("valid");
        return NextResponse.json({ result: "valid", message: "Admit customer", legacy: true, bookingReference: code });
      }
      await logScan("invalid");
      return NextResponse.json({ result: "invalid", message: "Reject — invalid ticket" });
    }

    const found = rows[0];
    if (found.event_id !== eventId) {
      await logScan("wrong-event");
      return NextResponse.json({ result: "wrong-event", message: "Reject — ticket is for a different event" });
    }
    if (found.ticket_status === "cancelled" || found.booking_status === "cancelled") {
      await logScan("cancelled");
      return NextResponse.json({ result: "cancelled", message: "Reject — ticket cancelled" });
    }
    if (found.ticket_status === "checked-in") {
      await logScan("already-scanned");
      return NextResponse.json({ result: "already-scanned", message: "Reject — already scanned" });
    }
    if (found.payment_status && found.payment_status !== "succeeded") {
      await logScan("unpaid");
      return NextResponse.json({ result: "unpaid", message: "Reject — payment not confirmed" });
    }
    await logScan("invalid");
    return NextResponse.json({ result: "invalid", message: "Reject — invalid ticket" });
  } catch (error) {
    console.error("Event scan error:", error);
    return NextResponse.json({ error: "Could not check this ticket. Please try again." }, { status: 500 });
  }
}

/** GET /api/events/:id/scan — recent scans for this event (owner or scanner). */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Please sign in again to view scans." }, { status: 401 });
    const eventId = Number((await params).id);
    const rows = await db
      .select()
      .from(scanEvents)
      .where(eq(scanEvents.eventId, eventId))
      .orderBy(desc(scanEvents.occurredAt))
      .limit(100)
      .catch(() => [] as (typeof scanEvents.$inferSelect)[]);
    const scannerIds = [...new Set(rows.map((r) => r.scannedBy).filter((v): v is number => v != null))];
    const names = scannerIds.length
      ? await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, scannerIds)).catch(() => [] as { id: number; name: string | null; email: string }[])
      : [];
    const byId = new Map(names.map((n) => [n.id, n.name || n.email]));
    return NextResponse.json({
      scans: rows.map((r) => ({
        id: r.id,
        code: r.code,
        result: r.result,
        entrance: r.entrance ?? null,
        scannedBy: r.scannedBy ? byId.get(r.scannedBy) ?? null : null,
        scannedById: r.scannedBy ?? null,
        occurredAt: r.occurredAt.toISOString(),
      })),
    });
  } catch (error) {
    console.error("List event scans error:", error);
    return NextResponse.json({ error: "Could not load scans. Please try again." }, { status: 500 });
  }
}
