import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentFunds, agents, retailChannels } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { makeReference, parseId } from "@/lib/ownership";

/**
 * Admin "Agent sales" screen.
 * GET  /api/admin/agent-sales — each agent with the funds recorded for the agent,
 *      the value of tickets the agent sold, and the balance (funds minus sales).
 *      Also returns recent agent sales and the funds records.
 * POST /api/admin/agent-sales — { action: "record-fund", agentId, amount, note? }
 *      records money given to the agent (for the agent's mobile money number).
 *      Use the balance to notice when to fund the agent's number again.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      name: string;
      email: string;
      phone: string | null;
      location: string | null;
      city: string | null;
      status: string;
      channel_id: number | null;
      channel_name: string | null;
      funds_total: string;
      funds_today: string;
      sales_total: string;
      sales_today: string;
      sales_count: string;
    }>(sql`
      SELECT a."id", a."name", a."email", a."phone",
        COALESCE(NULLIF(a."location", ''), rc."location") AS location,
        COALESCE(NULLIF(a."city", ''), rc."city") AS city,
        a."status", a."channel_id", rc."name" AS channel_name,
        COALESCE((SELECT SUM(f."amount") FROM "agent_funds" f WHERE f."agent_id" = a."id"), 0)::text AS funds_total,
        COALESCE((SELECT SUM(f."amount") FROM "agent_funds" f
          WHERE f."agent_id" = a."id" AND f."created_at" >= date_trunc('day', now())), 0)::text AS funds_today,
        COALESCE((SELECT SUM(p."amount") FROM "payments" p
          WHERE p."status" = 'succeeded'
            AND p."metadata" -> 'agentPos' ->> 'agentId' = a."id"::text), 0)::text AS sales_total,
        COALESCE((SELECT SUM(p."amount") FROM "payments" p
          WHERE p."status" = 'succeeded'
            AND p."metadata" -> 'agentPos' ->> 'agentId' = a."id"::text
            AND COALESCE(p."paid_at", p."created_at") >= date_trunc('day', now())), 0)::text AS sales_today,
        COALESCE((SELECT COUNT(*) FROM "payments" p
          WHERE p."status" = 'succeeded'
            AND p."metadata" -> 'agentPos' ->> 'agentId' = a."id"::text), 0)::text AS sales_count
      FROM "agents" a
      LEFT JOIN "retail_channels" rc ON rc."id" = a."channel_id"
      ORDER BY a."created_at" DESC
      LIMIT 500
    `);

    const sales = await db.execute<{
      id: number;
      reference: string;
      amount: number;
      currency: string;
      method: string;
      status: string;
      created_at: string | Date;
      paid_at: string | Date | null;
      agent_id: string | null;
      agent_name: string | null;
      customer_name: string | null;
      kind: string | null;
    }>(sql`
      SELECT p."id", p."reference", p."amount", p."currency", p."method", p."status",
        p."created_at", p."paid_at",
        p."metadata" -> 'agentPos' ->> 'agentId' AS agent_id,
        a."name" AS agent_name,
        COALESCE(p."metadata" ->> 'passengerName', p."metadata" ->> 'buyerName') AS customer_name,
        CASE
          WHEN p."metadata" ->> 'paymentType' = 'parcel-shipment'
            OR p."metadata" -> 'intent' ->> 'kind' = 'parcel-shipment' THEN 'parcel'
          WHEN p."metadata" -> 'intent' ->> 'kind' = 'ticket-purchase' THEN 'event'
          WHEN p."metadata" -> 'intent' ->> 'kind' = 'bus-purchase' THEN 'bus'
          ELSE 'other'
        END AS kind
      FROM "payments" p
      LEFT JOIN "agents" a ON a."id"::text = p."metadata" -> 'agentPos' ->> 'agentId'
      WHERE p."metadata" ? 'agentPos'
      ORDER BY p."created_at" DESC
      LIMIT 200
    `);

    const funds = await db.execute<{
      id: number;
      agent_id: number;
      agent_name: string | null;
      amount: number;
      currency: string;
      note: string | null;
      reference: string;
      recorded_by: string | null;
      created_at: string | Date;
    }>(sql`
      SELECT f."id", f."agent_id", a."name" AS agent_name, f."amount", f."currency",
        f."note", f."reference", f."recorded_by", f."created_at"
      FROM "agent_funds" f
      LEFT JOIN "agents" a ON a."id" = f."agent_id"
      ORDER BY f."created_at" DESC
      LIMIT 100
    `);

    return NextResponse.json({
      agents: rows.map((r) => {
        const fundsTotal = Number(r.funds_total ?? 0);
        const salesTotal = Number(r.sales_total ?? 0);
        const balance = fundsTotal - salesTotal;
        return {
          id: r.id,
          name: r.name,
          email: r.email,
          phone: r.phone ?? "",
          channelId: r.channel_id,
          channelName: r.channel_name ?? "",
          location: r.location ?? "",
          city: r.city ?? "",
          status: r.status === "suspended" ? "Suspended" : "Active",
          rawStatus: r.status,
          fundsTotal,
          fundsToday: Number(r.funds_today ?? 0),
          salesTotal,
          salesToday: Number(r.sales_today ?? 0),
          salesCount: Number(r.sales_count ?? 0),
          balance,
          needsFunding: balance <= 0,
        };
      }),
      sales: sales.map((s) => ({
        id: s.id,
        reference: s.reference,
        agentId: s.agent_id ? Number(s.agent_id) : null,
        agentName: s.agent_name ?? "—",
        kind: s.kind ?? "other",
        customerName: s.customer_name ?? "",
        method: s.method,
        amount: s.amount,
        currency: s.currency,
        status: s.status,
        createdAt: s.created_at,
        paidAt: s.paid_at,
      })),
      funds: funds.map((f) => ({
        id: f.id,
        agentId: f.agent_id,
        agentName: f.agent_name ?? "—",
        amount: f.amount,
        currency: f.currency,
        note: f.note ?? "",
        reference: f.reference,
        recordedBy: f.recorded_by ?? "",
        createdAt: f.created_at,
      })),
    });
  } catch (err) {
    console.error("Admin agent sales view error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json().catch(() => null);
    const action = String(body?.action ?? "record-fund").trim();
    if (action !== "record-fund") {
      return NextResponse.json({ error: "action must be record-fund" }, { status: 400 });
    }

    const agentId = parseId(String(body?.agentId ?? ""));
    if (!agentId) return NextResponse.json({ error: "Select an agent" }, { status: 400 });

    const amount = Number(body?.amount);
    if (!Number.isInteger(amount) || amount <= 0) {
      return NextResponse.json({ error: "Enter a whole amount above zero (MWK)" }, { status: 400 });
    }
    if (amount > 1_000_000_000) {
      return NextResponse.json({ error: "The amount is too large" }, { status: 400 });
    }
    const note = typeof body?.note === "string" ? body.note.trim().slice(0, 500) : "";

    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });

    let channel: typeof retailChannels.$inferSelect | undefined;
    if (agent.channelId) {
      [channel] = await db.select().from(retailChannels).where(eq(retailChannels.id, agent.channelId)).limit(1);
    }

    const [fund] = await db
      .insert(agentFunds)
      .values({
        agentId: agent.id,
        amount,
        currency: "MWK",
        note: note || null,
        reference: makeReference("AGF"),
        recordedBy: user.email ?? `user-${user.id}`,
      })
      .returning();

    try {
      await createPlatformAudit(
        user.email ?? `user-${user.id}`,
        "Recorded agent funds",
        `agent/${agent.email} MWK ${amount.toLocaleString("en-US")}`
      );
    } catch (auditErr) {
      console.error("Agent funds audit error:", auditErr);
    }

    return NextResponse.json(
      {
        ok: true,
        fund,
        channelName: channel?.name ?? "",
        message: `Recorded MWK ${amount.toLocaleString("en-US")} for agent ${agent.name}.`,
      },
      { status: 201 }
    );
  } catch (err) {
    console.error("Admin record agent funds error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
