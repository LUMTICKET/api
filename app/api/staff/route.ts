import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { drivers } from "@/drizzle/schema";
import { idFrom, requireProfile, toStaff } from "@/lib/transport-api";

const ROLES = ["driver", "conductor"] as const;
const STATUSES = ["available", "on-trip", "off-duty", "suspended"] as const;

/**
 * Driver and conductor profiles (stored in the drivers table).
 * GET /api/staff — crew list
 * POST /api/staff — create a crew member
 * PUT /api/staff?id=<staffId> — update
 * DELETE /api/staff?id=<staffId> — remove
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(drivers)
      .where(eq(drivers.businessProfileId, profile.id))
      .orderBy(asc(drivers.name));

    return NextResponse.json({ staff: rows.map(toStaff) });
  } catch (err) {
    console.error("List staff error:", err);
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
    const role = ROLES.includes(body.role) ? body.role : "driver";
    if (role === "driver" && !body.licenceNumber) {
      return NextResponse.json({ error: "A driver needs a licence number" }, { status: 400 });
    }

    const [created] = await db
      .insert(drivers)
      .values({
        businessProfileId: profile.id,
        userId: Number(body.userId) || null,
        name,
        phone: body.phone ? String(body.phone) : null,
        role,
        licenceNumber: body.licenceNumber ? String(body.licenceNumber) : null,
        licenceExpiry: body.licenceExpiry || null,
        terminal: body.terminal ? String(body.terminal) : null,
        notes: body.notes ? String(body.notes) : null,
        status: STATUSES.includes(body.status) ? body.status : "available",
      })
      .returning();

    return NextResponse.json(toStaff(created), { status: 201 });
  } catch (err) {
    console.error("Create staff error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = idFrom(req);
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [existing] = await db
      .select()
      .from(drivers)
      .where(and(eq(drivers.id, id), eq(drivers.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const [updated] = await db
      .update(drivers)
      .set({
        name: body.name ?? existing.name,
        phone: body.phone !== undefined ? body.phone : existing.phone,
        role: ROLES.includes(body.role) ? body.role : existing.role,
        licenceNumber: body.licenceNumber !== undefined ? body.licenceNumber : existing.licenceNumber,
        licenceExpiry: body.licenceExpiry !== undefined ? body.licenceExpiry || null : existing.licenceExpiry,
        terminal: body.terminal !== undefined ? body.terminal : existing.terminal,
        notes: body.notes !== undefined ? body.notes : existing.notes,
        status: STATUSES.includes(body.status) ? body.status : existing.status,
        userId: body.userId !== undefined ? Number(body.userId) || null : existing.userId,
        updatedAt: new Date(),
      })
      .where(eq(drivers.id, id))
      .returning();

    return NextResponse.json(toStaff(updated));
  } catch (err) {
    console.error("Update staff error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = idFrom(req);
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [deleted] = await db
      .delete(drivers)
      .where(and(eq(drivers.id, id), eq(drivers.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete staff error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
