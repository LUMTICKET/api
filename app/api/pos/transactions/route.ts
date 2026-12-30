import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { posTransactions, retailChannels } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getProfileByUserId, makeReference, parseId } from "@/lib/ownership";

const kinds = ["bus-ticket", "parcel", "event-ticket"] as const;
const methods = ["cash", "mobile-money"] as const;

type ChannelResult = { channelId: number | null; error?: undefined; status?: undefined } | { channelId?: undefined; error: string; status: number };

/** Resolves an optional channelId for this business (its own counters only). */
async function resolveChannel(profileId: number, raw: unknown): Promise<ChannelResult> {
  if (raw === undefined || raw === null || raw === "") return { channelId: null };
  const id = parseId(String(raw));
  if (!id) return { error: "channelId is invalid", status: 400 };
  const [channel] = await db
    .select({ id: retailChannels.id })
    .from(retailChannels)
    .where(and(eq(retailChannels.id, id), eq(retailChannels.businessProfileId, profileId)))
    .limit(1);
  if (!channel) return { error: "Channel not found for this business", status: 404 };
  return { channelId: channel.id };
}

/**
 * Agent POS transactions (Sell & register / Transactions panels).
 * GET /api/pos/transactions[?channelId=] — agent's transactions, newest first
 * POST /api/pos/transactions — {kind required, amount required, method?, reference?, occurredAt?, channelId?}
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const channel = await resolveChannel(profile.id, new URL(req.url).searchParams.get("channelId"));
    if (channel.error) return NextResponse.json({ error: channel.error }, { status: channel.status });

    const channelCond = channel.channelId
      ? eq(posTransactions.channelId, channel.channelId)
      : isNull(posTransactions.channelId);

    const rows = await db
      .select()
      .from(posTransactions)
      .where(and(eq(posTransactions.agentProfileId, profile.id), channelCond))
      .orderBy(desc(posTransactions.occurredAt))
      .limit(200);

    return NextResponse.json({ transactions: rows });
  } catch (err) {
    console.error("List POS transactions error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const body = await req.json();
    const channel = await resolveChannel(profile.id, body.channelId);
    if (channel.error) return NextResponse.json({ error: channel.error }, { status: channel.status });

    const kind = body.kind;
    if (!kinds.includes(kind)) {
      return NextResponse.json({ error: "kind must be bus-ticket, parcel, or event-ticket" }, { status: 400 });
    }
    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount < 0) {
      return NextResponse.json({ error: "amount must be a non-negative integer (minor units)" }, { status: 400 });
    }
    const method = body.method ?? "cash";
    if (!methods.includes(method)) {
      return NextResponse.json({ error: "method must be cash or mobile-money" }, { status: 400 });
    }

    const [created] = await db
      .insert(posTransactions)
      .values({
        agentProfileId: profile.id,
        channelId: channel.channelId,
        kind,
        reference: body.reference ?? makeReference("POS"),
        amount,
        currency: String(body.currency ?? "MWK").toUpperCase().slice(0, 3),
        method,
        occurredAt:
          body.occurredAt && !Number.isNaN(new Date(body.occurredAt).getTime())
            ? new Date(body.occurredAt)
            : new Date(),
      })
      .returning();

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    console.error("Create POS transaction error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
