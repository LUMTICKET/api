import { NextRequest, NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { bookings, businessProfiles, events, payouts, teamMembers, ticketTypes } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { createAuditLog } from "@/lib/audit";
import { publicPosterUrl, validatePoster } from "@/lib/poster";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { eventTicketRow, validateEventTicket, type EventTicketInput } from "@/lib/event-tickets";

const categories = ["event", "bus", "flight", "tourism"] as const;
interface TicketInput { id?: number; name?: string; price?: number; currency?: string; perks?: string[]; description?: string | null; capacity?: number; remaining?: number; salesOpensAt?: string | null; salesClosesAt?: string | null; maxPerPurchase?: number | null; }
interface Params { params: Promise<{ id: string }> }

async function getEventAdmin(eventId: number, userId: number) {
  const [record] = await db.select({ event: events, profileUserId: businessProfiles.userId })
    .from(events)
    .innerJoin(businessProfiles, eq(events.businessProfileId, businessProfiles.id))
    .where(eq(events.id, eventId)).limit(1);
  if (!record) return null;
  if (record.profileUserId === userId) return record;

  const [membership] = await db.select({ id: teamMembers.id })
    .from(teamMembers)
    .where(and(
      eq(teamMembers.businessProfileId, record.event.businessProfileId),
      eq(teamMembers.userId, userId),
      eq(teamMembers.role, "admin")
    )).limit(1);
  return membership ? record : null;
}

export async function PUT(req: NextRequest, { params }: Params) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const eventId = Number((await params).id);
    if (!Number.isInteger(eventId)) return NextResponse.json({ error: "Invalid event ID" }, { status: 400 });
    const access = await getEventAdmin(eventId, user.ownerId);
    if (!access) return NextResponse.json({ error: "Event not found or admin access required" }, { status: 404 });

    const body = await req.json();
    // The publishing fee was paid when the listing was created, so the owner can edit it free.
    // "republish" (POST /api/events/{id}/republish) is only for a listing that was cancelled.
    const category = body.category ?? access.event.category;
    if (!categories.includes(category)) return NextResponse.json({ error: "category must be event, bus, flight, or tourism" }, { status: 400 });

    // image: omitted = keep, null/"" = remove, data URL = replace.
    let image = access.event.image;
    const keepsExisting = typeof body.image === "string" && body.image.startsWith("/api/events/");
    if (body.image !== undefined && !keepsExisting) {
      const poster = validatePoster(body.image);
      if (!poster.ok) return NextResponse.json({ error: poster.error }, { status: 400 });
      image = poster.value;
    }

    const startsAt = body.startsAt || body.date ? new Date(body.startsAt ?? body.date) : access.event.startsAt;
    if (Number.isNaN(startsAt.getTime())) return NextResponse.json({ error: "Invalid startsAt" }, { status: 400 });
    if (body.endsAt) {
      const endsAt = new Date(body.endsAt);
      if (Number.isNaN(endsAt.getTime()) || endsAt < startsAt) return NextResponse.json({ error: "Invalid event end date" }, { status: 400 });
    }
    if (body.title !== undefined && !String(body.title).trim()) return NextResponse.json({ error: "The event needs a title" }, { status: 400 });
    if (body.location !== undefined && !String(body.location).trim()) return NextResponse.json({ error: "The event needs a location" }, { status: 400 });

    const updated = await db.transaction(async (transaction) => {
      const [event] = await transaction.update(events).set({
        title: body.title !== undefined ? String(body.title).trim() : access.event.title,
        subtitle: body.subtitle !== undefined ? body.subtitle : access.event.subtitle,
        category,
        organizer: body.organizer !== undefined ? body.organizer : access.event.organizer,
        description: body.description !== undefined ? body.description : access.event.description,
        location: body.location !== undefined ? String(body.location).trim() : access.event.location,
        venue: body.venue !== undefined ? body.venue : access.event.venue,
        city: body.city !== undefined ? body.city : access.event.city,
        countryCode: body.countryCode !== undefined ? body.countryCode : access.event.countryCode,
        tags: Array.isArray(body.tags) ? body.tags.map(String) : access.event.tags,
        maxPerUser:
          body.maxPerUser !== undefined && Number.isInteger(Number(body.maxPerUser))
            ? Number(body.maxPerUser)
            : access.event.maxPerUser,
        status: body.status === "draft" ? "draft" : body.status === "cancelled" ? "cancelled" : access.event.status,
        salesPaused: body.salesPaused !== undefined ? Boolean(body.salesPaused) : access.event.salesPaused,
        startsAt,
        endsAt: body.endsAt === null ? null : body.endsAt ? new Date(body.endsAt) : access.event.endsAt,
        image,
        updatedAt: new Date(),
      }).where(eq(events.id, eventId)).returning();

      // Ticket types can be edited too, but capacity can never drop below what is already sold.
      const incoming = Array.isArray(body.tickets) ? (body.tickets as TicketInput[]) : null;
      if (incoming) {
        const existingTickets = await transaction.select().from(ticketTypes).where(eq(ticketTypes.eventId, eventId));
        for (const ticket of incoming) {
          const problem = validateEventTicket(ticket as EventTicketInput);
          if (problem) throw new Error(problem);
          const price = Number(ticket.price);
          const current = ticket.id ? existingTickets.find((row) => row.id === Number(ticket.id)) : undefined;
          if (current) {
            const sold = Math.max(0, current.capacity - current.remaining);
            const capacity = ticket.capacity !== undefined ? Number(ticket.capacity) : current.capacity;
            if (!Number.isInteger(capacity) || capacity < sold) {
              throw new Error(`The capacity of "${current.name}" cannot be less than the ${sold} already sold`);
            }
            const rowPatch = eventTicketRow(ticket as EventTicketInput);
            await transaction
              .update(ticketTypes)
              .set({
                name: rowPatch.name,
                price,
                currency: rowPatch.currency,
                perks: Array.isArray(ticket.perks) ? ticket.perks.map(String) : current.perks,
                description: ticket.description !== undefined ? rowPatch.description : current.description,
                salesOpensAt: ticket.salesOpensAt !== undefined ? rowPatch.salesOpensAt : current.salesOpensAt,
                salesClosesAt: ticket.salesClosesAt !== undefined ? rowPatch.salesClosesAt : current.salesClosesAt,
                maxPerPurchase: ticket.maxPerPurchase !== undefined ? rowPatch.maxPerPurchase : current.maxPerPurchase,
                capacity,
                remaining: capacity - sold,
              })
              .where(eq(ticketTypes.id, current.id));
          } else {
            const capacity = Number(ticket.capacity);
            if (!Number.isInteger(capacity) || capacity <= 0) throw new Error("A new ticket needs a positive capacity");
            const rowPatch = eventTicketRow(ticket as EventTicketInput);
            await transaction.insert(ticketTypes).values({
              eventId,
              ...rowPatch,
              capacity,
              remaining: capacity,
            });
          }
        }
        // A ticket type that had sales is kept, so the paid bookings stay valid.
        const kept = new Set(incoming.map((ticket) => Number(ticket.id)).filter(Boolean));
        for (const row of existingTickets) {
          if (kept.has(row.id)) continue;
          const sold = Math.max(0, row.capacity - row.remaining);
          if (sold > 0) continue;
          const ticketBookings = await transaction
            .select({ id: bookings.id })
            .from(bookings)
            .where(eq(bookings.ticketTypeId, row.id))
            .limit(1);
          if (ticketBookings.length) continue;
          await transaction.delete(ticketTypes).where(eq(ticketTypes.id, row.id));
        }
      }

      const tickets = await transaction.select().from(ticketTypes).where(eq(ticketTypes.eventId, eventId));
      return { ...event, tickets };
    });

    await createAuditLog({ actorUserId: user.id, businessProfileId: access.event.businessProfileId, action: "updated", resourceType: "event", resourceId: eventId, details: { contentEdited: true } });
    return NextResponse.json({ ...updated, image: publicPosterUrl(updated.id, updated.image, updated.updatedAt) });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith("Each ticket") || error.message.startsWith("The capacity") || error.message.startsWith("A new ticket") || error.message.startsWith("Maximum") || error.message.startsWith("Sales") || error.message.startsWith("Check"))
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Update event error:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function GET(req: NextRequest, { params }: Params) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const eventId = Number((await params).id);
    const access = await getEventAdmin(eventId, user.ownerId);
    if (!access) return NextResponse.json({ error: "Event not found" }, { status: 404 });
    const tickets = await db.select().from(ticketTypes).where(eq(ticketTypes.eventId, eventId));
    return NextResponse.json({ ...access.event, image: publicPosterUrl(access.event.id, access.event.image, access.event.updatedAt), tickets });
  } catch (error) {
    console.error("Get event error:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}


/** DELETE /api/events/:id. Events with paid tickets are safely cancelled instead of erasing financial history. */
export async function DELETE(req: NextRequest, { params }: Params) {
  try {
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const eventId = Number((await params).id);
    if (!Number.isInteger(eventId)) return NextResponse.json({ error: "Invalid event ID" }, { status: 400 });
    const access = await getEventAdmin(eventId, user.ownerId);
    if (!access) return NextResponse.json({ error: "Event not found or admin access required" }, { status: 404 });

    const ticketRows = await db.select({ id: ticketTypes.id }).from(ticketTypes).where(eq(ticketTypes.eventId, eventId));
    const ticketIds = ticketRows.map((row) => row.id);
    const paidBookings = ticketIds.length
      ? await db.select({ id: bookings.id }).from(bookings).where(inArray(bookings.ticketTypeId, ticketIds)).limit(1)
      : [];
    const payoutRows = await db.select({ id: payouts.id }).from(payouts).where(eq(payouts.eventId, eventId)).limit(1);

    if (paidBookings.length || payoutRows.length) {
      const [cancelled] = await db.update(events).set({ status: "cancelled", updatedAt: new Date() }).where(eq(events.id, eventId)).returning();
      await createAuditLog({ actorUserId: user.id, businessProfileId: access.event.businessProfileId, action: "updated", resourceType: "event", resourceId: eventId, details: { status: "cancelled", reason: "Protected paid-ticket financial history" } });
      return NextResponse.json({ success: true, deleted: false, cancelled: true, event: cancelled, message: "This event has paid ticket history, so it was cancelled rather than permanently deleted." });
    }

    await db.delete(events).where(eq(events.id, eventId));
    await createAuditLog({ actorUserId: user.id, businessProfileId: access.event.businessProfileId, action: "deleted", resourceType: "event", resourceId: eventId, details: { title: access.event.title } });
    return NextResponse.json({ success: true, deleted: true });
  } catch (error) {
    console.error("Delete event error:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
