import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq, gt, ilike, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles, events, ticketTypes } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { publicPosterUrl } from "@/lib/poster";
import { isWithinSalesWindow } from "@/lib/event-tickets";

/**
 * GET /api/catalog/events — public event listing across all operators.
 * Query: ?country=MW&q=food&city=Lilongwe&date=2026-05-01 — only published, future, non-paused events; each
 * row gains derived status (on-sale | selling-fast | sold-out) and fromPrice.
 * Ticket types outside their sales window are not sold, so they are hidden here.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();

    const { searchParams } = new URL(req.url);
    const country = searchParams.get("country")?.trim().toUpperCase();
    const q = searchParams.get("q")?.trim();
    const city = searchParams.get("city")?.trim();
    const date = searchParams.get("date")?.trim();

    const conditions = [
      eq(events.status, "published"),
      eq(events.salesPaused, false),
      gt(events.startsAt, new Date()),
      eq(businessProfiles.isVerified, true),
      eq(businessProfiles.accountStatus, "active"),
    ];
    if (country) conditions.push(eq(events.countryCode, country));
    if (q) {
      conditions.push(
        or(
          ilike(events.title, `%${q}%`),
          ilike(events.venue, `%${q}%`),
          ilike(events.city, `%${q}%`)
        )!
      );
    }
    if (city) {
      conditions.push(
        or(
          ilike(events.city, `%${city}%`),
          ilike(events.venue, `%${city}%`),
          ilike(events.location, `%${city}%`)
        )!
      );
    }
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      conditions.push(sql`(${events.startsAt})::date = ${date}::date`);
    }

    const rows = await db
      .select({
        id: events.id,
        title: events.title,
        subtitle: events.subtitle,
        category: events.category,
        organizer: events.organizer,
        location: events.location,
        venue: events.venue,
        city: events.city,
        countryCode: events.countryCode,
        startsAt: events.startsAt,
        image: events.image,
        updatedAt: events.updatedAt,
        maxPerUser: events.maxPerUser,
        operator: businessProfiles.businessName,
      })
      .from(events)
      .innerJoin(businessProfiles, eq(events.businessProfileId, businessProfiles.id))
      .where(and(...conditions))
      .orderBy(asc(events.startsAt));

    const ticketRows = await db
      .select()
      .from(ticketTypes)
      .where(gt(ticketTypes.remaining, 0));

    const byEvent = new Map<number, typeof ticketRows>();
    for (const ticket of ticketRows) {
      const list = byEvent.get(ticket.eventId) ?? [];
      list.push(ticket);
      byEvent.set(ticket.eventId, list);
    }

    const catalog = rows.map((event) => {
      const tickets = (byEvent.get(event.id) ?? []).filter((t) => isWithinSalesWindow(t));
      const capacity = tickets.reduce((sum, t) => sum + t.capacity, 0);
      const remaining = tickets.reduce((sum, t) => sum + t.remaining, 0);
      const status =
        capacity === 0 || remaining === 0
          ? "sold-out"
          : remaining / capacity <= 0.2
            ? "selling-fast"
            : "on-sale";
      const { updatedAt, ...rest } = event;
      return {
        ...rest,
        image: publicPosterUrl(event.id, event.image, updatedAt),
        fromPrice: tickets.length ? Math.min(...tickets.map((t) => t.price)) : null,
        currency: tickets[0]?.currency ?? "MWK",
        tickets: tickets.map((t) => ({
          id: t.id,
          name: t.name,
          price: t.price,
          currency: t.currency,
          remaining: t.remaining,
          capacity: t.capacity,
          perks: t.perks ?? [],
          description: t.description ?? null,
          salesOpensAt: t.salesOpensAt ?? null,
          salesClosesAt: t.salesClosesAt ?? null,
          maxPerPurchase: t.maxPerPurchase ?? null,
        })),
        status,
      };
    });

    return NextResponse.json({ events: catalog });
  } catch (err) {
    console.error("Catalog events error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
