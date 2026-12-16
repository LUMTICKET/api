import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { busBookings, busRoutes, driverAssignments, drivers, maintenanceRecords, schedules, vehicles } from "@/drizzle/schema";
import { requireProfile } from "@/lib/transport-api";

/**
 * GET /api/analytics?from=&to=
 * Business analytics for the owned profile: route and bus profit, occupancy,
 * revenue per passenger, period comparison, cancellations, demand by hour and
 * day, driver performance and scheduling recommendations.
 */
export async function GET(req: NextRequest) {
  try {
    const { profile, error } = await requireProfile(req);
    if (error) return error;

    const params = new URL(req.url).searchParams;
    const to = params.get("to") ? new Date(params.get("to") as string) : new Date();
    const from = params.get("from")
      ? new Date(params.get("from") as string)
      : new Date(to.getTime() - 29 * 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      return NextResponse.json({ error: "from and to must be valid dates" }, { status: 400 });
    }
    to.setHours(23, 59, 59, 999);
    const days = Math.max(1, Math.round((to.getTime() - from.getTime()) / 86_400_000));
    const previousStart = new Date(from.getTime() - days * 86_400_000);

    const [routeRows, busRows, scheduleRows, bookingRows, assignmentRows, driverRows, maintenanceRows] = await Promise.all([
      db.select().from(busRoutes).where(eq(busRoutes.businessProfileId, profile.id)),
      db.select().from(vehicles).where(eq(vehicles.businessProfileId, profile.id)),
      db.select().from(schedules).where(eq(schedules.businessProfileId, profile.id)),
      db.select().from(busBookings).where(eq(busBookings.businessProfileId, profile.id)),
      db.select().from(driverAssignments).where(eq(driverAssignments.businessProfileId, profile.id)),
      db.select().from(drivers).where(eq(drivers.businessProfileId, profile.id)),
      db.select().from(maintenanceRecords).where(eq(maintenanceRecords.businessProfileId, profile.id)),
    ]);

    const routeById = new Map(routeRows.map((row) => [row.id, row]));
    const busById = new Map(busRows.map((row) => [row.id, row]));
    const scheduleById = new Map(scheduleRows.map((row) => [row.id, row]));
    const inPeriod = (value: Date | string | null | undefined, start: Date, end: Date) => {
      if (!value) return false;
      const time = new Date(value).getTime();
      return time >= start.getTime() && time <= end.getTime();
    };

    const liveBookings = bookingRows.filter(
      (row) => row.status !== "cancelled" && row.status !== "expired" && inPeriod(row.createdAt, from, to),
    );
    const paidBookings = liveBookings.filter((row) => row.paymentStatus === "paid");
    const passengersOf = (rows: typeof bookingRows) =>
      rows.reduce((total, row) => total + (row.passengers?.length || row.seats?.length || 0), 0);

    type Group = {
      key: string;
      label: string;
      trips: Set<number>;
      bookings: number;
      passengers: number;
      capacity: number;
      revenue: number;
      cancellations: number;
    };
    const routeGroups = new Map<string, Group>();
    const busGroups = new Map<string, Group>();
    const touch = (map: Map<string, Group>, key: string, label: string) => {
      const group = map.get(key) ?? {
        key,
        label,
        trips: new Set<number>(),
        bookings: 0,
        passengers: 0,
        capacity: 0,
        revenue: 0,
        cancellations: 0,
      };
      map.set(key, group);
      return group;
    };

    for (const schedule of scheduleRows) {
      if (!inPeriod(schedule.departureAt, from, to)) continue;
      const route = routeById.get(schedule.routeId);
      const bus = schedule.vehicleId ? busById.get(schedule.vehicleId) : null;
      const tripBookings = liveBookings.filter((booking) => booking.scheduleId === schedule.id);
      const passengers = passengersOf(tripBookings);
      const revenue = tripBookings
        .filter((booking) => booking.paymentStatus === "paid")
        .reduce((total, booking) => total + booking.amount, 0);
      if (route) {
        const group = touch(routeGroups, String(route.id), `${route.origin} → ${route.destination}`);
        group.trips.add(schedule.id);
        group.bookings += tripBookings.length;
        group.passengers += passengers;
        group.capacity += schedule.seatsTotal;
        group.revenue += revenue;
        if (schedule.status === "cancelled") group.cancellations += 1;
      }
      if (bus) {
        const group = touch(busGroups, String(bus.id), bus.plate);
        group.trips.add(schedule.id);
        group.bookings += tripBookings.length;
        group.passengers += passengers;
        group.capacity += schedule.seatsTotal;
        group.revenue += revenue;
        if (schedule.status === "cancelled") group.cancellations += 1;
      }
    }

    const toRows = (map: Map<string, Group>) =>
      [...map.values()]
        .map((group) => ({
          key: group.key,
          label: group.label,
          trips: group.trips.size,
          bookings: group.bookings,
          passengers: group.passengers,
          capacity: group.capacity,
          occupancy: group.capacity > 0 ? Math.round((group.passengers / group.capacity) * 100) : 0,
          revenue: group.revenue,
          revenuePerPassenger: group.passengers > 0 ? Math.round(group.revenue / group.passengers) : 0,
          cancellations: group.cancellations,
        }))
        .sort((a, b) => b.revenue - a.revenue);

    const totalRevenue = paidBookings.reduce((total, row) => total + row.amount, 0);
    const totalPassengers = passengersOf(liveBookings);
    const totalCapacity = scheduleRows
      .filter((row) => inPeriod(row.departureAt, from, to) && row.status !== "cancelled")
      .reduce((total, row) => total + row.seatsTotal, 0);

    const previously = bookingRows.filter(
      (row) =>
        row.status !== "cancelled" &&
        row.status !== "expired" &&
        row.paymentStatus === "paid" &&
        inPeriod(row.createdAt, previousStart, from),
    );
    const previousRevenue = previously.reduce((total, row) => total + row.amount, 0);

    const hourCounts = new Map<number, { bookings: number; passengers: number }>();
    const dayCounts = new Map<string, { bookings: number; passengers: number; revenue: number }>();
    for (const booking of liveBookings) {
      const schedule = scheduleById.get(Number(booking.scheduleId));
      if (schedule) {
        const hour = new Date(schedule.departureAt).getHours();
        const slot = hourCounts.get(hour) ?? { bookings: 0, passengers: 0 };
        slot.bookings += 1;
        slot.passengers += booking.passengers?.length || booking.seats?.length || 0;
        hourCounts.set(hour, slot);
      }
      const day = new Date(booking.createdAt).toISOString().slice(0, 10);
      const daySlot = dayCounts.get(day) ?? { bookings: 0, passengers: 0, revenue: 0 };
      daySlot.bookings += 1;
      daySlot.passengers += booking.passengers?.length || booking.seats?.length || 0;
      if (booking.paymentStatus === "paid") daySlot.revenue += booking.amount || 0;
      dayCounts.set(day, daySlot);
    }

    const driverPerformance = driverRows.map((driver) => {
      const rows = assignmentRows.filter((row) => row.driverId === driver.id);
      const tripIds = rows.map((row) => row.scheduleId).filter(Boolean) as number[];
      return {
        driverId: driver.id,
        name: driver.name,
        trips: rows.length,
        completedTrips: rows.filter((row) => row.status === "completed").length,
        passengers: tripIds.reduce(
          (total, scheduleId) =>
            total +
            passengersOf(liveBookings.filter((booking) => Number(booking.scheduleId) === Number(scheduleId))),
          0,
        ),
        licenceExpiry: driver.licenceExpiry,
      };
    });

    const recommendations: {
      routeKey: string;
      routeLabel: string;
      kind: "add" | "reduce";
      occupancy: number;
      message: string;
    }[] = [];
    for (const row of toRows(routeGroups)) {
      if (row.trips === 0) continue;
      if (row.occupancy >= 85) {
        recommendations.push({
          routeKey: row.key,
          routeLabel: row.label,
          kind: "add",
          occupancy: row.occupancy,
          message: `${row.label} is ${row.occupancy}% full. Add another trip at this time.`,
        });
      } else if (row.occupancy > 0 && row.occupancy <= 40) {
        recommendations.push({
          routeKey: row.key,
          routeLabel: row.label,
          kind: "reduce",
          occupancy: row.occupancy,
          message: `${row.label} runs at ${row.occupancy}% occupancy. Cut a departure or use a smaller bus.`,
        });
      }
    }

    const upcoming = scheduleRows.filter(
      (row) => new Date(row.departureAt).getTime() > Date.now() && row.status !== "cancelled",
    );

    return NextResponse.json({
      period: { from: from.toISOString(), to: to.toISOString(), days },
      totals: {
        revenue: totalRevenue,
        passengers: totalPassengers,
        bookings: liveBookings.length,
        occupancy: totalCapacity > 0 ? Math.round((totalPassengers / totalCapacity) * 100) : 0,
        revenuePerPassenger: totalPassengers > 0 ? Math.round(totalRevenue / totalPassengers) : 0,
        trips: scheduleRows.filter((row) => inPeriod(row.departureAt, from, to)).length,
        cancelledTrips: scheduleRows.filter((row) => row.status === "cancelled" && inPeriod(row.departureAt, from, to)).length,
        cancelledBookings: bookingRows.filter((row) => row.status === "cancelled" && inPeriod(row.createdAt, from, to)).length,
        expenses: maintenanceRows
          .filter((row) => inPeriod(row.performedAt, from, to))
          .reduce((total, row) => total + row.cost, 0),
      },
      comparison: {
        revenue: previousRevenue,
        revenueChangePct:
          previousRevenue > 0 ? Math.round(((totalRevenue - previousRevenue) / previousRevenue) * 100) : null,
      },
      perRoute: toRows(routeGroups),
      perBus: toRows(busGroups),
      departureTimes: [...hourCounts.entries()]
        .map(([hour, value]) => ({ hour, ...value }))
        .sort((a, b) => a.hour - b.hour),
      dailyDemand: [...dayCounts.entries()]
        .map(([date, value]) => ({ date, ...value }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      driverPerformance,
      recommendations,
      unassignedTrips: upcoming.filter((row) => !row.vehicleId || !row.driverId).length,
      currency: routeRows[0]?.currency ?? "MWK",
    });
  } catch (err) {
    console.error("Analytics error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
