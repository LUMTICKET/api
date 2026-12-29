import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import crypto from "crypto";
import { db } from "@/lib/db";
import { businessProfiles, teamInvitations, teamRoles } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { isValidEmail } from "@/lib/auth";
import { ensureAuthSchema } from "@/lib/ensure-auth-schema";
import { sendInvitationEmail } from "@/lib/email";
import { createAuditLog } from "@/lib/audit";
import { OWNER_ONLY_TABS, toLevel } from "@/lib/team-access";
import { teamMembers, users } from "@/drizzle/schema";
import type { TeamInvitation, User } from "@/drizzle/schema";

/** The token is the invitee's secret: it only ever travels by email. */
const publicInvitation = ({ token: _token, ...rest }: TeamInvitation) => rest;

async function sendInvite(invitation: TeamInvitation, inviter: User, businessName: string) {
  // The link must open the business app, which has the accept page.
  const baseUrl = (process.env.BUSINESS_SITE_URL || "https://business.lumticket.com").replace(/\/$/, "");
  try {
    await sendInvitationEmail({
      to: invitation.email,
      name: invitation.name,
      inviterName: inviter.name || inviter.email,
      businessName,
      acceptLink: `${baseUrl}/invitations/${invitation.token}`,
      role: invitation.role,
    });
    return true;
  } catch (err) {
    console.error("Invitation email failed:", err);
    return false;
  }
}

async function ownedInvitation(userId: number, id: number) {
  const [row] = await db
    .select({ invitation: teamInvitations, businessName: businessProfiles.businessName })
    .from(teamInvitations)
    .innerJoin(businessProfiles, eq(businessProfiles.id, teamInvitations.businessProfileId))
    .where(and(eq(teamInvitations.id, id), eq(businessProfiles.userId, userId)))
    .limit(1);
  return row ?? null;
}

/** Sends the email again with a fresh expiry. */
async function resend(user: User, id: number) {
  const row = await ownedInvitation(user.id, id);
  if (!row || row.invitation.status === "accepted") {
    return NextResponse.json({ error: "No pending invitation to resend" }, { status: 404 });
  }
  const [invitation] = await db
    .update(teamInvitations)
    .set({ status: "pending", expiresAt: new Date(Date.now() + 7 * 86_400_000), updatedAt: new Date() })
    .where(eq(teamInvitations.id, id))
    .returning();
  const emailSent = await sendInvite(invitation, user, row.businessName);
  return NextResponse.json({ ...publicInvitation(invitation), emailSent });
}

/** DELETE ?id= cancels an invitation, or removes the member who accepted it. */
export async function DELETE(req: NextRequest) {
  try {
    await ensureAuthSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const id = Number(new URL(req.url).searchParams.get("id"));
    const row = id > 0 ? await ownedInvitation(user.id, id) : null;
    if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const members = await db.select().from(teamMembers).where(eq(teamMembers.invitationId, id));
    for (const member of members) {
      await db.update(users).set({ isInBusiness: false, businessProfileId: null }).where(eq(users.id, member.userId));
    }
    // Removes the membership too (cascade).
    await db.delete(teamInvitations).where(eq(teamInvitations.id, id));
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Remove team member error:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureAuthSchema();

    const user = await getCurrentUser(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { businessProfileId, email, name, roleId, role, tabs, expiresInDays = 7, resendId } = await req.json();

    if (resendId) return resend(user, Number(resendId));

    if (!businessProfileId || !email || !name) {
      return NextResponse.json(
        { error: "businessProfileId, email and name are required" },
        { status: 400 }
      );
    }

    if (!isValidEmail(email)) {
      return NextResponse.json(
        { error: "Enter a valid email address" },
        { status: 400 }
      );
    }

    const [profile] = await db
      .select()
      .from(businessProfiles)
      .where(and(eq(businessProfiles.id, businessProfileId), eq(businessProfiles.userId, user.id)))
      .limit(1);

    if (!profile) {
      return NextResponse.json({ error: "Business profile not found or not owned by user" }, { status: 404 });
    }

    let resolvedRoleId = roleId ?? null;
    if (!resolvedRoleId && role) {
      const [roleRecord] = await db
        .select()
        .from(teamRoles)
        .where(and(eq(teamRoles.businessProfileId, businessProfileId), eq(teamRoles.name, String(role))))
        .limit(1);

      resolvedRoleId = roleRecord?.id ?? null;
    }

    if (resolvedRoleId) {
      const [ownRole] = await db
        .select({ id: teamRoles.id })
        .from(teamRoles)
        .where(and(eq(teamRoles.id, Number(resolvedRoleId)), eq(teamRoles.businessProfileId, businessProfileId)))
        .limit(1);
      resolvedRoleId = ownRole?.id ?? null;
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);

    const [invitation] = await db
      .insert(teamInvitations)
      .values({
        businessProfileId,
        email: String(email).trim().toLowerCase(),
        name,
        role: toLevel(role),
        tabs: Array.isArray(tabs) ? tabs.filter((t: unknown) => typeof t === "string" && !OWNER_ONLY_TABS.includes(t)) : null,
        roleId: resolvedRoleId,
        token,
        status: "pending",
        invitedBy: user.id,
        createdBy: user.id,
        expiresAt,
      })
      .returning();

    const emailSent = await sendInvite(invitation, user, profile.businessName);

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId,
      teamInvitationId: invitation.id,
      targetUserId: null,
      action: "invited",
      resourceType: "team_invitation",
      resourceId: invitation.id,
      details: { email, role: invitation.role, expiresAt: invitation.expiresAt.toISOString() },
    });

    return NextResponse.json({ ...publicInvitation(invitation), emailSent }, { status: 201 });
  } catch (error) {
    console.error("Create team invitation error:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  try {
    await ensureAuthSchema();

    const user = await getCurrentUser(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const businessProfileId = Number(searchParams.get("businessProfileId"));

    if (!businessProfileId) {
      return NextResponse.json({ error: "businessProfileId is required" }, { status: 400 });
    }

    const [profile] = await db
      .select()
      .from(businessProfiles)
      .where(and(eq(businessProfiles.id, businessProfileId), eq(businessProfiles.userId, user.id)))
      .limit(1);

    if (!profile) {
      return NextResponse.json({ error: "Business profile not found or not owned by user" }, { status: 404 });
    }

    const invitations = await db
      .select()
      .from(teamInvitations)
      .where(eq(teamInvitations.businessProfileId, businessProfileId));

    return NextResponse.json(invitations.map(publicInvitation));
  } catch (error) {
    console.error("Get team invitations error:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}