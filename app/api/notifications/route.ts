import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  busBookings,
  busRoutes,
  drivers,
  maintenanceRecords,
  notifications,
  schedules,
  tripOperations,
  vehicles,
} from "@/drizzle/schema";
import { requireProfile, toNotification } from "@/lib/transport-api";

type Draft = {
  kind: string;
  title: string;
  body: string;
  severity: "info" | "warning" | "critical";
  link?: string;
};

const DAY = 86_400_000;

/** Builds the alerts the owner should see right now from live operational data. */
async function buildAlerts(profileId: number): Promise<Draft[]> {
  const [scheduleRows, busRows, driverRows, maintenanceRows, operationRows, bookingRows, routeRows] = await Promise.all([
    db.select().from(schedules).where(eq(schedules.businessProfileId, profileId)),
    db.select().from(vehicles).where(eq(vehicles.businessProfileId, profileId)),
    db.select().from(drivers).where(eq(drivers.businessProfileId, profileId)),
    db.select().from(maintenanceRecords).where(eq(maintenanceRecords.businessProfileId, profileId)),
    db.select().from(tripOperations).where(eq(tripOperations.businessProfileId, profileId)),
    db.select().from(busBookings).where(eq(busBookings.businessProfileId, profileId)),
    db.select().from(busRoutes).where(eq(busRoutes.businessProfileId, profileId)),
  ]);

  const routeById = new Map(routeRows.map((row) => [row.id, row]));
  const busById = new Map(busRows.map((row) => [row.id, row]));
  const driverById = new Map(driverRows.map((row) => [row.id, row]));
  const alerts: Draft[] = [];
  const now = Date.now();

  for (const schedule of scheduleRows) {
    const departure = new Date(schedule.departureAt).getTime();
    if (departure < now || departure > now + 2 * DAY || schedule.status === "cancelled") continue;
    const route = routeById.get(schedule.routeId);
    const label = route ? `${route.origin} → ${route.destination}` : `Trip ${schedule.id}`;
    if (!schedule.vehicleId) {
      alerts.push({
        kind: "trip-unassigned",
        title: "Bus not assigned",
        body: `${label} on ${new Date(schedule.departureAt).toLocaleString()} has no bus.`,
        severity: "critical",
        link: "schedules",
      });
    }
    if (!schedule.driverId) {
      alerts.push({
        kind: "trip-unassigned",
        title: "Driver not assigned",
        body: `${label} on ${new Date(schedule.departureAt).toLocaleString()} has no driver.`,
        severity: "warning",
        link: "schedules",
      });
    }
  }

  for (const driver of driverRows) {
    if (!driver.licenceExpiry) continue;
    const days = Math.ceil((new Date(driver.licenceExpiry).getTime() - now) / DAY);
    if (days <= 30) {
      alerts.push({
        kind: "licence-expiry",
        title: days < 0 ? "Driver licence expired" : "Driver licence expiring",
        body: `${driver.name}'s licence ${days < 0 ? "expired" : `expires in ${days} day${days === 1 ? "" : "s"}`}.`,
        severity: days < 0 ? "critical" : "warning",
        link: "staff",
      });
    }
  }

  const nextService = new Map<number, string>();
  for (const record of maintenanceRows) {
    if (record.nextServiceAt && record.kind === "service") {
      const current = nextService.get(record.vehicleId);
      if (!current || record.nextServiceAt > current) nextService.set(record.vehicleId, record.nextServiceAt);
    }
  }
  nextService.forEach((date, vehicleId) => {
    if (date <= new Date().toISOString().slice(0, 10)) {
      const bus = busById.get(vehicleId);
      alerts.push({
        kind: "maintenance-due",
        title: "Bus needs a service",
        body: `${bus?.plate ?? `Bus ${vehicleId}`} was due for a service on ${date}.`,
        severity: "warning",
        link: "maintenance",
      });
    }
  });

  for (const operation of operationRows) {
    if ((operation.delayMinutes ?? 0) > 0 && operation.status !== "arrived") {
      alerts.push({
        kind: "trip-delay",
        title: "Trip delayed",
        body: `Trip ${operation.scheduleId} is ${operation.delayMinutes} minutes late.`,
        severity: "warning",
        link: "departures",
      });
    }
  }

  const pendingHolds = bookingRows.filter(
    (row) =>
      row.status === "pending" &&
      row.holdExpiresAt &&
      new Date(row.holdExpiresAt).getTime() < now,
  );
  if (pendingHolds.length > 0) {
    alerts.push({
      kind: "payment",
      title: "Expired reservations",
      body: `${pendingHolds.length} unpaid reservation${pendingHolds.length === 1 ? "" : "s"} passed the hold time. Release the seats.`,
      severity: "warning",
      link: "bookings",
    });
  }

  const bus = busRows.find((row) => row.status === "maintenance");
  if (bus) {
    alerts.push({
      kind: "fleet",
      title: "Bus out of service",
      body: `${bus.plate} is marked for maintenance and cannot be scheduled.`,
      severity: "info",
      link: "fleet",
    });
  }

  const driver = driverRows.find((row) => row.status === "suspended");
  if (driver) {
    alerts.push({
      kind: "staff",
      title: "Driver suspended",
      body: `${driver.name} cannot be assigned while suspended.`,
      severity: "info",
      link: "staff",
    });
  }

  return alerts;
}

/**
 * GET /api/notifications — alert list, generated from live data once per call
 * PUT /api/notifications?id=<id> — mark one read
 * POST /api/notifications — {markAllRead: true}
 * DELETE /api/notifications?id=<id> — remove
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const existing = await db
      .select({ title: notifications.title, kind: notifications.kind })
      .from(notifications)
      .where(eq(notifications.businessProfileId, profile.id));
    const known = new Set(existing.map((row) => `${row.kind}:${row.title}`));

    const drafts = await buildAlerts(profile.id);
    const fresh = drafts.filter((draft) => !known.has(`${draft.kind}:${draft.title}`));
    if (fresh.length > 0) {
      await db.insert(notifications).values(
        fresh.map((draft) => ({
          businessProfileId: profile.id,
          kind: draft.kind,
          title: draft.title,
          body: draft.body,
          severity: draft.severity,
          link: draft.link ?? null,
        })),
      );
    }

    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.businessProfileId, profile.id))
      .orderBy(desc(notifications.createdAt))
      .limit(100);

    return NextResponse.json({
      notifications: rows.map(toNotification),
      unread: rows.filter((row) => !row.readAt).length,
    });
  } catch (err) {
    console.error("List notifications error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.businessProfileId, profile.id)));

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Mark notifications read error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const id = Number(new URL(req.url).searchParams.get("id"));
    if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const [updated] = await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.id, id), eq(notifications.businessProfileId, profile.id)))
      .returning();
    if (!updated) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(toNotification(updated));
  } catch (err) {
    console.error("Mark notification read error:", err);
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
      .delete(notifications)
      .where(and(eq(notifications.id, id), eq(notifications.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete notification error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
