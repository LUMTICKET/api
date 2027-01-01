import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { busRoutes, businessProfiles, schedules, vehicles } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { publicScheduleImageUrl, publicVehiclePhotoUrl } from "@/lib/poster";

/**
 * GET /api/catalog/routes — public bus route search.
 * Query: ?origin=Lilongwe&destination=Blantyre&q=blantyre&date=2026-05-01
 * `date` (YYYY-MM-DD) keeps only routes with a departure on that day (Malawi time).
 * Returns published routes with the operator display name.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();

    const { searchParams } = new URL(req.url);
    const origin = searchParams.get("origin")?.trim();
    const destination = searchParams.get("destination")?.trim();
    const q = searchParams.get("q")?.trim();
    const date = searchParams.get("date")?.trim();

    const conditions = [eq(busRoutes.isPublished, true), eq(businessProfiles.isVerified, true), eq(businessProfiles.accountStatus, "active")];
    if (origin) conditions.push(ilike(busRoutes.origin, `%${origin}%`));
    if (destination) conditions.push(ilike(busRoutes.destination, `%${destination}%`));
    if (q) {
      conditions.push(
        or(ilike(busRoutes.origin, `%${q}%`), ilike(busRoutes.destination, `%${q}%`))!
      );
    }
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      conditions.push(
        sql`EXISTS (SELECT 1 FROM "schedules" s WHERE s."route_id" = ${busRoutes.id} AND s."status" = 'published' AND (s."departure_at" AT TIME ZONE 'Africa/Blantyre')::date = ${date}::date)`
      );
    }

    const rows = await db
      .select({
        id: busRoutes.id,
        operator: businessProfiles.businessName,
        origin: busRoutes.origin,
        destination: busRoutes.destination,
        duration: busRoutes.duration,
        fromPrice: busRoutes.fromPrice,
        currency: busRoutes.currency,
        departuresPerDay: busRoutes.departuresPerDay,
        rating: busRoutes.rating,
      })
      .from(busRoutes)
      .innerJoin(businessProfiles, eq(busRoutes.businessProfileId, businessProfiles.id))
      .where(and(...conditions))
      .orderBy(asc(busRoutes.fromPrice));

    // Attach the uploaded photo (business owner's trip photo, else the assigned bus photo)
    // from the earliest upcoming departure of each route, so cards never fall back to a static image.
    const routeIds = rows.map((r) => r.id);
    const imageByRoute = new Map<number, string | null>();
    if (routeIds.length) {
      const scheduleRows = await db
        .select({
          routeId: schedules.routeId,
          id: schedules.id,
          image: schedules.image,
          updatedAt: schedules.updatedAt,
          busImage: vehicles.photoUrl,
          busId: vehicles.id,
          busUpdatedAt: vehicles.updatedAt,
          departureAt: schedules.departureAt,
        })
        .from(schedules)
        .leftJoin(vehicles, eq(schedules.vehicleId, vehicles.id))
        .where(
          and(
            inArray(schedules.routeId, routeIds),
            eq(schedules.status, "published"),
          ),
        )
        .orderBy(asc(schedules.departureAt));
      for (const s of scheduleRows) {
        if (imageByRoute.has(s.routeId)) continue;
        const url = s.image
          ? publicScheduleImageUrl(s.id, s.image, s.updatedAt)
          : s.busId
            ? publicVehiclePhotoUrl(s.busId, s.busImage, s.busUpdatedAt)
            : null;
        if (url) imageByRoute.set(s.routeId, url);
      }
    }

    const enriched = rows.map((r) => ({ ...r, image: imageByRoute.get(r.id) ?? null }));

    return NextResponse.json({ routes: enriched });
  } catch (err) {
    console.error("Catalog routes error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
