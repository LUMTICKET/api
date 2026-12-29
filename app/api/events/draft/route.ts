import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, events, ticketTypes } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { createAuditLog } from "@/lib/audit";
import { eventTierFor } from "@/lib/fees";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { publicPosterUrl, validatePoster } from "@/lib/poster";
import { eventTicketRow, validateEventTicket, type EventTicketInput } from "@/lib/event-tickets";

/**
 * POST /api/events/draft — save an event WITHOUT publishing and WITHOUT paying
 * the publishing fee. The fee is only paid later, on POST /api/events/:id/republish
 * (which also flips a draft to published). Every owner must own the business profile.
 * Body: { businessProfileId, title, location, startsAt, tickets: [...] }
 */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Please sign in again to save this draft." }, { status: 401 });

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return NextResponse.json({ error: "The draft request was empty. Please try again." }, { status: 400 });

    const businessProfileId = Number(body.businessProfileId);
    const startsAt = new Date(body.startsAt ?? body.date);
    const tickets = (Array.isArray(body.tickets) ? body.tickets : body.tiers) as EventTicketInput[] | undefined;

    if (!businessProfileId || !String(body.title ?? "").trim() || !String(body.location ?? "").trim() || Number.isNaN(startsAt.getTime())) {
      return NextResponse.json({ error: "Add a title, location and a valid date before saving the draft." }, { status: 400 });
    }
    if (!tickets?.length) return NextResponse.json({ error: "Add at least one ticket type before saving the draft." }, { status: 400 });
    for (const ticket of tickets) {
      const problem = validateEventTicket(ticket, { requireCapacity: true });
      if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    }
    if (body.endsAt) {
      const endsAt = new Date(body.endsAt);
      if (Number.isNaN(endsAt.getTime()) || endsAt < startsAt) {
        return NextResponse.json({ error: "The event end date must be after the start date." }, { status: 400 });
      }
    }
    const allowed = ["event", "bus", "flight", "tourism"];
    if (body.category !== undefined && !allowed.includes(body.category)) {
      return NextResponse.json({ error: "category must be event, bus, flight, or tourism" }, { status: 400 });
    }
    const poster = validatePoster(body.image);
    if (!poster.ok) return NextResponse.json({ error: poster.error }, { status: 400 });

    const [profile] = await db
      .select()
      .from(businessProfiles)
      .where(and(eq(businessProfiles.id, businessProfileId), eq(businessProfiles.userId, user.ownerId)))
      .limit(1);
    if (!profile) return NextResponse.json({ error: "Business profile not found or not owned by you." }, { status: 404 });

    const normalized = tickets.map((ticket) => ({
      ...eventTicketRow(ticket),
      capacity: Number(ticket.capacity),
      remaining: Number(ticket.capacity),
    }));
    const tier = eventTierFor({
      totalCapacity: normalized.reduce((n, t) => n + t.capacity, 0),
      maxTicketPrice: Math.max(...normalized.map((t) => t.price)),
    });

    const event = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(events)
        .values({
          businessProfileId,
          createdBy: user.id,
          // No fee was paid yet. Drafts have no payment until republish spends one.
          paymentId: null,
          title: String(body.title).trim(),
          subtitle: body.subtitle ?? null,
          category: body.category ?? "event",
          organizer: body.organizer ?? profile.businessName,
          description: body.description ?? null,
          location: String(body.location).trim(),
          venue: body.venue ?? null,
          city: body.city ?? null,
          countryCode: body.countryCode ?? null,
          startsAt,
          endsAt: body.endsAt ? new Date(body.endsAt) : null,
          image: poster.value,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          maxPerUser: Number.isInteger(Number(body.maxPerUser)) ? Number(body.maxPerUser) : 5,
          tier,
          status: "draft",
          salesPaused: false,
        })
        .returning();
      const createdTickets = await tx
        .insert(ticketTypes)
        .values(normalized.map((ticket) => ({ ...ticket, eventId: created.id })))
        .returning();
      return { ...created, tickets: createdTickets };
    });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId,
      action: "created",
      resourceType: "event",
      resourceId: event.id,
      details: { draft: true, ticketTypeCount: event.tickets.length, tier },
    });

    return NextResponse.json({ ...event, image: publicPosterUrl(event.id, event.image, event.updatedAt) }, { status: 201 });
  } catch (error) {
    console.error("Save draft error:", error);
    return NextResponse.json({ error: "Could not save the draft. Please try again." }, { status: 500 });
  }
}
