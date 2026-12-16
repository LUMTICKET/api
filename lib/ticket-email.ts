import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, events, payments, schedules, users, vehicles } from "@/drizzle/schema";
import { sendTicketEmail } from "@/lib/email";
import { decodeDataUrl } from "@/lib/poster";
import { readBusIntent, readIntent } from "@/lib/purchase";
import { renderTicketPng, type TicketData } from "@/lib/ticket-image";

const money = (n: number, currency: string) => `${currency} ${n.toLocaleString("en-US")}`;
const when = (d: Date) => d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Blantyre" });

/** The uploaded ticket photo stored in the database, ready to draw on the ticket. */
function storedPhoto(value?: string | null): { dataUrl: string; contentType: string } | undefined {
  if (!value) return undefined;
  const decoded = decodeDataUrl(value);
  return decoded ? { dataUrl: value, contentType: decoded.contentType } : undefined;
}

/**
 * Emails the buyer their ticket (as an image) once the booking exists. Safe to call from the webhook,
 * the buyer's status poll, or both: the payment row records the claim and the send, so it goes out once.
 * Returns true when the ticket has been (or is being) emailed.
 */
export async function emailTicketForPayment(paymentId: number): Promise<boolean> {
  const [payment] = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  if (!payment || payment.status !== "succeeded") return false;
  const meta = (payment.metadata ?? {}) as Record<string, unknown>;
  if (meta.ticketEmailedAt) return true;

  let to = typeof meta.buyerEmail === "string" ? meta.buyerEmail : "";
  if (!to) {
    const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, payment.userId)).limit(1);
    to = u?.email ?? "";
  }
  if (!to) return false;

  const [booking] = await db.select().from(bookings).where(eq(bookings.paymentId, payment.id)).limit(1);
  if (!booking) return false;

  // Claim the send (a claim older than 2 minutes is treated as a crashed attempt and can be retaken).
  const claim = JSON.stringify({ ticketEmailClaimedAt: new Date().toISOString() });
  const claimed = await db
    .update(payments)
    .set({ metadata: sql`coalesce(${payments.metadata}, '{}'::jsonb) || ${claim}::jsonb` })
    .where(
      and(
        eq(payments.id, payment.id),
        sql`(${payments.metadata}->>'ticketEmailedAt') IS NULL AND ((${payments.metadata}->>'ticketEmailClaimedAt') IS NULL OR (${payments.metadata}->>'ticketEmailClaimedAt')::timestamptz < now() - interval '2 minutes')`,
      ),
    )
    .returning({ id: payments.id });
  if (!claimed.length) return !!meta.ticketEmailClaimedAt; // someone else is sending it right now

  try {
    let ticket: TicketData | null = null;
    let individualTickets: { reference: string; inlinePng?: Buffer; attachmentPng?: Buffer }[] = [];
    const total = money(booking.amount, booking.currency);
    const busIntent = readBusIntent(payment.metadata);
    const evIntent = readIntent(payment.metadata);
    if (busIntent) {
      // The trip photo the operator uploaded (stored in the database), else the bus photo, else no photo.
      const [trip] = await db
        .select({ image: schedules.image, vehicleId: schedules.vehicleId })
        .from(schedules)
        .where(eq(schedules.id, busIntent.scheduleId))
        .limit(1);
      let tripPhoto = storedPhoto(trip?.image);
      if (!tripPhoto && trip?.vehicleId) {
        const [bus] = await db
          .select({ photoUrl: vehicles.photoUrl })
          .from(vehicles)
          .where(eq(vehicles.id, trip.vehicleId))
          .limit(1);
        tripPhoto = storedPhoto(bus?.photoUrl);
      }
      const instanceResult = await db.execute(sql`
        SELECT reference, seat FROM bus_ticket_instances
        WHERE bus_booking_id = (SELECT id FROM bus_bookings WHERE reference = ${booking.reference} LIMIT 1)
        ORDER BY id ASC
      `);
      const instances = instanceResult as unknown as { reference: string; seat: string }[];
      if (instances.length) {
        const eachTotal = money(Math.round(booking.amount / instances.length), booking.currency);
        for (const instance of instances) {
          const data: TicketData = {
            group: "Buses", title: busIntent.routeTitle, subtitle: busIntent.operator, photo: tripPhoto,
            place: `Departs ${busIntent.routeTitle.split("→")[0].trim()}`,
            when: when(booking.scheduledFor), quantity: 1, seats: [instance.seat],
            total: eachTotal, reference: instance.reference,
          };
          const [inlinePng, attachmentPng] = await Promise.all([
            renderTicketPng(data, "tall"), renderTicketPng(data, "wide"),
          ]);
          individualTickets.push({ reference: instance.reference, inlinePng, attachmentPng });
        }
        ticket = {
          group: "Buses", title: busIntent.routeTitle, subtitle: busIntent.operator, photo: tripPhoto,
          place: `Departs ${busIntent.routeTitle.split("→")[0].trim()}`,
          when: when(booking.scheduledFor), quantity: instances.length,
          seats: instances.map((instance) => instance.seat), total, reference: instances[0].reference,
        };
      } else {
        ticket = {
          group: "Buses", title: busIntent.routeTitle, subtitle: busIntent.operator, photo: tripPhoto,
          place: `Departs ${busIntent.routeTitle.split("→")[0].trim()}`,
          when: when(booking.scheduledFor), quantity: busIntent.seats.length,
          seats: busIntent.seats, total, reference: booking.reference,
        };
      }
    } else if (evIntent) {
      const [ev] = await db.select().from(events).where(eq(events.id, evIntent.eventId)).limit(1);
      const instanceResult = await db.execute(sql`
        SELECT reference FROM event_ticket_instances WHERE booking_id = ${booking.id} ORDER BY id ASC
      `);
      const references = (instanceResult as unknown as { reference: string }[]).map((row) => row.reference);
      // Older bookings have no ticket-instance rows; retain their original single booking QR.
      const refs = references.length ? references : [booking.reference];
      const base: Omit<TicketData, "reference"> = {
        group: "Events", title: ev?.title ?? evIntent.eventTitle, photo: storedPhoto(ev?.image),
        subtitle: ev?.subtitle ?? undefined, place: ev?.location ?? "See event page",
        when: when(booking.scheduledFor), quantity: 1,
        total: money(Math.round(booking.amount / refs.length), booking.currency),
      };
      for (const reference of refs) {
        const data = { ...base, reference };
        const [inlinePng, attachmentPng] = await Promise.all([
          renderTicketPng(data, "tall"), renderTicketPng(data, "wide"),
        ]);
        individualTickets.push({ reference, inlinePng, attachmentPng });
      }
      ticket = { ...base, quantity: refs.length, total, reference: refs[0] };
    }
    if (!ticket) throw new Error("Unknown purchase type");

    // Event orders are delivered as one independently scannable image/attachment per ticket.
    // Bus orders retain their existing multi-seat boarding ticket.
    if (!individualTickets.length) {
      try {
        const [inlinePng, attachmentPng] = await Promise.all([
          renderTicketPng(ticket, "tall"), renderTicketPng(ticket, "wide"),
        ]);
        individualTickets = [{ reference: ticket.reference, inlinePng, attachmentPng }];
      } catch (err) {
        console.error("Ticket image render failed; sending the email without it:", err);
      }
    }

    await sendTicketEmail({
      to,
      reference: ticket.reference,
      title: evIntent ? `${ticket.title} — ${evIntent.ticketName}` : ticket.title,
      when: ticket.when,
      place: ticket.place,
      admits: ticket.seats?.length ? `Seat ${ticket.seats.join(", ")}` : `${ticket.quantity} ${ticket.quantity > 1 ? "tickets" : "ticket"}`,
      total: total,
      tickets: individualTickets,
    });

    const done = JSON.stringify({ ticketEmailedAt: new Date().toISOString() });
    await db
      .update(payments)
      .set({ metadata: sql`coalesce(${payments.metadata}, '{}'::jsonb) || ${done}::jsonb` })
      .where(eq(payments.id, payment.id));
    return true;
  } catch (err) {
    console.error("Failed to email ticket:", err);
    // Release the claim so the next poll / webhook retry can try again.
    await db
      .update(payments)
      .set({ metadata: sql`coalesce(${payments.metadata}, '{}'::jsonb) - 'ticketEmailClaimedAt'` })
      .where(eq(payments.id, payment.id));
    return false;
  }
}
