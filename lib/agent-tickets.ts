import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, events, parcels, payments, schedules, vehicles } from "@/drizzle/schema";
import { decodeDataUrl } from "@/lib/poster";
import { readBusIntent, readIntent } from "@/lib/purchase";
import { isParcelShipmentPayment } from "@/lib/parcels";
import type { TicketData } from "@/lib/ticket-image";

const money = (n: number, currency: string) => `${currency} ${n.toLocaleString("en-US")}`;
const when = (d: Date) => d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Blantyre" });

function storedPhoto(value?: string | null) {
  if (!value) return undefined;
  const decoded = decodeDataUrl(value);
  return decoded ? { dataUrl: value, contentType: decoded.contentType } : undefined;
}

/**
 * Ticket artwork data for one paid sale of an agent, found by booking reference (or payment id).
 * Returns null when the booking does not exist or does not belong to the agent.
 */
export async function buildAgentTickets(reference: string, userId: number, paymentId?: number) {
  const where = paymentId ? eq(bookings.paymentId, paymentId) : eq(bookings.reference, reference);
  const [booking] = await db.select().from(bookings).where(where).limit(1);
  if (!booking || booking.userId !== userId) return null;

  // A parcel sale creates a "PARCEL-..." booking without a payment_id. Find its payment through the parcel.
  let paidBy = booking.paymentId;
  if (!paidBy && booking.kind === "parcel") {
    const parcelRef = booking.reference.replace(/^PARCEL-/, "");
    const [parcel] = await db.select({ paymentId: parcels.paymentId }).from(parcels).where(eq(parcels.reference, parcelRef)).limit(1);
    paidBy = parcel?.paymentId ?? null;
  }
  if (!paidBy) return null;
  const [payment] = await db.select().from(payments).where(eq(payments.id, paidBy)).limit(1);
  if (!payment || payment.status !== "succeeded") return null;

  const out: { reference: string; seat?: string; data: TicketData }[] = [];
  const total = money(booking.amount, booking.currency);
  const busIntent = readBusIntent(payment.metadata);
  const evIntent = readIntent(payment.metadata);

  if (isParcelShipmentPayment(payment.metadata)) {
    const [parcel] = await db.select().from(parcels).where(eq(parcels.paymentId, payment.id)).limit(1);
    if (parcel) {
      const meta = (payment.metadata ?? {}) as Record<string, unknown>;
      const intent = meta.intent as { serviceName?: string } | undefined;
      const weight = parcel.weightKg ? `${Number(parcel.weightKg)} kg` : `${booking.quantity} parcel`;
      out.push({
        reference: parcel.reference,
        data: {
          group: "Parcels",
          title: `${parcel.origin} → ${parcel.destination}`,
          subtitle: intent?.serviceName ?? booking.detail ?? undefined,
          place: parcel.recipientName ? `To ${parcel.recipientName}` : parcel.destination,
          when: when(parcel.pickupDate ?? parcel.createdAt),
          quantity: 1,
          admitLabel: "Weight",
          admitText: weight,
          scanText: "Scan to track this parcel",
          total,
          reference: parcel.reference,
        },
      });
    }
  } else if (busIntent) {
    const [trip] = await db
      .select({ image: schedules.image, vehicleId: schedules.vehicleId })
      .from(schedules)
      .where(eq(schedules.id, busIntent.scheduleId))
      .limit(1);
    let tripPhoto = storedPhoto(trip?.image);
    if (!tripPhoto && trip?.vehicleId) {
      const [bus] = await db.select({ photoUrl: vehicles.photoUrl }).from(vehicles).where(eq(vehicles.id, trip.vehicleId)).limit(1);
      tripPhoto = storedPhoto(bus?.photoUrl);
    }
    const instanceResult = await db.execute(sql`
      SELECT reference, seat FROM bus_ticket_instances
      WHERE bus_booking_id = (SELECT id FROM bus_bookings WHERE reference = ${booking.reference} LIMIT 1)
      ORDER BY id ASC
    `);
    const instances = instanceResult as unknown as { reference: string; seat: string }[];
    const base = {
      group: "Buses",
      title: busIntent.routeTitle,
      subtitle: busIntent.operator,
      photo: tripPhoto,
      place: `Departs ${busIntent.routeTitle.split("→")[0].trim()}`,
      when: when(booking.scheduledFor ?? new Date()),
    };
    if (instances.length) {
      const eachTotal = money(Math.round(booking.amount / instances.length), booking.currency);
      for (const instance of instances) {
        out.push({
          reference: instance.reference,
          seat: instance.seat,
          data: { ...base, quantity: 1, seats: [instance.seat], total: eachTotal, reference: instance.reference },
        });
      }
    } else {
      out.push({
        reference: booking.reference,
        data: { ...base, quantity: busIntent.seats.length, seats: busIntent.seats, total, reference: booking.reference },
      });
    }
  } else if (evIntent) {
    const [ev] = await db.select().from(events).where(eq(events.id, evIntent.eventId)).limit(1);
    const instanceResult = await db.execute(sql`SELECT reference FROM event_ticket_instances WHERE booking_id = ${booking.id} ORDER BY id ASC`);
    const references = (instanceResult as unknown as { reference: string }[]).map((row) => row.reference);
    const refs = references.length ? references : [booking.reference];
    const base = {
      group: "Events",
      title: ev?.title ?? evIntent.eventTitle,
      photo: storedPhoto(ev?.image),
      subtitle: ev?.subtitle ?? undefined,
      place: ev?.location ?? "See event page",
      when: when(booking.scheduledFor ?? new Date()),
      quantity: 1,
      total: money(Math.round(booking.amount / refs.length), booking.currency),
    };
    for (const reference of refs) out.push({ reference, data: { ...base, reference } });
  }
  return { booking, payment, tickets: out };
}
