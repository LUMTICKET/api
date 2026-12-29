import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, businessProfiles, eventTicketInstances, events, payments, refunds, ticketTypes, users, teamMembers } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { createAuditLog } from "@/lib/audit";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

interface Params { params: Promise<{ id: string }> }

/**
 * GET /api/events/:id/orders — owner view of ticket orders for one event.
 * An "order" is a booking (one payment, one or more tickets). Each order
 * includes its individual ticket references and check-in state, the buyer,
 * the payment and any refund requested through this API.
 * Query: ?q=name-or-phone-or-reference (optional)
 */
async function getEventAccess(eventId: number, userId: number) {
  const [record] = await db
    .select({ event: events, profileUserId: businessProfiles.userId })
    .from(events)
    .innerJoin(businessProfiles, eq(events.businessProfileId, businessProfiles.id))
    .where(eq(events.id, eventId))
    .limit(1);
  if (!record) return null;
  if (record.profileUserId === userId) return record;
  const [membership] = await db
    .select({ id: teamMembers.id })
    .from(teamMembers)
    .where(and(eq(teamMembers.businessProfileId, record.event.businessProfileId), eq(teamMembers.userId, userId)))
    .limit(1);
  return membership ? record : null;
}

export async function GET(req: NextRequest, { params }: Params) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Please sign in again to view orders." }, { status: 401 });
    const eventId = Number((await params).id);
    if (!Number.isInteger(eventId)) return NextResponse.json({ error: "Invalid event ID" }, { status: 400 });
    const access = await getEventAccess(eventId, user.ownerId);
    if (!access) return NextResponse.json({ error: "Event not found or you do not have access to it." }, { status: 404 });

    const ticketRows = await db.select().from(ticketTypes).where(eq(ticketTypes.eventId, eventId));
    const ticketIds = ticketRows.map((t) => t.id);
    if (!ticketIds.length) return NextResponse.json({ eventId, orders: [], summary: emptySummary() });

    const bookingRows = await db
      .select()
      .from(bookings)
      .where(inArray(bookings.ticketTypeId, ticketIds))
      .orderBy(desc(bookings.createdAt));

    const q = (new URL(req.url).searchParams.get("q") ?? "").trim().toLowerCase();
    const paymentIds = bookingRows.map((b) => b.paymentId).filter((v): v is number => v != null);
    const userIds = [...new Set(bookingRows.map((b) => b.userId))];
    const [paymentRows, userRows, refundRows] = await Promise.all([
      paymentIds.length ? db.select().from(payments).where(inArray(payments.id, paymentIds)) : Promise.resolve([] as typeof payments.$inferSelect[]),
      userIds.length ? db.select({ id: users.id, name: users.name, email: users.email, phone: users.phone }).from(users).where(inArray(users.id, userIds)) : Promise.resolve([] as { id: number; name: string | null; email: string; phone: string | null }[]),
      db.select().from(refunds).where(eq(refunds.businessProfileId, access.event.businessProfileId)).catch(() => [] as (typeof refunds.$inferSelect)[]),
    ]);
    const payById = new Map(paymentRows.map((p) => [p.id, p]));
    const userById = new Map(userRows.map((u) => [u.id, u]));
    const ticketName = new Map(ticketRows.map((t) => [t.id, t.name]));
    const refundByRef = new Map<string, (typeof refundRows)[number]>();
    for (const r of refundRows) refundByRef.set(r.reference, r);

    // Individual tickets per booking.
    const bookingIds = bookingRows.map((b) => b.id);
    const instanceRows = bookingIds.length
      ? await db
          .select()
          .from(eventTicketInstances)
          .where(inArray(eventTicketInstances.bookingId, bookingIds))
          .orderBy(eventTicketInstances.id)
          .catch(() => [] as (typeof eventTicketInstances.$inferSelect)[])
      : [];

    const byBooking = new Map<number, typeof instanceRows>();
    for (const row of instanceRows) {
      const list = byBooking.get(row.bookingId) ?? [];
      list.push(row);
      byBooking.set(row.bookingId, list);
    }

    let orders = bookingRows.map((booking) => {
      const payment = booking.paymentId ? payById.get(booking.paymentId) : undefined;
      const buyerUser = userById.get(booking.userId);
      const meta = (payment?.metadata ?? {}) as Record<string, unknown>;
      const buyerEmail = String(meta.buyerEmail ?? buyerUser?.email ?? "");
      const tickets = (byBooking.get(booking.id) ?? []).map((t) => ({
        id: t.id,
        reference: t.reference,
        status: t.status,
        checkedInAt: t.checkedInAt ? new Date(t.checkedInAt).toISOString() : null,
        scannedBy: t.scannedBy,
        entrance: t.entrance,
      }));
      const refund = refundByRef.get(booking.reference);
      return {
        id: booking.id,
        reference: booking.reference,
        ticketTypeId: booking.ticketTypeId,
        ticketName: booking.ticketTypeId ? ticketName.get(booking.ticketTypeId) ?? null : null,
        quantity: booking.quantity,
        amount: booking.amount,
        currency: booking.currency,
        status: booking.status,
        createdAt: booking.createdAt.toISOString(),
        buyer: {
          name: buyerUser?.name ?? null,
          email: buyerEmail || null,
          phone: buyerUser?.phone ?? (typeof meta.buyerPhone === "string" ? meta.buyerPhone : null),
        },
        payment: payment
          ? { id: payment.id, reference: payment.reference, method: payment.method, status: payment.status, paidAt: payment.paidAt?.toISOString() ?? null, amount: payment.amount }
          : null,
        tickets,
        refund: refund ? { id: refund.id, amount: refund.amount, status: refund.status, reason: refund.reason ?? null, requestedAt: refund.requestedAt.toISOString(), paidAt: refund.paidAt?.toISOString() ?? null } : null,
      };
    });

    if (q) {
      orders = orders.filter((o) =>
        [o.reference, o.buyer.name, o.buyer.email, o.buyer.phone, o.payment?.reference]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(q))
      );
    }

    const summary = emptySummary();
    for (const o of orders) {
      summary.orders += 1;
      summary.tickets += o.quantity;
      if (o.payment?.status === "succeeded" && o.status !== "cancelled") summary.paidRevenue += o.amount;
      if (o.payment?.status === "pending") summary.pending += 1;
      if (o.payment?.status === "failed") summary.failed += 1;
      if (o.status === "cancelled") summary.cancelled += 1;
      if (o.refund) summary.refunds += o.refund.amount;
      summary.checkedIn += o.tickets.filter((t) => t.status === "checked-in").length;
    }

    return NextResponse.json({ eventId, status: access.event.status, salesPaused: access.event.salesPaused, orders, summary });
  } catch (error) {
    console.error("List event orders error:", error);
    return NextResponse.json({ error: "Could not load orders. Please try again." }, { status: 500 });
  }
}

/**
 * POST /api/events/:id/orders/:bookingId/cancel — refund-aware cancel.
 * Returns the stock, cancels the booking and its tickets, and records a
 * pending refund row in the shared refunds table when money was paid.
 * The actual money back is sent by the business / platform (same as bus refunds).
 */
export async function POST(req: NextRequest, { params }: Params) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Please sign in again to cancel this order." }, { status: 401 });
    const eventId = Number((await params).id);
    const body = await req.json().catch(() => ({}));
    const bookingId = Number(body.bookingId ?? new URL(req.url).searchParams.get("bookingId"));
    if (!Number.isInteger(eventId) || !Number.isInteger(bookingId)) {
      return NextResponse.json({ error: "Check the event and order, then try again." }, { status: 400 });
    }
    const access = await getEventAccess(eventId, user.ownerId);
    if (!access) return NextResponse.json({ error: "Event not found or you do not have access to it." }, { status: 404 });

    const result = await db.transaction(async (tx) => {
      const [booking] = await tx
        .select()
        .from(bookings)
        .where(and(eq(bookings.id, bookingId), eq(bookings.kind, "event")))
        .limit(1);
      if (!booking) return null;
      const [ticket] = booking.ticketTypeId
        ? await tx.select().from(ticketTypes).where(and(eq(ticketTypes.id, booking.ticketTypeId), eq(ticketTypes.eventId, eventId))).limit(1)
        : [];
      if (!ticket) return null;
      if (booking.status === "cancelled") return { already: true as const, booking };

      const [payment] = booking.paymentId ? await tx.select().from(payments).where(eq(payments.id, booking.paymentId)).limit(1) : [];
      const wasPaid = payment?.status === "succeeded";
      const checkedInRows = await tx
        .select({ id: eventTicketInstances.id })
        .from(eventTicketInstances)
        .where(and(eq(eventTicketInstances.bookingId, booking.id), eq(eventTicketInstances.status, "checked-in")))
        .limit(1);
      const checkedIn = checkedInRows.length;
      if (checkedIn > 0) throw new Error("ALREADY_CHECKED_IN");

      await tx.update(bookings).set({ status: "cancelled", updatedAt: new Date() }).where(eq(bookings.id, booking.id));
      await tx
        .update(eventTicketInstances)
        .set({ status: "cancelled" })
        .where(and(eq(eventTicketInstances.bookingId, booking.id), eq(eventTicketInstances.status, "valid")));
      await tx
        .update(ticketTypes)
        .set({ remaining: ticket.remaining + booking.quantity, updatedAt: new Date() })
        .where(eq(ticketTypes.id, ticket.id));

      let refundId: number | null = null;
      if (wasPaid && booking.amount > 0) {
        const [refund] = await tx
          .insert(refunds)
          .values({
            businessProfileId: access.event.businessProfileId,
            reference: booking.reference,
            amount: booking.amount,
            currency: booking.currency,
            status: "pending",
            reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "Event order cancelled by organiser",
          })
          .returning();
        refundId = refund.id;
      }
      return { already: false as const, booking, refundId, wasPaid };
    });

    if (!result) return NextResponse.json({ error: "This order does not belong to this event." }, { status: 404 });
    if (result.already) return NextResponse.json({ success: true, alreadyCancelled: true });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: access.event.businessProfileId,
      action: "updated",
      resourceType: "event-order",
      resourceId: result.booking.id,
      details: { eventId, reference: result.booking.reference, refundId: result.refundId, wasPaid: result.wasPaid },
    });
    return NextResponse.json({ success: true, refundId: result.refundId, wasPaid: result.wasPaid });
  } catch (error) {
    if (error instanceof Error && error.message === "ALREADY_CHECKED_IN") {
      return NextResponse.json({ error: "A ticket in this order has already been scanned at the gate, so the order cannot be cancelled." }, { status: 409 });
    }
    console.error("Cancel event order error:", error);
    return NextResponse.json({ error: "Could not cancel this order. Please try again." }, { status: 500 });
  }
}

function emptySummary() {
  return { orders: 0, tickets: 0, paidRevenue: 0, pending: 0, failed: 0, cancelled: 0, refunds: 0, checkedIn: 0 };
}
