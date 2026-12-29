import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, businessProfiles, eventTicketInstances, events, payouts, payments, refunds, scanEvents, ticketTypes, teamMembers, users } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

interface Params { params: Promise<{ id: string }> }

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * GET /api/events/:id/report — event-level report for the owner.
 * ?format=json (default) | ?format=csv&section=orders|tickets|attendance|payments|refunds|staff
 * Only VERIFIED successful payments count as revenue. Pending money is listed
 * separately and never added to totals.
 */
export async function GET(req: NextRequest, { params }: Params) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Please sign in again to view this report." }, { status: 401 });
    const eventId = Number((await params).id);
    if (!Number.isInteger(eventId)) return NextResponse.json({ error: "Invalid event ID" }, { status: 400 });

    const [record] = await db
      .select({ event: events, ownerId: businessProfiles.userId })
      .from(events)
      .innerJoin(businessProfiles, eq(events.businessProfileId, businessProfiles.id))
      .where(eq(events.id, eventId))
      .limit(1);
    if (!record) return NextResponse.json({ error: "This event no longer exists." }, { status: 404 });
    if (record.ownerId !== user.ownerId) {
      const [membership] = await db
        .select({ id: teamMembers.id })
        .from(teamMembers)
        .where(and(eq(teamMembers.businessProfileId, record.event.businessProfileId), eq(teamMembers.userId, user.id), eq(teamMembers.role, "admin")))
        .limit(1);
      if (!membership) return NextResponse.json({ error: "Only the business owner or an admin can view this report." }, { status: 403 });
    }

    const event = record.event;
    const ticketRows = await db.select().from(ticketTypes).where(eq(ticketTypes.eventId, eventId));
    const ticketIds = ticketRows.map((t) => t.id);
    const bookingRows = ticketIds.length
      ? await db.select().from(bookings).where(inArray(bookings.ticketTypeId, ticketIds))
      : [];

    const paymentIds = bookingRows.map((b) => b.paymentId).filter((v): v is number => v != null);
    const paymentRows = paymentIds.length ? await db.select().from(payments).where(inArray(payments.id, paymentIds)) : [];
    const payById = new Map(paymentRows.map((p) => [p.id, p]));
    const payoutRows = await db.select().from(payouts).where(eq(payouts.eventId, eventId)).catch(() => [] as typeof payouts.$inferSelect[]);
    const refundRows = await db.select().from(refunds).where(eq(refunds.businessProfileId, event.businessProfileId)).catch(() => [] as (typeof refunds.$inferSelect)[]);
    const refundRefs = new Set(bookingRows.map((b) => b.reference));
    const eventRefunds = refundRows.filter((r) => refundRefs.has(r.reference));

    const instances = bookingRows.length
      ? await db
          .select()
          .from(eventTicketInstances)
          .where(inArray(eventTicketInstances.bookingId, bookingRows.map((b) => b.id)))
          .catch(() => [] as (typeof eventTicketInstances.$inferSelect)[])
      : [];
    const scans = await db.select().from(scanEvents).where(eq(scanEvents.eventId, eventId)).orderBy(desc(scanEvents.occurredAt)).limit(500).catch(() => [] as (typeof scanEvents.$inferSelect)[]);

    // Summary (paid revenue only).
    const summary = {
      ticketsAvailable: ticketRows.reduce((n, t) => n + t.capacity, 0),
      ticketsSold: 0,
      ticketsRemaining: ticketRows.reduce((n, t) => n + t.remaining, 0),
      paidRevenue: 0,
      pendingPayments: 0,
      failedPayments: 0,
      cancelledOrders: 0,
      refunds: eventRefunds.reduce((n, r) => n + r.amount, 0),
      checkedIn: instances.filter((i) => i.status === "checked-in").length,
      rejectedScans: scans.filter((s) => s.result !== "valid").length,
      commission: payoutRows.reduce((n, p) => n + p.commissionAmount, 0),
      netToOrganiser: payoutRows.reduce((n, p) => n + p.netAmount, 0),
      orders: bookingRows.length,
    };
    for (const b of bookingRows) {
      const p = b.paymentId ? payById.get(b.paymentId) : undefined;
      if (p?.status === "succeeded" && b.status !== "cancelled") {
        summary.ticketsSold += b.quantity;
        summary.paidRevenue += b.amount;
      }
      if (p?.status === "pending") summary.pendingPayments += 1;
      if (p?.status === "failed") summary.failedPayments += 1;
      if (b.status === "cancelled") summary.cancelledOrders += 1;
    }
    summary.ticketsRemaining = Math.max(0, summary.ticketsAvailable - summary.ticketsSold);

    const byTicket = ticketRows.map((t) => {
      const sold = bookingRows
        .filter((b) => b.ticketTypeId === t.id && b.status !== "cancelled" && payById.get(b.paymentId ?? -1)?.status === "succeeded")
        .reduce((n, b) => n + b.quantity, 0);
      const revenue = bookingRows
        .filter((b) => b.ticketTypeId === t.id && b.status !== "cancelled" && payById.get(b.paymentId ?? -1)?.status === "succeeded")
        .reduce((n, b) => n + b.amount, 0);
      const ids = new Set(bookingRows.filter((b) => b.ticketTypeId === t.id).map((b) => b.id));
      const attended = instances.filter((i) => ids.has(i.bookingId) && i.status === "checked-in").length;
      return { id: t.id, name: t.name, price: t.price, capacity: t.capacity, sold, remaining: t.remaining, revenue, attended };
    });

    const byMethod = ["tnm", "airtel", "card"].map((method) => {
      const rowsForMethod = bookingRows.filter((b) => payById.get(b.paymentId ?? -1)?.method === method);
      return {
        method,
        orders: rowsForMethod.length,
        succeeded: rowsForMethod.filter((b) => payById.get(b.paymentId ?? -1)?.status === "succeeded").length,
        amount: rowsForMethod
          .filter((b) => payById.get(b.paymentId ?? -1)?.status === "succeeded" && b.status !== "cancelled")
          .reduce((n, b) => n + b.amount, 0),
      };
    });

    const byEntrance = new Map<string, number>();
    for (const i of instances.filter((x) => x.status === "checked-in")) {
      const key = i.entrance || "Main gate";
      byEntrance.set(key, (byEntrance.get(key) ?? 0) + 1);
    }
    const byScanner = new Map<number, number>();
    for (const i of instances.filter((x) => x.status === "checked-in" && x.scannedBy)) {
      byScanner.set(i.scannedBy as number, (byScanner.get(i.scannedBy as number) ?? 0) + 1);
    }
    const scannerIds = [...byScanner.keys()];
    const scannerNames = scannerIds.length
      ? await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, scannerIds))
      : [];
    const scannerName = new Map(scannerNames.map((s) => [s.id, s.name || s.email]));

    const report = {
      event: {
        id: event.id,
        title: event.title,
        status: event.status,
        salesPaused: event.salesPaused,
        startsAt: event.startsAt.toISOString(),
        endsAt: event.endsAt?.toISOString() ?? null,
        location: event.location,
      },
      summary,
      byTicket,
      byPaymentMethod: byMethod,
      attendance: {
        checkedIn: summary.checkedIn,
        notYetCheckedIn: Math.max(0, summary.ticketsSold - summary.checkedIn),
        rejectedScans: summary.rejectedScans,
        byEntrance: [...byEntrance.entries()].map(([entrance, count]) => ({ entrance, count })),
        byStaff: [...byScanner.entries()].map(([id, count]) => ({ staffId: id, staff: scannerName.get(id) ?? null, count })),
      },
      soldTickets: bookingRows
        .filter((b) => b.status !== "cancelled" && payById.get(b.paymentId ?? -1)?.status === "succeeded")
        .map((b) => {
          const p = b.paymentId ? payById.get(b.paymentId) : undefined;
          const meta = ((p?.metadata ?? {}) as Record<string, unknown>);
          return {
            reference: b.reference,
            ticketName: ticketRows.find((x) => x.id === b.ticketTypeId)?.name ?? null,
            quantity: b.quantity,
            amount: b.amount,
            method: p?.method ?? null,
            paymentStatus: p?.status ?? null,
            createdAt: b.createdAt.toISOString(),
            buyerEmail: typeof meta.buyerEmail === "string" ? meta.buyerEmail : null,
            buyerPhone: typeof meta.buyerPhone === "string" ? meta.buyerPhone : null,
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      attendedTickets: instances
        .filter((i) => i.status === "checked-in")
        .map((i) => {
          const booking = bookingRows.find((b) => b.id === i.bookingId);
          return {
            ticketReference: i.reference,
            bookingReference: booking?.reference ?? null,
            ticketName: booking?.ticketTypeId ? ticketRows.find((x) => x.id === booking.ticketTypeId)?.name ?? null : null,
            checkedInAt: i.checkedInAt ? i.checkedInAt.toISOString() : null,
            entrance: i.entrance ?? null,
            scannedById: i.scannedBy ?? null,
          };
        })
        .sort((a, b) => String(b.checkedInAt ?? "").localeCompare(String(a.checkedInAt ?? ""))),
      refunds: eventRefunds.map((r) => ({
        id: r.id,
        reference: r.reference,
        amount: r.amount,
        status: r.status,
        reason: r.reason ?? null,
        requestedAt: r.requestedAt.toISOString(),
        paidAt: r.paidAt?.toISOString() ?? null,
      })),
      payouts: payoutRows.map((p) => ({
        id: p.id,
        grossAmount: p.grossAmount,
        commissionAmount: p.commissionAmount,
        netAmount: p.netAmount,
        status: p.status,
        createdAt: p.createdAt.toISOString(),
      })),
    };

    const format = (new URL(req.url).searchParams.get("format") ?? "json").toLowerCase();
    const section = (new URL(req.url).searchParams.get("section") ?? "orders").toLowerCase();
    if (format === "csv") {
      const lines: string[] = [];
      if (section === "tickets") {
        lines.push(["Ticket", "Price", "Capacity", "Sold", "Remaining", "Revenue", "Attended"].map(csvCell).join(","));
        for (const t of byTicket) lines.push([t.name, t.price, t.capacity, t.sold, t.remaining, t.revenue, t.attended].map(csvCell).join(","));
      } else if (section === "attendance") {
        lines.push(["Entrance", "Checked in"].map(csvCell).join(","));
        for (const e of report.attendance.byEntrance) lines.push([e.entrance, e.count].map(csvCell).join(","));
        lines.push("");
        lines.push(["Staff", "Scans"].map(csvCell).join(","));
        for (const s of report.attendance.byStaff) lines.push([s.staff ?? s.staffId, s.count].map(csvCell).join(","));
        lines.push("");
        lines.push(["Recent scan", "Result", "When"].map(csvCell).join(","));
        for (const s of scans.slice(0, 100)) lines.push([s.code, s.result, s.occurredAt.toISOString()].map(csvCell).join(","));
      } else if (section === "payments") {
        lines.push(["Method", "Orders", "Succeeded", "Paid amount"].map(csvCell).join(","));
        for (const m of byMethod) lines.push([m.method, m.orders, m.succeeded, m.amount].map(csvCell).join(","));
      } else if (section === "refunds") {
        lines.push(["Reference", "Amount", "Status", "Reason", "Requested"].map(csvCell).join(","));
        for (const r of report.refunds) lines.push([r.reference, r.amount, r.status, r.reason ?? "", r.requestedAt].map(csvCell).join(","));
      } else if (section === "staff") {
        lines.push(["Staff", "Scans"].map(csvCell).join(","));
        for (const s of report.attendance.byStaff) lines.push([s.staff ?? s.staffId, s.count].map(csvCell).join(","));
      } else if (section === "sold") {
        lines.push(["Order reference", "Ticket", "Quantity", "Amount", "Method", "Payment status", "Buyer email", "Buyer phone", "Bought at"].map(csvCell).join(","));
        for (const s of report.soldTickets) lines.push([s.reference, s.ticketName ?? "", s.quantity, s.amount, s.method ?? "", s.paymentStatus ?? "", s.buyerEmail ?? "", s.buyerPhone ?? "", s.createdAt].map(csvCell).join(","));
      } else if (section === "attended") {
        lines.push(["Ticket reference", "Order reference", "Ticket", "Checked in at", "Entrance", "Scanned by"].map(csvCell).join(","));
        for (const a of report.attendedTickets) lines.push([a.ticketReference, a.bookingReference ?? "", a.ticketName ?? "", a.checkedInAt ?? "", a.entrance ?? "", a.scannedById ?? ""].map(csvCell).join(","));
      } else {
        lines.push(["Order reference", "Ticket", "Quantity", "Amount", "Status", "Payment status", "Method", "Checked in"].map(csvCell).join(","));
        for (const b of bookingRows) {
          const p = b.paymentId ? payById.get(b.paymentId) : undefined;
          const mine = instances.filter((i) => i.bookingId === b.id);
          lines.push([
            b.reference,
            ticketRows.find((t) => t.id === b.ticketTypeId)?.name ?? "",
            b.quantity,
            b.amount,
            b.status,
            p?.status ?? "",
            p?.method ?? "",
            mine.filter((i) => i.status === "checked-in").length,
          ].map(csvCell).join(","));
        }
      }
      return new NextResponse(lines.join("\n"), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="event-${eventId}-${section}.csv"`,
        },
      });
    }

    return NextResponse.json(report);
  } catch (error) {
    console.error("Event report error:", error);
    return NextResponse.json({ error: "Could not build this report. Please try again." }, { status: 500 });
  }
}
