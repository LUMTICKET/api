import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, events, ticketTypes, teamMembers } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { createAuditLog } from "@/lib/audit";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

/**
 * POST /api/events/:id/duplicate — copy an event (details + ticket types) into
 * a new DRAFT. The copy has no sales, no payment and is not published: the
 * owner edits it and pays the publishing fee on republish, like any draft.
 * Optional body: { title?, startsAt?, location? } to override the copy basics.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Please sign in again to duplicate this event." }, { status: 401 });
    const sourceId = Number((await params).id);
    if (!Number.isInteger(sourceId)) return NextResponse.json({ error: "Invalid event ID" }, { status: 400 });
    const body = await req.json().catch(() => ({}));

    const [record] = await db
      .select({ event: events, ownerId: businessProfiles.userId })
      .from(events)
      .innerJoin(businessProfiles, eq(events.businessProfileId, businessProfiles.id))
      .where(eq(events.id, sourceId))
      .limit(1);
    if (!record) return NextResponse.json({ error: "This event no longer exists." }, { status: 404 });
    if (record.ownerId !== user.ownerId) {
      const [membership] = await db
        .select({ id: teamMembers.id })
        .from(teamMembers)
        .where(and(eq(teamMembers.businessProfileId, record.event.businessProfileId), eq(teamMembers.userId, user.id), eq(teamMembers.role, "admin")))
        .limit(1);
      if (!membership) return NextResponse.json({ error: "Only the business owner or an admin can duplicate this event." }, { status: 403 });
    }

    const sourceTickets = await db.select().from(ticketTypes).where(eq(ticketTypes.eventId, sourceId));
    const startsAt = body.startsAt ? new Date(body.startsAt) : record.event.startsAt;
    if (Number.isNaN(startsAt.getTime())) return NextResponse.json({ error: "Check the new event date." }, { status: 400 });

    const copy = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(events)
        .values({
          businessProfileId: record.event.businessProfileId,
          createdBy: user.id,
          paymentId: null,
          title: body.title ? String(body.title).trim() : `${record.event.title} (copy)`,
          subtitle: record.event.subtitle,
          category: record.event.category,
          organizer: record.event.organizer,
          description: record.event.description,
          location: body.location ? String(body.location).trim() : record.event.location,
          venue: record.event.venue,
          city: record.event.city,
          countryCode: record.event.countryCode,
          startsAt,
          endsAt: null,
          image: record.event.image,
          tags: record.event.tags ?? [],
          maxPerUser: record.event.maxPerUser,
          tier: record.event.tier,
          status: "draft",
          salesPaused: false,
        })
        .returning();
      const tickets = sourceTickets.length
        ? await tx
            .insert(ticketTypes)
            .values(
              sourceTickets.map((t) => ({
                eventId: created.id,
                name: t.name,
                price: t.price,
                currency: t.currency,
                perks: t.perks ?? [],
                description: t.description ?? null,
                capacity: t.capacity,
                remaining: t.capacity,
                salesOpensAt: t.salesOpensAt ?? null,
                salesClosesAt: t.salesClosesAt ?? null,
                maxPerPurchase: t.maxPerPurchase ?? null,
              }))
            )
            .returning()
        : [];
      return { ...created, tickets };
    });

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: record.event.businessProfileId,
      action: "created",
      resourceType: "event",
      resourceId: copy.id,
      details: { duplicatedFrom: sourceId, draft: true },
    });
    return NextResponse.json(copy, { status: 201 });
  } catch (error) {
    console.error("Duplicate event error:", error);
    return NextResponse.json({ error: "Could not duplicate this event. Please try again." }, { status: 500 });
  }
}
