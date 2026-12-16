import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { roleAssignments } from "@/drizzle/schema";
import {
  BUSINESS_PERMISSIONS,
  BUSINESS_ROLES,
  DEFAULT_ROLE_PERMISSIONS,
  requireProfile,
  toRole,
} from "@/lib/transport-api";
import type { BusinessRole } from "@/lib/transport-api";

const ROLE_LABEL: Record<BusinessRole, string> = {
  owner: "Company owner",
  "operations-manager": "Operations manager",
  "fleet-manager": "Fleet manager",
  accountant: "Accountant",
  dispatcher: "Dispatcher",
  driver: "Driver",
  conductor: "Conductor",
  "ticketing-agent": "Ticketing agent",
};

function cleanPermissions(value: unknown, role: BusinessRole) {
  if (!Array.isArray(value)) return DEFAULT_ROLE_PERMISSIONS[role];
  const allowed = new Set<string>(BUSINESS_PERMISSIONS);
  return value.map(String).filter((permission) => allowed.has(permission));
}

/**
 * Advanced permissions: the eight operating roles and who holds them.
 * GET /api/business/access — role templates and assigned people
 * POST /api/business/access — assign a person to a role
 * PUT /api/business/access?id=<id> — change role, permissions or status
 * DELETE /api/business/access?id=<id> — remove the assignment
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(roleAssignments)
      .where(eq(roleAssignments.businessProfileId, profile.id))
      .orderBy(asc(roleAssignments.createdAt));

    return NextResponse.json({
      roles: BUSINESS_ROLES.map((role) => ({
        role,
        label: ROLE_LABEL[role],
        permissions: DEFAULT_ROLE_PERMISSIONS[role],
      })),
      permissions: BUSINESS_PERMISSIONS,
      assignments: rows.map(toRole),
    });
  } catch (err) {
    console.error("List business access error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const body = await req.json();
    const name = String(body.name ?? "").trim();
    if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
    const role: BusinessRole = BUSINESS_ROLES.includes(body.role) ? body.role : "dispatcher";

    const [created] = await db
      .insert(roleAssignments)
      .values({
        businessProfileId: profile.id,
        userId: Number(body.userId) || null,
        name,
        email: body.email ? String(body.email).toLowerCase() : null,
        role,
        permissions: cleanPermissions(body.permissions, role),
        status: ["active", "invited", "disabled"].includes(body.status) ? body.status : "invited",
      })
      .returning();

    return NextResponse.json(toRole(created), { status: 201 });
  } catch (err) {
    console.error("Create business access error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = Number(new URL(req.url).searchParams.get("id"));
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [existing] = await db
      .select()
      .from(roleAssignments)
      .where(and(eq(roleAssignments.id, id), eq(roleAssignments.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const role: BusinessRole = BUSINESS_ROLES.includes(body.role) ? body.role : existing.role;

    const [updated] = await db
      .update(roleAssignments)
      .set({
        name: body.name ?? existing.name,
        email: body.email !== undefined ? body.email : existing.email,
        role,
        permissions: body.permissions !== undefined ? cleanPermissions(body.permissions, role) : existing.permissions,
        status: ["active", "invited", "disabled"].includes(body.status) ? body.status : existing.status,
        updatedAt: new Date(),
      })
      .where(eq(roleAssignments.id, id))
      .returning();

    return NextResponse.json(toRole(updated));
  } catch (err) {
    console.error("Update business access error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = Number(new URL(req.url).searchParams.get("id"));
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [deleted] = await db
      .delete(roleAssignments)
      .where(and(eq(roleAssignments.id, id), eq(roleAssignments.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete business access error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
