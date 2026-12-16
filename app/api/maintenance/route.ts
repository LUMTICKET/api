import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { maintenanceRecords, vehicles } from "@/drizzle/schema";
import { idFrom, requireProfile, toMaintenance } from "@/lib/transport-api";

const KINDS = ["service", "repair", "fuel"] as const;

function today() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Vehicle maintenance, fuel and repair records.
 * GET /api/maintenance — records with the bus plate and the latest odometer
 * POST /api/maintenance — add a record (also updates the vehicle status when due)
 * PUT /api/maintenance?id=<id> — change a record
 * DELETE /api/maintenance?id=<id> — remove
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const rows = await db
      .select({ record: maintenanceRecords, plate: vehicles.plate, status: vehicles.status })
      .from(maintenanceRecords)
      .innerJoin(vehicles, eq(maintenanceRecords.vehicleId, vehicles.id))
      .where(eq(maintenanceRecords.businessProfileId, profile.id))
      .orderBy(desc(maintenanceRecords.performedAt));

    const records = rows.map((row) => ({
      ...toMaintenance(row.record),
      registrationNumber: row.plate,
      vehicleStatus: row.status,
    }));

    const byVehicle = new Map<number, { odometer: number; lastServiceAt: string | null; nextServiceAt: string | null }>();
    for (const record of records) {
      const current = byVehicle.get(Number(record.vehicleId)) ?? {
        odometer: 0,
        lastServiceAt: null,
        nextServiceAt: null,
      };
      if (record.odometer && record.odometer > current.odometer) current.odometer = record.odometer;
      if (record.kind === "service") {
        if (!current.lastServiceAt || record.performedAt > current.lastServiceAt) {
          current.lastServiceAt = record.performedAt;
          current.nextServiceAt = record.nextServiceAt ?? null;
        }
      }
      byVehicle.set(Number(record.vehicleId), current);
    }

    return NextResponse.json({
      records,
      summary: [...byVehicle.entries()].map(([vehicleId, value]) => ({ vehicleId, ...value })),
    });
  } catch (err) {
    console.error("List maintenance error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const body = await req.json();
    const vehicleId = Number(body.vehicleId);
    const kind = KINDS.includes(body.kind) ? body.kind : "service";
    if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
      return NextResponse.json({ error: "vehicleId is required" }, { status: 400 });
    }

    const [vehicle] = await db
      .select({ id: vehicles.id })
      .from(vehicles)
      .where(and(eq(vehicles.id, vehicleId), eq(vehicles.businessProfileId, profile.id)))
      .limit(1);
    if (!vehicle) return NextResponse.json({ error: "Bus not found for this operator" }, { status: 404 });

    const [created] = await db
      .insert(maintenanceRecords)
      .values({
        businessProfileId: profile.id,
        vehicleId,
        kind,
        odometer: Number.isInteger(Number(body.odometer)) ? Number(body.odometer) : null,
        cost: Number.isInteger(Number(body.cost)) ? Number(body.cost) : 0,
        currency: String(body.currency ?? "MWK").toUpperCase().slice(0, 3),
        note: body.note ? String(body.note) : null,
        performedAt: body.performedAt ? String(body.performedAt).slice(0, 10) : today(),
        nextServiceAt: body.nextServiceAt ? String(body.nextServiceAt).slice(0, 10) : null,
      })
      .returning();

    if (kind === "service" && created.nextServiceAt && created.nextServiceAt < today()) {
      await db.update(vehicles).set({ status: "maintenance", updatedAt: new Date() }).where(eq(vehicles.id, vehicleId));
    }

    return NextResponse.json(toMaintenance(created), { status: 201 });
  } catch (err) {
    console.error("Create maintenance record error:", err);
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
      .from(maintenanceRecords)
      .where(and(eq(maintenanceRecords.id, id), eq(maintenanceRecords.businessProfileId, profile.id)))
      .limit(1);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const [updated] = await db
      .update(maintenanceRecords)
      .set({
        kind: KINDS.includes(body.kind) ? body.kind : existing.kind,
        odometer: body.odometer !== undefined ? Number(body.odometer) || null : existing.odometer,
        cost: body.cost !== undefined ? Number(body.cost) || 0 : existing.cost,
        currency: body.currency ? String(body.currency).toUpperCase().slice(0, 3) : existing.currency,
        note: body.note !== undefined ? body.note : existing.note,
        performedAt: body.performedAt ? String(body.performedAt).slice(0, 10) : existing.performedAt,
        nextServiceAt: body.nextServiceAt !== undefined ? body.nextServiceAt || null : existing.nextServiceAt,
        updatedAt: new Date(),
      })
      .where(eq(maintenanceRecords.id, id))
      .returning();

    return NextResponse.json(toMaintenance(updated));
  } catch (err) {
    console.error("Update maintenance record error:", err);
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
      .delete(maintenanceRecords)
      .where(and(eq(maintenanceRecords.id, id), eq(maintenanceRecords.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete maintenance record error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
