import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agents, retailChannels, users } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { hashPassword, isValidEmail, isValidPhone, normalizePhone } from "@/lib/auth";
import { normalizeMsisdn } from "@/lib/paychangu";
import { sendAgentCredentialsEmail } from "@/lib/email";
import { parseId } from "@/lib/ownership";
import { channelTypeLabel } from "@/lib/admin-labels";

function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
}

/** Random first password: 4 upper, 4 lower and 4 digits, then shuffled. */
function generateAgentPassword(): string {
  const pick = (chars: string, count: number) => {
    let out = "";
    for (let i = 0; i < count; i += 1) out += chars[crypto.randomInt(chars.length)];
    return out;
  };
  const raw =
    pick("ABCDEFGHJKLMNPQRSTUVWXYZ", 4) +
    pick("abcdefghijkmnopqrstuvwxyz", 4) +
    pick("23456789", 4);
  const chars = raw.split("");
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

/**
 * Field agents (admin Agents screen).
 * An agent is a login account that operates one retail channel point as a POS counter.
 * GET  /api/admin/agents — agents with their login email, channel, location and status.
 * POST /api/admin/agents — { name, email, phone?, channelId? | channelName?, location?, city? }.
 *      Creates the agent login with an auto-generated password and emails it to the
 *      agent. The admin never types the password. When no existing channel is chosen,
 *      a new retail channel point is created with the given exact location.
 * PATCH /api/admin/agents?id=<agentId> — updates name, email, phone, location, city,
 *      status (active or suspended) and the POS counter channel of the agent.
 * DELETE /api/admin/agents?id=<agentId> — removes the agent and the agent login.
 *      The retail channel point stays.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      user_id: number;
      channel_id: number | null;
      name: string;
      email: string;
      phone: string | null;
      location: string | null;
      city: string | null;
      status: string;
      created_at: string | Date;
      channel_name: string | null;
      channel_kind: string | null;
      channel_location: string | null;
      channel_city: string | null;
      funds_total: string;
      sales_total: string;
    }>(sql`
      SELECT a."id", a."user_id", a."channel_id", a."name", a."email", a."phone",
        COALESCE(NULLIF(a."location", ''), rc."location") AS location,
        COALESCE(NULLIF(a."city", ''), rc."city") AS city,
        a."status", a."created_at",
        rc."name" AS channel_name, rc."kind" AS channel_kind,
        rc."location" AS channel_location, rc."city" AS channel_city,
        COALESCE((SELECT SUM(f."amount") FROM "agent_funds" f WHERE f."agent_id" = a."id"), 0)::text AS funds_total,
        COALESCE((SELECT SUM(p."amount") FROM "payments" p
          WHERE p."status" = 'succeeded'
            AND p."metadata" -> 'agentPos' ->> 'agentId' = a."id"::text), 0)::text AS sales_total
      FROM "agents" a
      LEFT JOIN "retail_channels" rc ON rc."id" = a."channel_id"
      ORDER BY a."created_at" DESC
      LIMIT 500
    `);

    return NextResponse.json({
      agents: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        channelId: r.channel_id,
        name: r.name,
        email: r.email,
        phone: r.phone ?? "",
        location: r.location ?? "",
        city: r.city ?? "",
        status: r.status === "suspended" ? "Suspended" : "Active",
        rawStatus: r.status,
        channelName: r.channel_name ?? "",
        channelType: r.channel_kind ? channelTypeLabel(r.channel_kind) : "",
        fundsTotal: Number(r.funds_total ?? 0),
        salesTotal: Number(r.sales_total ?? 0),
        balance: Number(r.funds_total ?? 0) - Number(r.sales_total ?? 0),
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("Admin list agents error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const name = String(body.name ?? "").trim();
    if (!name) return NextResponse.json({ error: "Agent name is required" }, { status: 400 });

    const email = String(body.email ?? "").trim().toLowerCase();
    if (!isValidEmail(email)) {
      return NextResponse.json({ error: "Enter a valid agent email address" }, { status: 400 });
    }

    const rawPhone = typeof body.phone === "string" ? body.phone.trim() : "";
    if (!rawPhone) {
      return NextResponse.json({ error: "Enter the agent transaction number (mobile money number)" }, { status: 400 });
    }
    if (!isValidPhone(rawPhone) || !normalizeMsisdn(rawPhone)) {
      return NextResponse.json({ error: "Enter a complete mobile money number, for example +265 999 123 456" }, { status: 400 });
    }
    const phone = normalizePhone(rawPhone);

    const location = optionalText(body.location, 500);
    const city = optionalText(body.city, 100);

    // Resolve the POS counter channel: pick an existing one, or create a new point.
    let channel: typeof retailChannels.$inferSelect | undefined;
    const rawChannelId = body.channelId;
    const createNew = rawChannelId === undefined || rawChannelId === null || rawChannelId === "" || rawChannelId === "new";
    if (!createNew) {
      const channelId = parseId(String(rawChannelId));
      if (!channelId) return NextResponse.json({ error: "Select a valid POS counter channel" }, { status: 400 });
      [channel] = await db.select().from(retailChannels).where(eq(retailChannels.id, channelId)).limit(1);
      if (!channel) return NextResponse.json({ error: "POS counter channel not found" }, { status: 404 });
    } else {
      const channelName = String(body.channelName ?? "").trim();
      if (!channelName) {
        return NextResponse.json(
          { error: "Select a POS counter channel or enter a name for the new retail channel point" },
          { status: 400 },
        );
      }
      if (!location) {
        return NextResponse.json({ error: "Enter the exact location of the retail channel point" }, { status: 400 });
      }
    }

    const [existingUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1);
    if (existingUser) {
      return NextResponse.json({ error: "A user account with this email already exists" }, { status: 409 });
    }
    if (phone) {
      const [existingPhone] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.phone, phone))
        .limit(1);
      if (existingPhone) return NextResponse.json({ error: "Phone already registered" }, { status: 409 });
    }

    const password = generateAgentPassword();
    const passwordHash = await hashPassword(password);

    const created = await db.transaction(async (tx) => {
      let channelRow = channel;
      if (!channelRow) {
        const [newChannel] = await tx
          .insert(retailChannels)
          .values({
            name: String(body.channelName).trim(),
            kind: "agent",
            location,
            city,
            phone,
            status: "active",
          })
          .returning();
        channelRow = newChannel;
      } else if (location || city) {
        const [updatedChannel] = await tx
          .update(retailChannels)
          .set({
            ...(location ? { location } : {}),
            ...(city ? { city } : {}),
            updatedAt: new Date(),
          })
          .where(eq(retailChannels.id, channelRow.id))
          .returning();
        channelRow = updatedChannel ?? channelRow;
      }

      // Agent login: email + auto-created password. No Business ID (not a business).
      // Two-factor is off so the agent signs in to the Agent POS with the emailed password.
      const [account] = await tx
        .insert(users)
        .values({
          email,
          phone,
          password: passwordHash,
          name,
          isInBusiness: false,
          twoFactorEnabled: false,
        })
        .returning();

      const [agent] = await tx
        .insert(agents)
        .values({
          userId: account.id,
          channelId: channelRow.id,
          name,
          email,
          phone,
          location: location ?? channelRow.location ?? null,
          city: city ?? channelRow.city ?? null,
          status: "active",
        })
        .returning();

      return { agent, channel: channelRow };
    });

    try {
      await createPlatformAudit(
        user.email ?? `user-${user.id}`,
        "Created agent",
        `agent/${created.agent.email} (${created.channel.name})`
      );
    } catch (auditErr) {
      console.error("Agent audit error:", auditErr);
    }

    let emailSent = false;
    let emailError: string | null = null;
    try {
      await sendAgentCredentialsEmail({
        to: email,
        name,
        password,
        channelName: created.channel.name,
        location: created.agent.location,
      });
      emailSent = true;
    } catch (mailErr) {
      emailError = mailErr instanceof Error ? mailErr.message : "the email could not be sent.";
      console.error("Agent credentials email error:", mailErr);
    }

    return NextResponse.json(
      {
        agent: created.agent,
        channel: created.channel,
        emailSent,
        emailTo: email,
        emailError,
        message: emailSent
          ? `Agent ${name} added. The Agent POS login password was sent to ${email}.`
          : `Agent ${name} added, but the password email to ${email} failed: ${emailError}`,
      },
      { status: 201 }
    );
  } catch (err) {
    console.error("Admin create agent error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}


export async function PATCH(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const id = parseId(new URL(req.url).searchParams.get("id") ?? "");
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [agent] = await db.select().from(agents).where(eq(agents.id, id)).limit(1);
    if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });

    const body = await req.json();
    const resendPassword = body?.resendPassword === true;
    const patch: Partial<typeof agents.$inferInsert> = {};
    const loginPatch: Partial<typeof users.$inferInsert> = {};

    if (body.name !== undefined) {
      const name = String(body.name ?? "").trim();
      if (!name) return NextResponse.json({ error: "Agent name cannot be empty" }, { status: 400 });
      patch.name = name.slice(0, 255);
      loginPatch.name = name.slice(0, 255);
    }

    if (body.email !== undefined) {
      const email = String(body.email ?? "").trim().toLowerCase();
      if (!isValidEmail(email)) {
        return NextResponse.json({ error: "Enter a valid agent email address" }, { status: 400 });
      }
      const [other] = await db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = ${email} AND ${users.id} <> ${agent.userId}`)
        .limit(1);
      if (other) {
        return NextResponse.json({ error: "A user account with this email already exists" }, { status: 409 });
      }
      patch.email = email;
      loginPatch.email = email;
    }

    if (body.phone !== undefined) {
      const rawPhone = typeof body.phone === "string" ? body.phone.trim() : "";
      if (rawPhone && (!isValidPhone(rawPhone) || !normalizeMsisdn(rawPhone))) {
        return NextResponse.json({ error: "Enter a complete mobile money number, for example +265 999 123 456" }, { status: 400 });
      }
      const phone = rawPhone ? normalizePhone(rawPhone) : null;
      if (phone) {
        const [otherPhone] = await db
          .select({ id: users.id })
          .from(users)
          .where(sql`${users.phone} = ${phone} AND ${users.id} <> ${agent.userId}`)
          .limit(1);
        if (otherPhone) return NextResponse.json({ error: "Phone already registered" }, { status: 409 });
      }
      patch.phone = phone;
      loginPatch.phone = phone;
    }

    if (body.location !== undefined) patch.location = optionalText(body.location, 500);
    if (body.city !== undefined) patch.city = optionalText(body.city, 100);

    if (body.status !== undefined) {
      const status = String(body.status ?? "").trim().toLowerCase();
      if (status !== "active" && status !== "suspended") {
        return NextResponse.json({ error: "status must be active or suspended" }, { status: 400 });
      }
      patch.status = status;
    }

    if (body.channelId !== undefined) {
      if (body.channelId === null || body.channelId === "") {
        patch.channelId = null;
      } else {
        const channelId = parseId(String(body.channelId));
        if (!channelId) return NextResponse.json({ error: "Select a valid POS counter channel" }, { status: 400 });
        const [channel] = await db
          .select({ id: retailChannels.id })
          .from(retailChannels)
          .where(eq(retailChannels.id, channelId))
          .limit(1);
        if (!channel) return NextResponse.json({ error: "POS counter channel not found" }, { status: 404 });
        patch.channelId = channelId;
      }
    }

    if (!Object.keys(patch).length && !resendPassword) {
      return NextResponse.json({ error: "Nothing to update" }, { status: 400 });
    }
    if (Object.keys(patch).length) patch.updatedAt = new Date();

    if (Object.keys(patch).length || Object.keys(loginPatch).length) {
      await db.transaction(async (tx) => {
        if (Object.keys(patch).length) {
          await tx.update(agents).set(patch).where(eq(agents.id, id));
        }
        if (Object.keys(loginPatch).length) {
          await tx
            .update(users)
            .set({ ...loginPatch, updatedAt: new Date() })
            .where(eq(users.id, agent.userId));
        }
      });
    }

    let emailSent = false;
    let emailError: string | null = null;
    if (resendPassword) {
      const password = generateAgentPassword();
      const passwordHash = await hashPassword(password);
      await db.update(users).set({ password: passwordHash, updatedAt: new Date() }).where(eq(users.id, agent.userId));
      try {
        await sendAgentCredentialsEmail({
          to: patch.email ?? agent.email,
          name: patch.name ?? agent.name,
          password,
          channelName: "",
          location: patch.location ?? agent.location ?? null,
        });
        emailSent = true;
      } catch (mailErr) {
        emailError = mailErr instanceof Error ? mailErr.message : "the email could not be sent.";
        console.error("Agent resend password email error:", mailErr);
      }
    }

    try {
      await createPlatformAudit(
        user.email ?? `user-${user.id}`,
        "Updated agent",
        `agent/${patch.email ?? agent.email}`
      );
    } catch (auditErr) {
      console.error("Agent audit error:", auditErr);
    }

    const message = resendPassword
      ? emailSent
        ? `Password resent to ${patch.email ?? agent.email}.`
        : `Password updated but the email failed: ${emailError}`
      : `Agent ${patch.name ?? agent.name} updated.`;

    return NextResponse.json({
      ok: true,
      message,
      ...(resendPassword ? { emailSent, emailError } : {}),
    });
  } catch (err) {
    console.error("Admin update agent error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const id = parseId(new URL(req.url).searchParams.get("id") ?? "");
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [agent] = await db.select().from(agents).where(eq(agents.id, id)).limit(1);
    if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });

    await db.transaction(async (tx) => {
      await tx.delete(agents).where(eq(agents.id, id));
      await tx.delete(users).where(eq(users.id, agent.userId));
    });

    try {
      await createPlatformAudit(
        user.email ?? `user-${user.id}`,
        "Deleted agent",
        `agent/${agent.email}`
      );
    } catch (auditErr) {
      console.error("Agent audit error:", auditErr);
    }

    return NextResponse.json({ ok: true, message: `Agent ${agent.name} deleted.` });
  } catch (err) {
    console.error("Admin delete agent error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
