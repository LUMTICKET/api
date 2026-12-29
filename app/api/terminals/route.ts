import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { terminals } from "@/drizzle/schema";
import { idFrom, requireProfile, toTerminal } from "@/lib/transport-api";

/**
 * Terminals and branches.
 * GET /api/terminals — list
 * POST /api/terminals — create
 * PUT /api/terminals?id=<id> — update
 * DELETE /api/terminals?id=<id> — remove
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(terminals)
      .where(eq(terminals.businessProfileId, profile.id))
      .orderBy(asc(terminals.name));

    return NextResponse.json({ terminals: rows.map(toTerminal) });
  } catch (err) {
    console.error("List terminals error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const body = await req.json();
    const name = String(body.name ?? "").trim();
    const city = String(body.city ?? "").trim();
    if (!name || !city) return NextResponse.json({ error: "name and city are required" }, { status: 400 });

    const [created] = await db
      .insert(terminals)
      .values({
        businessProfileId: profile.id,
        name,
        city,
        address: body.address ? String(body.address) : null,
        phone: body.phone ? String(body.phone) : null,
        status: body.status === "inactive" ? "inactive" : "active",
      })
      .returning();

    return NextResponse.json(toTerminal(created), { status: 201 });
  } catch (err) {
    console.error("Create terminal error:", err);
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
      .from(terminals)
      .where(and(eq(terminals.id, id), eq(terminals.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const [updated] = await db
      .update(terminals)
      .set({
        name: body.name ?? existing.name,
        city: body.city ?? existing.city,
        address: body.address !== undefined ? body.address : existing.address,
        phone: body.phone !== undefined ? body.phone : existing.phone,
        status: body.status === "inactive" || body.status === "active" ? body.status : existing.status,
        updatedAt: new Date(),
      })
      .where(eq(terminals.id, id))
      .returning();

    return NextResponse.json(toTerminal(updated));
  } catch (err) {
    console.error("Update terminal error:", err);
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
      .delete(terminals)
      .where(and(eq(terminals.id, id), eq(terminals.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete terminal error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
