import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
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
  key: string;
  kind: string;
  title: string;
  body: string;
  severity: "info" | "warning" | "critical";
  link?: string;
};

const DAY = 86_400_000;

const when = (value: Date | string) =>
  new Date(value).toLocaleString("en-GB", { timeZone: "Africa/Blantyre", dateStyle: "medium", timeStyle: "short" });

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
        key: `trip-bus:${schedule.id}`,
        kind: "trip-unassigned",
        title: "Bus not assigned",
        body: `${label} on ${when(schedule.departureAt)} has no bus.`,
        severity: "critical",
        link: "schedules",
      });
    }
    if (!schedule.driverId) {
      alerts.push({
        key: `trip-driver:${schedule.id}`,
        kind: "trip-unassigned",
        title: "Driver not assigned",
        body: `${label} on ${when(schedule.departureAt)} has no driver.`,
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
        key: `licence:${driver.id}:${driver.licenceExpiry}:${days < 0 ? "expired" : "expiring"}`,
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
        key: `service:${vehicleId}:${date}`,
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
        key: `delay:${operation.scheduleId}`,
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
      key: `holds:${Math.max(...pendingHolds.map((row) => row.id))}`,
      kind: "payment",
      title: "Expired reservations",
      body: `${pendingHolds.length} unpaid reservation${pendingHolds.length === 1 ? "" : "s"} passed the hold time. Release the seats.`,
      severity: "warning",
      link: "bookings",
    });
  }

  for (const bus of busRows.filter((row) => row.status === "maintenance")) {
    alerts.push({
      key: `out-of-service:${bus.id}`,
      kind: "fleet",
      title: "Bus out of service",
      body: `${bus.plate} is marked for maintenance and cannot be scheduled.`,
      severity: "info",
      link: "fleet",
    });
  }

  for (const driver of driverRows.filter((row) => row.status === "suspended")) {
    alerts.push({
      key: `suspended:${driver.id}`,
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

    const drafts = await buildAlerts(profile.id);
    const existing = await db.select().from(notifications).where(eq(notifications.businessProfileId, profile.id));
    const known = new Set(existing.map((row) => row.dedupeKey));
    const legacy = existing.filter((row) => !row.dedupeKey);

    for (const draft of drafts) {
      // Alerts saved before keys existed take over the key, keeping their read state.
      if (!known.has(draft.key)) {
        const index = legacy.findIndex((row) => row.kind === draft.kind && row.title === draft.title);
        if (index >= 0) {
          const [row] = legacy.splice(index, 1);
          await db.update(notifications).set({ dedupeKey: draft.key }).where(eq(notifications.id, row.id));
        }
      }
    }

    if (drafts.length > 0) {
      // The bell and the page can ask at the same time: the unique index stops doubles.
      await db
        .insert(notifications)
        .values(
          drafts.map(({ key, link, ...draft }) => ({
            ...draft,
            link: link ?? null,
            dedupeKey: key,
            businessProfileId: profile.id,
          })),
        )
        .onConflictDoUpdate({
          target: [notifications.businessProfileId, notifications.dedupeKey],
          set: { title: sql`excluded.title`, body: sql`excluded.body`, severity: sql`excluded.severity` },
        });
    }

    const rows = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.businessProfileId, profile.id), isNull(notifications.dismissedAt)))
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
      .where(and(eq(notifications.businessProfileId, profile.id), isNull(notifications.readAt)));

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
      .update(notifications)
      .set({ dismissedAt: new Date(), readAt: new Date() })
      .where(and(eq(notifications.id, id), eq(notifications.businessProfileId, profile.id)))
      .returning();
    if (!deleted) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Delete notification error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
