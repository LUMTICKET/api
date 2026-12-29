import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vehicles } from "@/drizzle/schema";
import { idFrom, requireProfile, toBus } from "@/lib/transport-api";
import { validatePoster } from "@/lib/poster";

/**
 * Operator fleet CRUD.
 * GET /api/fleet?businessProfileId= — buses in the workspace shape
 * POST /api/fleet — register a bus
 * PUT /api/fleet?id=<vehicleId> — update a bus
 * DELETE /api/fleet?id=<vehicleId> — remove a bus
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(vehicles)
      .where(eq(vehicles.businessProfileId, profile.id))
      .orderBy(asc(vehicles.plate));

    return NextResponse.json({ buses: rows.map(toBus) });
  } catch (err) {
    console.error("List vehicles error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const body = await req.json();
    const photo = validatePoster(body.photoUrl);
    if (!photo.ok) return NextResponse.json({ error: photo.error }, { status: 400 });
    const plate = String(body.registrationNumber ?? body.plate ?? "").trim();
    if (!plate) return NextResponse.json({ error: "registrationNumber is required" }, { status: 400 });

    const [created] = await db
      .insert(vehicles)
      .values({
        businessProfileId: profile.id,
        plate,
        make: body.make ? String(body.make) : null,
        model: body.model ? String(body.model) : null,
        year: Number.isInteger(Number(body.year)) ? Number(body.year) : null,
        type: body.make && body.model ? `${body.make} ${body.model}` : body.type ?? null,
        capacity: Number.isInteger(Number(body.capacity)) ? Number(body.capacity) : 0,
        status: ["active", "inactive", "maintenance"].includes(body.status) ? body.status : "active",
        terminal: body.terminal ? String(body.terminal) : null,
        seatTemplateId: Number.isInteger(Number(body.seatTemplateId)) ? Number(body.seatTemplateId) : null,
        insuranceExpiry: body.insuranceExpiry || null,
        roadworthyExpiry: body.roadworthyExpiry || null,
        registrationExpiry: body.registrationExpiry || null,
        photoUrl: photo.value,
        notes: body.notes || null,
      })
      .returning();

    return NextResponse.json(toBus(created), { status: 201 });
  } catch (err) {
    console.error("Create vehicle error:", err);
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
      .from(vehicles)
      .where(and(eq(vehicles.id, id), eq(vehicles.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const keepsPhoto = typeof body.photoUrl === "string" && body.photoUrl.startsWith("/api/");
    let photoUrl = existing.photoUrl;
    if (body.photoUrl !== undefined && !keepsPhoto) {
      const photo = validatePoster(body.photoUrl);
      if (!photo.ok) return NextResponse.json({ error: photo.error }, { status: 400 });
      photoUrl = photo.value;
    }
    const [updated] = await db
      .update(vehicles)
      .set({
        plate: body.registrationNumber ?? body.plate ?? existing.plate,
        make: body.make !== undefined ? body.make : existing.make,
        model: body.model !== undefined ? body.model : existing.model,
        year: body.year !== undefined ? Number(body.year) || null : existing.year,
        capacity: body.capacity !== undefined ? Number(body.capacity) : existing.capacity,
        status: body.status ?? existing.status,
        terminal: body.terminal !== undefined ? body.terminal : existing.terminal,
        seatTemplateId:
          body.seatTemplateId !== undefined ? Number(body.seatTemplateId) || null : existing.seatTemplateId,
        insuranceExpiry: body.insuranceExpiry !== undefined ? body.insuranceExpiry || null : existing.insuranceExpiry,
        roadworthyExpiry:
          body.roadworthyExpiry !== undefined ? body.roadworthyExpiry || null : existing.roadworthyExpiry,
        registrationExpiry:
          body.registrationExpiry !== undefined ? body.registrationExpiry || null : existing.registrationExpiry,
        photoUrl,
        notes: body.notes !== undefined ? body.notes || null : existing.notes,
        updatedAt: new Date(),
      })
      .where(eq(vehicles.id, id))
      .returning();

    return NextResponse.json(toBus(updated));
  } catch (err) {
    console.error("Update vehicle error:", err);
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
      .delete(vehicles)
      .where(and(eq(vehicles.id, id), eq(vehicles.businessProfileId, profile.id)))
      .returning();

    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete vehicle error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
