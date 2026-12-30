import { NextRequest, NextResponse } from "next/server";
import { and, eq, gte, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { posTransactions, retailChannels, tillSessions } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId, makeReference } from "@/lib/ownership";
import { channelTypeLabel } from "@/lib/admin-labels";

const saleKinds = ["bus-ticket", "parcel", "event-ticket"] as const;
const saleMethods = ["cash", "mobile-money"] as const;

/**
 * Admin POS view for counters and retailers.
 * GET  /api/admin/pos?channelId=<id> — channels with their open till and today's
 *      sales, plus recent POS transactions.
 * POST /api/admin/pos — { action, channelId, ... }:
 *      action "open-till"  { channelId, openingFloat?, limitAmount? }
 *      action "close-till" { channelId }
 *      action "sale"       { channelId, kind, amount, method? } (needs an open till)
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rawChannel = new URL(req.url).searchParams.get("channelId");
    let channelId: number | null = null;
    if (rawChannel) {
      channelId = parseId(rawChannel);
      if (!channelId) return NextResponse.json({ error: "channelId is invalid" }, { status: 400 });
    }

    const channels = await db.execute<{
      id: number;
      name: string;
      kind: string;
      location: string | null;
      city: string | null;
      status: string;
      business_profile_id: number | null;
      business_name: string | null;
      open_till_id: number | null;
      till_opened_at: string | Date | null;
      opening_float: number | null;
      limit_amount: number | null;
      till_currency: string | null;
      today_cash: string;
      today_mobile: string;
      today_count: string;
    }>(sql`
      SELECT rc."id", rc."name", rc."kind", rc."location", rc."city", rc."status",
        rc."business_profile_id", bp."business_name",
        t."id" AS open_till_id, t."opened_at" AS till_opened_at, t."opening_float", t."limit_amount",
        t."currency" AS till_currency,
        (SELECT COALESCE(SUM(x."amount"), 0) FROM "pos_transactions" x
          WHERE x."channel_id" = rc."id" AND x."occurred_at" >= date_trunc('day', now())
            AND x."method" = 'cash')::text AS today_cash,
        (SELECT COALESCE(SUM(x."amount"), 0) FROM "pos_transactions" x
          WHERE x."channel_id" = rc."id" AND x."occurred_at" >= date_trunc('day', now())
            AND x."method" = 'mobile-money')::text AS today_mobile,
        (SELECT COUNT(*) FROM "pos_transactions" x
          WHERE x."channel_id" = rc."id" AND x."occurred_at" >= date_trunc('day', now()))::text AS today_count
      FROM "retail_channels" rc
      LEFT JOIN "business_profiles" bp ON bp."id" = rc."business_profile_id"
      LEFT JOIN LATERAL (
        SELECT ts."id", ts."opened_at", ts."opening_float", ts."limit_amount", ts."currency"
        FROM "till_sessions" ts
        WHERE ts."channel_id" = rc."id" AND ts."closed_at" IS NULL
        ORDER BY ts."opened_at" DESC
        LIMIT 1
      ) t ON true
      ORDER BY rc."created_at" DESC
    `);

    const transactions = await db.execute<{
      id: number;
      reference: string | null;
      kind: string;
      amount: number;
      currency: string;
      method: string;
      occurred_at: string | Date;
      channel_id: number | null;
      channel_name: string | null;
      business_name: string | null;
    }>(sql`
      SELECT x."id", x."reference", x."kind", x."amount", x."currency", x."method", x."occurred_at",
        x."channel_id", rc."name" AS channel_name, bp."business_name"
      FROM "pos_transactions" x
      LEFT JOIN "retail_channels" rc ON rc."id" = x."channel_id"
      LEFT JOIN "business_profiles" bp ON bp."id" = x."agent_profile_id"
      ${channelId ? sql`WHERE x."channel_id" = ${channelId}` : sql``}
      ORDER BY x."occurred_at" DESC
      LIMIT 150
    `);

    return NextResponse.json({
      channels: channels.map((c) => ({
        id: c.id,
        name: c.name,
        kind: c.kind,
        type: channelTypeLabel(c.kind),
        location: c.location || c.city || "",
        status: c.status,
        businessProfileId: c.business_profile_id,
        businessName: c.business_name ?? "",
        openTill: c.open_till_id
          ? {
              id: c.open_till_id,
              openedAt: c.till_opened_at,
              openingFloat: c.opening_float ?? 0,
              limitAmount: c.limit_amount,
              currency: c.till_currency ?? "MWK",
            }
          : null,
        today: {
          cash: Number(c.today_cash ?? 0),
          mobile: Number(c.today_mobile ?? 0),
          count: Number(c.today_count ?? 0),
        },
      })),
      transactions: transactions.map((t) => ({
        id: t.id,
        reference: t.reference ?? "",
        kind: t.kind,
        amount: t.amount,
        currency: t.currency,
        method: t.method,
        occurredAt: t.occurred_at,
        channelId: t.channel_id,
        channelName: t.channel_name || t.business_name || "—",
      })),
    });
  } catch (err) {
    console.error("Admin POS view error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const action = body.action;
    const channelId = parseId(String(body.channelId ?? ""));
    if (!channelId) return NextResponse.json({ error: "channelId is required" }, { status: 400 });

    const [channel] = await db
      .select()
      .from(retailChannels)
      .where(eq(retailChannels.id, channelId))
      .limit(1);
    if (!channel) return NextResponse.json({ error: "Channel not found" }, { status: 404 });

    const actor = user.email ?? `user-${user.id}`;

    if (action === "open-till") {
      if (channel.status === "suspended") {
        return NextResponse.json({ error: "This channel is suspended. Activate it first." }, { status: 409 });
      }
      const [openTill] = await db
        .select({ id: tillSessions.id })
        .from(tillSessions)
        .where(and(eq(tillSessions.channelId, channel.id), isNull(tillSessions.closedAt)))
        .limit(1);
      if (openTill) {
        return NextResponse.json({ error: "A till session is already open for this channel" }, { status: 409 });
      }
      const openingFloat = Number(body.openingFloat ?? 0);
      if (!Number.isFinite(openingFloat) || openingFloat < 0) {
        return NextResponse.json({ error: "openingFloat must be a non-negative number" }, { status: 400 });
      }
      let limitAmount: number | null = null;
      if (body.limitAmount !== undefined && body.limitAmount !== null && body.limitAmount !== "") {
        const limit = Number(body.limitAmount);
        if (!Number.isFinite(limit) || limit < 0) {
          return NextResponse.json({ error: "limitAmount must be a non-negative number" }, { status: 400 });
        }
        limitAmount = limit;
      }
      const [created] = await db
        .insert(tillSessions)
        .values({
          agentProfileId: channel.businessProfileId ?? null,
          channelId: channel.id,
          openingFloat: Math.round(openingFloat),
          limitAmount: limitAmount === null ? null : Math.round(limitAmount),
          currency: "MWK",
        })
        .returning();
      await createPlatformAudit(actor, "Opened POS till", `channel/${channel.name}`);
      return NextResponse.json(created, { status: 201 });
    }

    if (action === "close-till") {
      const [openTill] = await db
        .select()
        .from(tillSessions)
        .where(and(eq(tillSessions.channelId, channel.id), isNull(tillSessions.closedAt)))
        .orderBy(sql`"opened_at" DESC`)
        .limit(1);
      if (!openTill) return NextResponse.json({ error: "No open till for this channel" }, { status: 404 });

      const [totals] = await db
        .select({
          cashSales: sql<number>`COALESCE(SUM(CASE WHEN "method" = 'cash' THEN "amount" ELSE 0 END), 0)::int`,
          mobileSales: sql<number>`COALESCE(SUM(CASE WHEN "method" = 'mobile-money' THEN "amount" ELSE 0 END), 0)::int`,
        })
        .from(posTransactions)
        .where(
          and(eq(posTransactions.channelId, channel.id), gte(posTransactions.occurredAt, openTill.openedAt))
        );

      const [updated] = await db
        .update(tillSessions)
        .set({
          closedAt: new Date(),
          cashSales: totals?.cashSales ?? 0,
          mobileSales: totals?.mobileSales ?? 0,
          updatedAt: new Date(),
        })
        .where(eq(tillSessions.id, openTill.id))
        .returning();
      await createPlatformAudit(actor, "Closed POS till", `channel/${channel.name}`);
      return NextResponse.json(updated);
    }

    if (action === "sale") {
      if (channel.status !== "active") {
        return NextResponse.json({ error: "This channel is not active." }, { status: 409 });
      }
      const [openTill] = await db
        .select({ id: tillSessions.id })
        .from(tillSessions)
        .where(and(eq(tillSessions.channelId, channel.id), isNull(tillSessions.closedAt)))
        .limit(1);
      if (!openTill) {
        return NextResponse.json({ error: "Open a till for this channel before recording sales" }, { status: 409 });
      }
      const kind = body.kind;
      if (!saleKinds.includes(kind)) {
        return NextResponse.json({ error: "kind must be bus-ticket, parcel or event-ticket" }, { status: 400 });
      }
      const amount = Number(body.amount);
      if (!Number.isInteger(amount) || amount < 0) {
        return NextResponse.json({ error: "amount must be a non-negative whole number" }, { status: 400 });
      }
      const method = body.method ?? "cash";
      if (!saleMethods.includes(method)) {
        return NextResponse.json({ error: "method must be cash or mobile-money" }, { status: 400 });
      }
      const [created] = await db
        .insert(posTransactions)
        .values({
          agentProfileId: channel.businessProfileId ?? null,
          channelId: channel.id,
          kind,
          reference: makeReference("POS"),
          amount,
          currency: "MWK",
          method,
          occurredAt: new Date(),
        })
        .returning();
      return NextResponse.json(created, { status: 201 });
    }

    return NextResponse.json({ error: "action must be open-till, close-till or sale" }, { status: 400 });
  } catch (err) {
    console.error("Admin POS action error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
