import { NextRequest, NextResponse } from "next/server";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getCurrentAgent, getAgentBalance } from "@/lib/agent-pos";

/**
 * GET /api/agent-pos/me — the signed-in agent for the Agent POS app.
 * Refuses normal accounts (403) and suspended agents (403).
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const result = await getCurrentAgent(req);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    const { user, agent, channel } = result.actor;
    const balance = await getAgentBalance(agent.id);
    return NextResponse.json({
      agent: {
        id: agent.id,
        name: agent.name,
        email: agent.email,
        phone: agent.phone ?? "",
        location: agent.location ?? channel?.location ?? "",
        city: agent.city ?? channel?.city ?? "",
        status: agent.status,
        channelId: agent.channelId,
        channelName: channel?.name ?? "",
      },
      user: { id: user.id, name: user.name, email: user.email },
      balance: balance.balance,
      fundsTotal: balance.fundsTotal,
      salesTotal: balance.salesTotal,
    });
  } catch (err) {
    console.error("Agent POS me error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
