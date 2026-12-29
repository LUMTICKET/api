import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { seatTemplates } from "@/drizzle/schema";
import type { SeatJson } from "@/drizzle/schema";
import { idFrom, requireProfile, toSeatTemplate } from "@/lib/transport-api";

const CATEGORIES = ["standard", "premium", "vip"] as const;

/** Cleans a seat list from the client: numbers, categories and blocked seats. */
function readSeats(value: unknown): SeatJson[] {
  if (!Array.isArray(value)) return [];
  const seats: SeatJson[] = [];
  const used = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const seat = raw as Record<string, unknown>;
    const number = String(seat.number ?? "").trim();
    if (!number || used.has(number)) continue;
    used.add(number);
    const category = CATEGORIES.includes(seat.category as (typeof CATEGORIES)[number])
      ? (seat.category as (typeof CATEGORIES)[number])
      : "standard";
    seats.push({
      id: String(seat.id ?? number),
      number,
      row: Number(seat.row) || 0,
      column: Number(seat.column) || 0,
      category,
      available: seat.available !== false,
    });
  }
  return seats;
}

/**
 * Reusable seat layouts.
 * GET /api/seat-templates — layouts for the owned business
 * POST /api/seat-templates — create a layout
 * PUT /api/seat-templates?id=<id> — update
 * DELETE /api/seat-templates?id=<id> — delete
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select()
      .from(seatTemplates)
      .where(eq(seatTemplates.businessProfileId, profile.id))
      .orderBy(asc(seatTemplates.name));

    return NextResponse.json({ seatTemplates: rows.map(toSeatTemplate) });
  } catch (err) {
    console.error("List seat templates error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const body = await req.json();
    const name = String(body.name ?? "").trim();
    const seats = readSeats(body.seats);
    if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
    if (seats.length === 0) return NextResponse.json({ error: "A layout needs at least one seat" }, { status: 400 });

    const [created] = await db
      .insert(seatTemplates)
      .values({
        businessProfileId: profile.id,
        name,
        rows: Number(body.rows) || 0,
        columns: Number(body.columns) || 0,
        aisleAfter: Number(body.aisleAfter) || 0,
        seats,
      })
      .returning();

    return NextResponse.json(toSeatTemplate(created), { status: 201 });
  } catch (err) {
    console.error("Create seat template error:", err);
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
      .from(seatTemplates)
      .where(and(eq(seatTemplates.id, id), eq(seatTemplates.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const [updated] = await db
      .update(seatTemplates)
      .set({
        name: body.name ?? existing.name,
        rows: body.rows !== undefined ? Number(body.rows) || 0 : existing.rows,
        columns: body.columns !== undefined ? Number(body.columns) || 0 : existing.columns,
        aisleAfter: body.aisleAfter !== undefined ? Number(body.aisleAfter) || 0 : existing.aisleAfter,
        seats: body.seats !== undefined ? readSeats(body.seats) : existing.seats,
        updatedAt: new Date(),
      })
      .where(eq(seatTemplates.id, id))
      .returning();

    return NextResponse.json(toSeatTemplate(updated));
  } catch (err) {
    console.error("Update seat template error:", err);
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
      .delete(seatTemplates)
      .where(and(eq(seatTemplates.id, id), eq(seatTemplates.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete seat template error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
