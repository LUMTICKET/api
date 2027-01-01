import { NextRequest } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agents, retailChannels } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";

export type AgentUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

export type AgentActor = {
  user: AgentUser;
  agent: typeof agents.$inferSelect;
  channel: typeof retailChannels.$inferSelect | null;
};

export type AgentResult =
  | { ok: true; actor: AgentActor }
  | { ok: false; status: number; error: string };

/**
 * Returns the signed-in agent. The agent is always resolved from the session token,
 * never from the request body or query. Suspended agents and normal user accounts
 * (business owners, customers) are refused.
 */
export async function getCurrentAgent(req: NextRequest): Promise<AgentResult> {
  const user = await getCurrentUser(req);
  if (!user) return { ok: false, status: 401, error: "Sign in to continue." };

  const [agent] = await db.select().from(agents).where(eq(agents.userId, user.id)).limit(1);
  if (!agent) {
    return { ok: false, status: 403, error: "This account is not an agent account. Use the agent login and password sent to you." };
  }
  if (agent.status !== "active") {
    return { ok: false, status: 403, error: "Your agent account is suspended. Contact Lumticket support." };
  }

  let channel: typeof retailChannels.$inferSelect | null = null;
  if (agent.channelId) {
    const [row] = await db.select().from(retailChannels).where(eq(retailChannels.id, agent.channelId)).limit(1);
    channel = row ?? null;
  }
  return { ok: true, actor: { user, agent, channel } };
}

export type AgentBalance = { fundsTotal: number; salesTotal: number; balance: number };

/**
 * Agent float: money the admin recorded for the agent's number (agent_funds) minus the value of
 * the agent's succeeded sales. The same rule the admin "Agent sales" screen uses.
 */
export async function getAgentBalance(agentId: number): Promise<AgentBalance> {
  const rows = await db.execute<{ funds_total: string; sales_total: string }>(sql`
    SELECT
      COALESCE((SELECT SUM(f."amount") FROM "agent_funds" f WHERE f."agent_id" = ${agentId}), 0)::text AS funds_total,
      COALESCE((SELECT SUM(p."amount") FROM "payments" p
        WHERE p."status" = 'succeeded'
          AND p."metadata" -> 'agentPos' ->> 'agentId' = ${String(agentId)}), 0)::text AS sales_total
  `);
  const row = rows[0];
  const fundsTotal = Number(row?.funds_total ?? 0);
  const salesTotal = Number(row?.sales_total ?? 0);
  return { fundsTotal, salesTotal, balance: fundsTotal - salesTotal };
}

/** Blocks sign-in for a suspended agent. Returns null when the login may go ahead. */
export async function agentLoginBlock(userId: number, email: string): Promise<string | null> {
  const [agent] = await db
    .select({ status: agents.status })
    .from(agents)
    .where(and(eq(agents.userId, userId), sql`lower(${agents.email}) = ${String(email ?? "").trim().toLowerCase()}`))
    .limit(1);
  if (agent && agent.status !== "active") {
    return "Your agent account is suspended. Contact Lumticket support.";
  }
  return null;
}
