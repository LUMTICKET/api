import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-kyb";
import { getProfileByUserId } from "@/lib/ownership";
import { ensureTransportSchema } from "@/lib/ensure-transport";
import { publicScheduleImageUrl, publicVehiclePhotoUrl } from "@/lib/poster";
import type {
  BusBooking,
  BusRoute,
  Driver,
  MaintenanceRecord,
  RoleAssignment,
  Schedule,
  SeatTemplate,
  Terminal,
  TripOperation,
  Vehicle,
  BusinessNotification,
  Refund,
  BusPassengerJson,
} from "@/drizzle/schema";

/** Resolves the signed-in owner's business profile, or returns the error response. */
export async function requireProfile(req: NextRequest) {
  await ensureTransportSchema();
  const user = await getCurrentUser(req);
  if (!user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const profile = await getProfileByUserId(user.ownerId);
  if (!profile) return { error: NextResponse.json({ error: "Business profile not found" }, { status: 404 }) };
  return { profile };
}

export function idFrom(req: NextRequest) {
  const id = Number(new URL(req.url).searchParams.get("id"));
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function iso(value: Date | string | null | undefined) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function dateOnly(value: string | null | undefined) {
  if (!value) return null;
  return String(value).slice(0, 10);
}

export function seatTickets(reference: string, seats: string[], passengers: BusPassengerJson[]): BusPassengerJson[] {
  if (passengers.length > 0) return passengers;
  return seats.map((seat, index) => ({
    id: index + 1,
    name: `${reference} seat ${seat}`,
    seatNumber: seat,
    ticketCode: `${reference}-${seat}`,
    boardedAt: null,
  }));
}

/* ------------------------------ UI shapes ------------------------------- */

export function toBus(row: Vehicle) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    registrationNumber: row.plate,
    make: row.make ?? "",
    model: row.model ?? "",
    year: row.year ?? null,
    capacity: row.capacity,
    status: row.status,
    terminal: row.terminal ?? "",
    seatTemplateId: row.seatTemplateId ?? null,
    photoUrl: publicVehiclePhotoUrl(row.id, row.photoUrl ?? null, row.updatedAt),
    insuranceExpiry: row.insuranceExpiry ?? null,
    roadworthyExpiry: row.roadworthyExpiry ?? null,
    registrationExpiry: row.registrationExpiry ?? null,
    notes: row.notes ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function toRoute(row: BusRoute) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    name: row.name || `${row.origin} → ${row.destination}`,
    origin: row.origin,
    destination: row.destination,
    departureTime: row.departureTime,
    durationMinutes: row.durationMinutes,
    baseFare: row.fromPrice ?? 0,
    currency: row.currency,
    operatingDays: row.operatingDays ?? [],
    stops: row.stops ?? [],
    status: row.isActive ? ("active" as const) : ("inactive" as const),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function toSchedule(row: Schedule, routeCurrency = "MWK") {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    routeId: row.routeId,
    busId: row.vehicleId ?? "",
    driverId: row.driverId ?? null,
    conductorId: null,
    recurrence: row.recurrence,
    departAt: iso(row.departureAt) ?? new Date().toISOString(),
    operatingDays: row.operatingDays ?? [],
    durationMinutes: row.durationMinutes,
    price: row.price,
    currency: routeCurrency,
    seatTemplateId: row.seatTemplateId ?? null,
    image: publicScheduleImageUrl(row.id, row.image ?? null, row.updatedAt),
    status: row.status,
    tripEventId: null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function toBooking(row: BusBooking) {
  const passengers = seatTickets(row.reference, row.seats ?? [], row.passengers ?? []);
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    scheduleId: row.scheduleId ?? "",
    reference: row.reference,
    status: row.status === "checked-in" ? ("confirmed" as const) : row.status,
    paymentStatus: row.paymentStatus,
    amount: row.amount,
    currency: row.currency,
    paymentMethod: row.paymentMethod ?? null,
    channel: row.channel,
    contactName: row.customerName,
    contactPhone: row.contactPhone ?? null,
    passengers,
    holdExpiresAt: iso(row.holdExpiresAt),
    refundAmount: row.refundAmount ?? 0,
    notes: row.notes ?? null,
    createdAt: iso(row.createdAt),
    paidAt: row.paymentStatus === "paid" ? iso(row.updatedAt) : null,
    cancelledAt: row.status === "cancelled" ? iso(row.updatedAt) : null,
  };
}

export function toStaff(row: Driver) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    name: row.name,
    role: row.role,
    phone: row.phone ?? "",
    licenceNumber: row.licenceNumber ?? null,
    licenceExpiry: row.licenceExpiry ?? null,
    terminal: row.terminal ?? null,
    status: row.status,
    notes: row.notes ?? null,
    createdAt: iso(row.createdAt),
  };
}

export function toTerminal(row: Terminal) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    name: row.name,
    city: row.city,
    address: row.address ?? null,
    phone: row.phone ?? null,
    status: row.status,
    createdAt: iso(row.createdAt),
  };
}

export function toSeatTemplate(row: SeatTemplate) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    name: row.name,
    rows: row.rows,
    columns: row.columns,
    aisleAfter: row.aisleAfter,
    seats: row.seats ?? [],
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function toOperation(row: TripOperation) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    scheduleId: row.scheduleId,
    status: row.status,
    boardingOpenedAt: iso(row.boardingOpenedAt),
    boardingClosedAt: iso(row.boardingClosedAt),
    actualDepartureAt: iso(row.actualDepartureAt),
    actualArrivalAt: iso(row.actualArrivalAt),
    delayMinutes: row.delayMinutes ?? null,
    incidents: row.incidents ?? [],
  };
}

export function toRefund(row: Refund) {
  return {
    id: row.id,
    bookingId: row.bookingId ?? "",
    reference: row.reference,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    reason: row.reason ?? null,
    requestedAt: iso(row.requestedAt) ?? undefined,
  };
}

export function toMaintenance(row: MaintenanceRecord) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    vehicleId: row.vehicleId,
    kind: row.kind,
    odometer: row.odometer ?? null,
    cost: row.cost,
    currency: row.currency,
    note: row.note ?? null,
    performedAt: row.performedAt,
    nextServiceAt: row.nextServiceAt ?? null,
    createdAt: iso(row.createdAt),
  };
}

export function toNotification(row: BusinessNotification) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    kind: row.kind,
    title: row.title,
    body: row.body,
    severity: row.severity,
    link: row.link ?? null,
    readAt: iso(row.readAt),
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
  };
}

export function toRole(row: RoleAssignment) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    userId: row.userId ?? null,
    name: row.name,
    email: row.email ?? null,
    role: row.role,
    permissions: row.permissions ?? [],
    status: row.status,
    createdAt: iso(row.createdAt),
  };
}

/* ------------------------------ permissions ------------------------------ */

export const BUSINESS_PERMISSIONS = [
  "fleet.view",
  "fleet.manage",
  "routes.view",
  "routes.manage",
  "schedules.view",
  "schedules.manage",
  "seats.manage",
  "bookings.view",
  "bookings.manage",
  "boarding.scan",
  "departures.manage",
  "drivers.view",
  "drivers.manage",
  "terminals.manage",
  "finance.view",
  "finance.manage",
  "maintenance.view",
  "maintenance.manage",
  "analytics.view",
  "notifications.view",
  "access.manage",
] as const;

export type BusinessPermission = (typeof BUSINESS_PERMISSIONS)[number];

export const BUSINESS_ROLES = [
  "owner",
  "operations-manager",
  "fleet-manager",
  "accountant",
  "dispatcher",
  "driver",
  "conductor",
  "ticketing-agent",
] as const;

export type BusinessRole = (typeof BUSINESS_ROLES)[number];

/** Default permission set for each role. The owner can change these in the app. */
export const DEFAULT_ROLE_PERMISSIONS: Record<BusinessRole, BusinessPermission[]> = {
  owner: [...BUSINESS_PERMISSIONS],
  "operations-manager": [
    "fleet.view",
    "routes.view",
    "routes.manage",
    "schedules.view",
    "schedules.manage",
    "seats.manage",
    "bookings.view",
    "bookings.manage",
    "boarding.scan",
    "departures.manage",
    "drivers.view",
    "drivers.manage",
    "terminals.manage",
    "maintenance.view",
    "maintenance.manage",
    "analytics.view",
    "notifications.view",
  ],
  "fleet-manager": [
    "fleet.view",
    "fleet.manage",
    "schedules.view",
    "drivers.view",
    "maintenance.view",
    "maintenance.manage",
    "analytics.view",
    "notifications.view",
  ],
  accountant: ["bookings.view", "finance.view", "finance.manage", "analytics.view", "notifications.view"],
  dispatcher: [
    "fleet.view",
    "routes.view",
    "schedules.view",
    "schedules.manage",
    "bookings.view",
    "boarding.scan",
    "departures.manage",
    "drivers.view",
    "notifications.view",
  ],
  driver: ["schedules.view", "bookings.view", "boarding.scan", "departures.manage", "notifications.view"],
  conductor: ["schedules.view", "bookings.view", "boarding.scan", "notifications.view"],
  "ticketing-agent": ["bookings.view", "bookings.manage", "boarding.scan", "finance.view"],
};
