import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { parcelServices } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { createAuditLog } from "@/lib/audit";
import {
  PARCEL_SERVICE_STATUSES,
  ParcelError,
  parcelServiceReadiness,
  toParcelServiceView,
  validateParcelServiceInput,
} from "@/lib/parcels";

/**
 * GET /api/parcel-services — courier services owned or managed by the signed-in business.
 * Supports ?status=draft|pending_payment|... Drafts are never returned to public callers.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const status = req.nextUrl.searchParams.get("status");
    if (status && !PARCEL_SERVICE_STATUSES.includes(status as (typeof PARCEL_SERVICE_STATUSES)[number])) {
      return NextResponse.json({ error: "Unknown parcel service status" }, { status: 400 });
    }

    const rows = await db
      .select({
        service: parcelServices,
        shipmentCount: sql<number>`(SELECT count(*)::int FROM parcels WHERE parcels.service_id = ${parcelServices.id})`,
      })
      .from(parcelServices)
      .where(
        status
          ? and(eq(parcelServices.businessProfileId, profile.id), eq(parcelServices.status, status as (typeof PARCEL_SERVICE_STATUSES)[number]))
          : eq(parcelServices.businessProfileId, profile.id),
      )
      .orderBy(desc(parcelServices.updatedAt));

    const readiness = await parcelServiceReadiness(profile);
    return NextResponse.json({
      parcelServices: rows.map((row) => toParcelServiceView(row.service, { shipmentCount: row.shipmentCount })),
      readiness,
    });
  } catch (err) {
    console.error("List parcel services error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * POST /api/parcel-services — create a private draft courier service.
 * Status, business ownership, publishing payment and timestamps are always set by the server.
 */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    const input = validateParcelServiceInput(body);

    const [created] = await db
      .insert(parcelServices)
      .values({
        businessProfileId: profile.id,
        ...input,
        status: "draft",
        publishingPaymentId: null,
        publishedAt: null,
        pausedAt: null,
        archivedAt: null,
      })
      .returning();

    await createAuditLog({
      actorUserId: user.id,
      businessProfileId: profile.id,
      action: "parcel-service.created",
      resourceType: "parcel-service",
      resourceId: created.id,
      details: { name: created.name, status: created.status },
    });

    const readiness = await parcelServiceReadiness(profile);
    return NextResponse.json(
      { parcelService: toParcelServiceView(created, { shipmentCount: 0 }), readiness },
      { status: 201 },
    );
  } catch (err) {
    if (err instanceof ParcelError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    console.error("Create parcel service error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
