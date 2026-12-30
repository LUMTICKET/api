import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { platformInvitations, platformRoles, userPlatformRoles, users } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";

/**
 * Platform administrator invitations (admin "Invite administrator" button).
 * GET  /api/admin/invitations — invitations with their role and status.
 * POST /api/admin/invitations — { email required, roleId? | roleName? }.
 *      When the email already belongs to an account, the platform role is
 *      granted straight away and the invitation is stored as accepted;
 *      otherwise it is stored as pending for 7 days.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      email: string;
      role_name: string | null;
      status: string;
      expires_at: string | Date;
      created_at: string | Date;
    }>(sql`
      SELECT i."id", i."email", r."name" AS role_name, i."status", i."expires_at", i."created_at"
      FROM "platform_invitations" i
      LEFT JOIN "platform_roles" r ON r."id" = i."role_id"
      ORDER BY i."created_at" DESC
      LIMIT 200
    `);

    return NextResponse.json({
      invitations: rows.map((r) => ({
        id: r.id,
        email: r.email,
        roleName: r.role_name ?? "",
        status: r.status,
        expiresAt: r.expires_at,
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("List platform invitations error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const email = String(body.email ?? "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "A valid email is required" }, { status: 400 });
    }

    let role: typeof platformRoles.$inferSelect | undefined;
    if (body.roleId !== undefined && body.roleId !== null && body.roleId !== "") {
      const roleId = parseId(String(body.roleId));
      if (!roleId) return NextResponse.json({ error: "roleId is invalid" }, { status: 400 });
      [role] = await db.select().from(platformRoles).where(eq(platformRoles.id, roleId)).limit(1);
      if (!role) return NextResponse.json({ error: "Role not found" }, { status: 404 });
    } else if (body.roleName) {
      [role] = await db
        .select()
        .from(platformRoles)
        .where(eq(platformRoles.name, String(body.roleName)))
        .limit(1);
      if (!role) return NextResponse.json({ error: "Role not found" }, { status: 404 });
    }

    const token = crypto.randomBytes(24).toString("hex");
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    // If the person already has an account, grant the role right away.
    const [existingUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1);

    let accepted = false;
    if (existingUser && role) {
      await db
        .insert(userPlatformRoles)
        .values({ userId: existingUser.id, roleId: role.id })
        .onConflictDoNothing();
      accepted = true;
    }

    const [created] = await db
      .insert(platformInvitations)
      .values({
        email,
        roleId: role?.id ?? null,
        token,
        status: accepted ? "accepted" : "pending",
        invitedBy: user.id,
        expiresAt,
        acceptedAt: accepted ? new Date() : null,
      })
      .returning();

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      "Invited administrator",
      `platform/${email}${role ? ` (${role.name})` : ""}`
    );

    return NextResponse.json(
      {
        invitation: created,
        assigned: accepted,
        message: accepted
          ? `${email} already has an account and was given the ${role?.name ?? "staff"} role.`
          : `Invitation saved for ${email}${role ? ` (${role.name})` : ""}.`,
      },
      { status: 201 }
    );
  } catch (err) {
    console.error("Invite platform administrator error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
