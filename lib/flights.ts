import crypto from "crypto";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  airports,
  bookings,
  businessProfiles,
  flightAircraft,
  flightBookings,
  flightBoardingScans,
  flightFares,
  flightInstances,
  flightPassengers,
  flightRoutes,
  payments,
  reconciliationFlags,
  type Airport,
  type FlightAircraftRow,
  type FlightBooking,
  type FlightCabinClass,
  type FlightFare,
  type FlightInstance,
  type FlightListingStatus,
  type FlightOperationStatus,
  type FlightPassenger,
  type FlightRouteRow,
  type FlightSeatJson,
} from "@/drizzle/schema";
import { platformFlightCommissionPercent, publishingFeeMwk } from "@/lib/fees";
import { validatePoster } from "@/lib/poster";
import { merchantSettingsView } from "@/lib/merchant";

/* ── Constants shared by the API and dashboard ── */

export const FLIGHT_LISTING_STATUSES: FlightListingStatus[] = [
  "draft",
  "pending_payment",
  "ready_to_publish",
  "published",
  "paused",
  "rejected",
  "expired",
  "archived",
];

export const FLIGHT_OPERATION_STATUSES: FlightOperationStatus[] = [
  "scheduled",
  "delayed",
  "cancelled",
  "boarding",
  "departed",
  "arrived",
  "completed",
];

export const FLIGHT_CABIN_CLASSES: FlightCabinClass[] = ["economy", "premium_economy", "business", "first"];

export const FLIGHT_CABIN_LABELS: Record<FlightCabinClass, string> = {
  economy: "Economy",
  premium_economy: "Premium Economy",
  business: "Business",
  first: "First",
};

/** PayChangu settles MWK only, so flight fares are priced in MWK. */
export const FLIGHT_CURRENCIES = ["MWK"] as const;

/** Listing statuses that can pay a new publishing fee. */
export const FLIGHT_PAYABLE_STATUSES: FlightListingStatus[] = [
  "draft",
  "pending_payment",
  "ready_to_publish",
  "rejected",
  "expired",
];

export class FlightError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code?: string,
  ) {
    super(message);
    this.name = "FlightError";
  }
}

/* ── Small validation helpers ── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function requiredText(value: unknown, label: string, max: number, min = 1): string {
  if (typeof value !== "string") throw new FlightError(`${label} is required.`);
  const text = value.trim();
  if (text.length < min) throw new FlightError(`${label} is required.`);
  if (text.length > max) throw new FlightError(`${label} must be ${max} characters or fewer.`);
  return text;
}

function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new FlightError(`${label} must be text.`);
  const text = value.trim();
  if (!text) return null;
  if (text.length > max) throw new FlightError(`${label} must be ${max} characters or fewer.`);
  return text;
}

function integer(value: unknown, label: string, options: { min?: number; max?: number; fallback?: number } = {}): number {
  if ((value === undefined || value === null || value === "") && options.fallback !== undefined) return options.fallback;
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new FlightError(`${label} must be a whole number.`);
  if (options.min !== undefined && n < options.min) throw new FlightError(`${label} must be at least ${options.min}.`);
  if (options.max !== undefined && n > options.max) throw new FlightError(`${label} must be at most ${options.max}.`);
  return n;
}

function optionalInteger(value: unknown, label: string, options: { min?: number; max?: number } = {}): number | null {
  if (value === undefined || value === null || value === "") return null;
  return integer(value, label, options);
}

function bool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  throw new FlightError("A yes/no field has an invalid value.");
}

function dateValue(value: unknown, label: string, required = true): Date | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new FlightError(`${label} is required.`);
    return null;
  }
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new FlightError(`${label} is not a valid date and time.`);
  return date;
}

function optionalDate(value: unknown, label: string): Date | null {
  return dateValue(value, label, false);
}

function aircraftCode(value: unknown, label: string): string {
  const code = requiredText(value, label, 3, 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new FlightError(`${label} must be a 3-letter airport code, e.g. LLW.`);
  return code;
}

function flightNumberValue(value: unknown): string {
  const number = requiredText(value, "Flight number", 12, 2).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]*$/.test(number)) {
    throw new FlightError("Flight number may contain letters, numbers and dashes only.");
  }
  return number;
}

/* ── Readiness / publish helpers ── */

export interface FlightOperatorReadiness {
  kybVerified: boolean;
  businessActive: boolean;
  merchantReady: boolean;
  merchantStatus: string;
  canPublish: boolean;
  publishingFee: number;
  issues: string[];
}

/**
 * Same publishing gates as parcel services: KYB verified, business active, and the operator's
 * own verified PayChangu merchant account ready to collect customer fares. The platform then
 * invoices commission on the operator's settlement.
 */
export async function flightOperatorReadiness(profile: {
  id: number;
  isVerified: boolean;
  accountStatus: string;
}): Promise<FlightOperatorReadiness> {
  const merchant = await merchantSettingsView(profile.id);
  const merchantReady = Boolean(merchant.ownAccountReady && merchant.verifiedAt);
  const kybVerified = Boolean(profile.isVerified);
  const businessActive = profile.accountStatus === "active";
  const issues: string[] = [];
  if (!kybVerified) issues.push("Business KYB verification is not complete.");
  if (!businessActive) issues.push("This business account is not active.");
  if (!merchantReady) {
    issues.push(
      "Connect and verify your PayChangu merchant account in Payment settings first. Customers will pay flight fares into that account.",
    );
  }
  return {
    kybVerified,
    businessActive,
    merchantReady,
    merchantStatus: merchant.status,
    canPublish: issues.length === 0,
    publishingFee: publishingFeeMwk(),
    issues,
  };
}

export function isFlightPublishable(status: FlightListingStatus): boolean {
  return FLIGHT_PAYABLE_STATUSES.includes(status);
}

/* ── Aircraft ── */

export type NormalizedAircraft = {
  registration: string;
  model: string | null;
  displayName: string | null;
  status: "active" | "inactive";
  seats: FlightSeatJson[];
};

export function validateAircraftInput(raw: unknown, existing?: FlightAircraftRow): NormalizedAircraft {
  if (!isRecord(raw)) throw new FlightError("Send the aircraft details as JSON.");
  const source: Record<string, unknown> = existing
    ? {
        registration: existing.registration,
        model: existing.model ?? "",
        displayName: existing.displayName ?? "",
        status: existing.status,
        seats: existing.seats ?? [],
        ...raw,
      }
    : raw;

  const registration = requiredText(source.registration, "Aircraft registration", 30, 2).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]*$/.test(registration)) {
    throw new FlightError("Aircraft registration may contain letters, numbers and dashes only.");
  }
  const model = optionalText(source.model, "Aircraft model", 100);
  const displayName = optionalText(source.displayName, "Display name", 160);
  const statusRaw = String(source.status ?? "active").trim();
  if (statusRaw !== "active" && statusRaw !== "inactive") {
    throw new FlightError("Aircraft status must be active or inactive.");
  }

  if (!Array.isArray(source.seats) || source.seats.length === 0) {
    throw new FlightError("Add at least one seat to the aircraft seat map.");
  }
  if (source.seats.length > 1000) throw new FlightError("An aircraft can have at most 1000 seats.");
  const seen = new Set<string>();
  const seats: FlightSeatJson[] = source.seats.map((rawSeat, index) => {
    if (!isRecord(rawSeat)) throw new FlightError(`Seat ${index + 1} is not valid.`);
    const seatNumber = requiredText(rawSeat.seatNumber, `Seat ${index + 1} number`, 10, 1).toUpperCase();
    if (seen.has(seatNumber)) throw new FlightError(`Seat number ${seatNumber} is used twice. Seat labels must be unique.`);
    seen.add(seatNumber);
    const row = integer(rawSeat.row, `Seat ${seatNumber} row`, { min: 1, max: 200 });
    const column = requiredText(rawSeat.column ?? seatNumber.replace(/^\d+/, "") ?? "A", `Seat ${seatNumber} column`, 3, 1).toUpperCase();
    const cabinClass = String(rawSeat.cabinClass ?? "economy").trim() as FlightCabinClass;
    if (!FLIGHT_CABIN_CLASSES.includes(cabinClass)) {
      throw new FlightError(`Seat ${seatNumber} has an unsupported cabin class.`);
    }
    const positionRaw = rawSeat.position === undefined || rawSeat.position === null || rawSeat.position === ""
      ? undefined
      : String(rawSeat.position);
    if (positionRaw && !["window", "middle", "aisle", "none"].includes(positionRaw)) {
      throw new FlightError(`Seat ${seatNumber} has an unsupported position.`);
    }
    return {
      seatNumber,
      row,
      column,
      cabinClass,
      ...(positionRaw ? { position: positionRaw as FlightSeatJson["position"] } : {}),
      ...(bool(rawSeat.exitRow, false) ? { exitRow: true } : {}),
      ...(bool(rawSeat.extraLegroom, false) ? { extraLegroom: true } : {}),
      ...(bool(rawSeat.blocked, false) ? { blocked: true } : {}),
    };
  });

  return { registration, model, displayName, status: statusRaw, seats };
}

export function toAircraftView(row: FlightAircraftRow, extra?: Record<string, unknown>) {
  const cabinCounts: Record<string, number> = {};
  for (const seat of (row.seats ?? []).filter((s) => !s.blocked)) cabinCounts[seat.cabinClass] = (cabinCounts[seat.cabinClass] ?? 0) + 1;
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    registration: row.registration,
    model: row.model ?? null,
    displayName: row.displayName ?? null,
    status: row.status,
    seats: row.seats ?? [],
    seatsVersion: row.seatsVersion,
    capacity: (row.seats ?? []).filter((s) => !s.blocked).length,
    cabinCounts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(extra ?? {}),
  };
}

/* ── Routes ── */

export type NormalizedFlightRoute = {
  routeCode: string | null;
  originCode: string;
  destinationCode: string;
  durationMinutes: number;
  description: string | null;
  isActive: boolean;
};

export function validateFlightRouteInput(raw: unknown, existing?: FlightRouteRow): NormalizedFlightRoute {
  if (!isRecord(raw)) throw new FlightError("Send the route details as JSON.");
  const source: Record<string, unknown> = existing
    ? {
        routeCode: existing.routeCode ?? "",
        originCode: existing.originCode,
        destinationCode: existing.destinationCode,
        durationMinutes: existing.durationMinutes,
        description: existing.description ?? "",
        isActive: existing.isActive,
        ...raw,
      }
    : raw;
  const originCode = aircraftCode(source.originCode, "Origin airport");
  const destinationCode = aircraftCode(source.destinationCode, "Destination airport");
  if (originCode === destinationCode) throw new FlightError("Origin and destination airports must be different.");
  const durationMinutes = integer(source.durationMinutes, "Duration", { min: 10, max: 2880 });
  const description = optionalText(source.description, "Description", 1000);
  const routeCodeRaw = optionalText(source.routeCode, "Route code", 30);
  return {
    routeCode: routeCodeRaw ? routeCodeRaw.toUpperCase() : null,
    originCode,
    destinationCode,
    durationMinutes,
    description,
    isActive: bool(source.isActive, true),
  };
}

export type NormalizedAirport = {
  code: string;
  icao: string | null;
  name: string;
  city: string;
  country: string;
  timezone: string;
  terminals: string[];
  isActive: boolean;
};

/** Validates an airport and its terminal labels. Existing airports keep their IATA code. */
export function validateAirportInput(raw: unknown, existing?: Airport): NormalizedAirport {
  if (!isRecord(raw)) throw new FlightError("Send the airport details as JSON.");
  const source: Record<string, unknown> = existing
    ? {
        icao: existing.icao ?? "",
        name: existing.name,
        city: existing.city,
        country: existing.country,
        timezone: existing.timezone,
        terminals: existing.terminals ?? [],
        isActive: existing.isActive,
        ...raw,
        code: existing.code,
      }
    : raw;

  const code = requiredText(source.code, "IATA code", 3, 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new FlightError("IATA code must be 3 letters.");
  const icaoText = optionalText(source.icao, "ICAO code", 4);
  const icao = icaoText ? icaoText.toUpperCase() : null;
  if (icao && !/^[A-Z]{4}$/.test(icao)) throw new FlightError("ICAO code must be 4 letters.");
  const name = requiredText(source.name, "Airport name", 255, 2);
  const city = requiredText(source.city, "City", 120, 2);
  const country = requiredText(source.country, "Country", 120, 2);
  const timezone = requiredText(source.timezone, "Timezone", 64, 3);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new FlightError("Use a valid IANA timezone, e.g. Africa/Blantyre.");
  }
  const rawTerminals = Array.isArray(source.terminals) ? source.terminals : [];
  const terminals: string[] = [];
  for (const item of rawTerminals) {
    if (typeof item !== "string") continue;
    const label = item.trim();
    if (!label) continue;
    if (label.length > 60) throw new FlightError("A terminal name must be 60 characters or fewer.");
    if (!terminals.some((existingLabel) => existingLabel.toLowerCase() === label.toLowerCase())) terminals.push(label);
  }
  if (terminals.length > 20) throw new FlightError("An airport can have at most 20 terminals.");
  return {
    code,
    icao,
    name,
    city,
    country,
    timezone,
    terminals,
    isActive: bool(source.isActive, true),
  };
}

export function toAirportView(row: Airport) {
  return {
    code: row.code,
    businessProfileId: row.businessProfileId ?? null,
    isShared: row.businessProfileId == null,
    icao: row.icao ?? null,
    name: row.name,
    city: row.city,
    country: row.country,
    timezone: row.timezone,
    terminals: row.terminals ?? [],
    isActive: row.isActive,
  };
}

export function toFlightRouteView(row: FlightRouteRow, airportsByCode?: Map<string, Airport>) {
  const origin = airportsByCode?.get(row.originCode);
  const destination = airportsByCode?.get(row.destinationCode);
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    routeCode: row.routeCode ?? null,
    originCode: row.originCode,
    destinationCode: row.destinationCode,
    origin: origin ? { code: origin.code, name: origin.name, city: origin.city, timezone: origin.timezone } : null,
    destination: destination
      ? { code: destination.code, name: destination.name, city: destination.city, timezone: destination.timezone }
      : null,
    durationMinutes: row.durationMinutes,
    description: row.description ?? null,
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/* ── Flight input ── */

export type NormalizedFlightFare = {
  cabinClass: FlightCabinClass;
  fareName: string;
  fareBasis: string;
  price: number;
  currency: string;
  seatsAllocated: number;
  checkedBaggageKg: number;
  cabinBaggageKg: number;
  refundable: boolean;
  changeable: boolean;
  changeFee: number;
  seatSelection: boolean;
  salesOpenAt: Date | null;
  salesCloseAt: Date | null;
  maxPassengersPerBooking: number;
};

export type NormalizedFlight = {
  flightNumber: string;
  routeId: number;
  aircraftId: number;
  originCode: string;
  destinationCode: string;
  departureAt: Date;
  arrivalAt: Date;
  bookingOpensAt: Date | null;
  bookingClosesAt: Date | null;
  checkinOpensAt: Date | null;
  checkinClosesAt: Date | null;
  boardingOpensAt: Date | null;
  boardingClosesAt: Date | null;
  image: string | null;
  tags: string[];
  fares: NormalizedFlightFare[];
};

export function validateFlightFares(raw: unknown): NormalizedFlightFare[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new FlightError("Add at least one cabin fare.");
  if (raw.length > 12) throw new FlightError("A flight can have at most 12 fares.");
  const MAX_MONEY = 1_000_000_000;
  return raw.map((item, index) => {
    if (!isRecord(item)) throw new FlightError(`Fare ${index + 1} is not valid.`);
    const cabinClass = String(item.cabinClass ?? "").trim() as FlightCabinClass;
    if (!FLIGHT_CABIN_CLASSES.includes(cabinClass)) {
      throw new FlightError(`Fare ${index + 1} must choose economy, premium_economy, business or first.`);
    }
    const label = `${FLIGHT_CABIN_LABELS[cabinClass]} fare${item.fareName ? ` "${String(item.fareName)}"` : ""}`;
    const fareName = requiredText(item.fareName, `${label} name`, 100, 2);
    const fareBasis = requiredText(item.fareBasis ?? cabinClass.slice(0, 1).toUpperCase(), `${label} basis code`, 30, 1).toUpperCase();
    const price = integer(item.price, `${label} price`, { min: 1, max: MAX_MONEY });
    const currency = String(item.currency ?? "MWK").trim().toUpperCase();
    if (!FLIGHT_CURRENCIES.includes(currency as (typeof FLIGHT_CURRENCIES)[number])) {
      throw new FlightError("Only MWK is supported for flight fares right now.");
    }
    const seatsAllocated = integer(item.seatsAllocated, `${label} seats allocated`, { min: 1, max: 1000 });
    const checkedBaggageKg = integer(item.checkedBaggageKg, `${label} checked baggage`, { min: 0, max: 200, fallback: 0 });
    const cabinBaggageKg = integer(item.cabinBaggageKg, `${label} cabin baggage`, { min: 0, max: 100, fallback: 7 });
    const changeFee = integer(item.changeFee, `${label} change fee`, { min: 0, max: MAX_MONEY, fallback: 0 });
    const maxPassengersPerBooking = integer(item.maxPassengersPerBooking, `${label} max passengers`, {
      min: 1,
      max: 20,
      fallback: 9,
    });
    const salesOpenAt = optionalDate(item.salesOpenAt, `${label} sales open time`);
    const salesCloseAt = optionalDate(item.salesCloseAt, `${label} sales close time`);
    if (salesOpenAt && salesCloseAt && salesCloseAt <= salesOpenAt) {
      throw new FlightError(`${label} sales close time must be after the sales open time.`);
    }
    return {
      cabinClass,
      fareName,
      fareBasis,
      price,
      currency,
      seatsAllocated,
      checkedBaggageKg,
      cabinBaggageKg,
      refundable: bool(item.refundable, false),
      changeable: bool(item.changeable, false),
      changeFee,
      seatSelection: bool(item.seatSelection, true),
      salesOpenAt,
      salesCloseAt,
      maxPassengersPerBooking,
    };
  });
}

export function validateFlightInput(
  raw: unknown,
  existing?: FlightInstance,
  existingFares?: FlightFare[],
): NormalizedFlight {
  if (!isRecord(raw)) throw new FlightError("Send the flight details as JSON.");

  const existingFaresRaw = (existingFares ?? []).map((fare) => ({
    cabinClass: fare.cabinClass,
    fareName: fare.fareName,
    fareBasis: fare.fareBasis,
    price: fare.price,
    currency: fare.currency,
    seatsAllocated: fare.seatsAllocated,
    checkedBaggageKg: fare.checkedBaggageKg,
    cabinBaggageKg: fare.cabinBaggageKg,
    refundable: fare.refundable,
    changeable: fare.changeable,
    changeFee: fare.changeFee,
    seatSelection: fare.seatSelection,
    salesOpenAt: fare.salesOpenAt,
    salesCloseAt: fare.salesCloseAt,
    maxPassengersPerBooking: fare.maxPassengersPerBooking,
  }));
  const source: Record<string, unknown> = existing
    ? {
        flightNumber: existing.flightNumber,
        routeId: existing.routeId,
        aircraftId: existing.aircraftId,
        originCode: existing.originCode,
        destinationCode: existing.destinationCode,
        departureAt: existing.departureAt,
        arrivalAt: existing.arrivalAt,
        bookingOpensAt: existing.bookingOpensAt,
        bookingClosesAt: existing.bookingClosesAt,
        checkinOpensAt: existing.checkinOpensAt,
        checkinClosesAt: existing.checkinClosesAt,
        boardingOpensAt: existing.boardingOpensAt,
        boardingClosesAt: existing.boardingClosesAt,
        image: existing.image,
        tags: existing.tags ?? [],
        fares: existingFaresRaw,
        ...raw,
      }
    : raw;

  const flightNumber = flightNumberValue(source.flightNumber);
  const routeId = integer(source.routeId, "Route", { min: 1 });
  const aircraftId = integer(source.aircraftId, "Aircraft", { min: 1 });
  const originCode = aircraftCode(source.originCode, "Origin airport");
  const destinationCode = aircraftCode(source.destinationCode, "Destination airport");
  if (originCode === destinationCode) throw new FlightError("Origin and destination airports must be different.");

  const departureAt = dateValue(source.departureAt, "Departure time") as Date;
  const arrivalAt = dateValue(source.arrivalAt, "Arrival time") as Date;
  if (arrivalAt <= departureAt) throw new FlightError("Arrival time must be after departure time.");
  if (!existing && departureAt.getTime() < Date.now() - 60_000) {
    throw new FlightError("Departure time cannot be in the past.");
  }

  const bookingOpensAt = optionalDate(source.bookingOpensAt, "Booking open time");
  const bookingClosesAt = optionalDate(source.bookingClosesAt, "Booking close time");
  const checkinOpensAt = optionalDate(source.checkinOpensAt, "Check-in open time");
  const checkinClosesAt = optionalDate(source.checkinClosesAt, "Check-in close time");
  const boardingOpensAt = optionalDate(source.boardingOpensAt, "Boarding open time");
  const boardingClosesAt = optionalDate(source.boardingClosesAt, "Boarding close time");
  if (bookingOpensAt && bookingClosesAt && bookingClosesAt <= bookingOpensAt) {
    throw new FlightError("Booking close time must be after booking open time.");
  }
  if (bookingClosesAt && bookingClosesAt > departureAt) {
    throw new FlightError("Booking must close at or before departure.");
  }
  if (checkinOpensAt && checkinClosesAt && checkinClosesAt <= checkinOpensAt) {
    throw new FlightError("Check-in close time must be after check-in open time.");
  }
  if (checkinClosesAt && checkinClosesAt > departureAt) {
    throw new FlightError("Check-in must close at or before departure.");
  }
  if (boardingOpensAt && boardingClosesAt && boardingClosesAt <= boardingOpensAt) {
    throw new FlightError("Boarding close time must be after boarding open time.");
  }
  if (boardingClosesAt && boardingClosesAt > departureAt) {
    throw new FlightError("Boarding must close at or before departure.");
  }

  const fares = validateFlightFares(source.fares);

  let imageInput = source.image ?? null;
  if (
    existing &&
    typeof imageInput === "string" &&
    imageInput.startsWith(`/api/flights/${existing.id}/image`)
  ) {
    imageInput = existing.image;
  }
  const imageCheck = validatePoster(imageInput);
  if (!imageCheck.ok) throw new FlightError(imageCheck.error);

  let tags: string[] = [];
  if (source.tags !== undefined && source.tags !== null) {
    if (!Array.isArray(source.tags)) throw new FlightError("Tags must be a list.");
    tags = source.tags
      .map((tag) => (typeof tag === "string" ? tag.trim() : ""))
      .filter(Boolean)
      .slice(0, 20)
      .map((tag) => tag.slice(0, 40));
  }

  return {
    flightNumber,
    routeId,
    aircraftId,
    originCode,
    destinationCode,
    departureAt,
    arrivalAt,
    bookingOpensAt,
    bookingClosesAt,
    checkinOpensAt,
    checkinClosesAt,
    boardingOpensAt,
    boardingClosesAt,
    image: imageCheck.value,
    tags,
    fares,
  };
}

/**
 * Checks the fares against the aircraft seat map: every fare cabin must have seats on the
 * aircraft, and the total seats sold per cabin can never exceed the seats that cabin has.
 */
export function validateFaresAgainstAircraft(fares: NormalizedFlightFare[], aircraft: FlightAircraftRow) {
  const cabinSeats: Record<string, number> = {};
  for (const seat of (aircraft.seats ?? []).filter((s) => !s.blocked)) cabinSeats[seat.cabinClass] = (cabinSeats[seat.cabinClass] ?? 0) + 1;
  const allocated: Record<string, number> = {};
  for (const fare of fares) {
    const available = cabinSeats[fare.cabinClass] ?? 0;
    if (available <= 0) {
      throw new FlightError(
        `Aircraft ${aircraft.registration} has no ${FLIGHT_CABIN_LABELS[fare.cabinClass]} seats for fare "${fare.fareName}".`,
      );
    }
    allocated[fare.cabinClass] = (allocated[fare.cabinClass] ?? 0) + fare.seatsAllocated;
    if (allocated[fare.cabinClass] > available) {
      throw new FlightError(
        `Fares in ${FLIGHT_CABIN_LABELS[fare.cabinClass]} allocate ${allocated[fare.cabinClass]} seats but the aircraft has only ${available}.`,
      );
    }
  }
}

/** Fields that change the published offer and need a new publishing fee. */
export function materialFlightChanges(
  existing: FlightInstance,
  existingFares: FlightFare[],
  next: NormalizedFlight,
): string[] {
  const changes: string[] = [];
  if (existing.flightNumber !== next.flightNumber) changes.push("flightNumber");
  if (existing.routeId !== next.routeId) changes.push("routeId");
  if (existing.aircraftId !== next.aircraftId) changes.push("aircraftId");
  if (existing.originCode !== next.originCode) changes.push("originCode");
  if (existing.destinationCode !== next.destinationCode) changes.push("destinationCode");
  if (new Date(existing.departureAt).getTime() !== next.departureAt.getTime()) changes.push("departureAt");
  if (new Date(existing.arrivalAt).getTime() !== next.arrivalAt.getTime()) changes.push("arrivalAt");
  const fareShape = (fare: {
    cabinClass: string;
    fareName: string;
    fareBasis: string;
    price: number;
    currency: string;
    seatsAllocated: number;
    checkedBaggageKg: number;
    cabinBaggageKg: number;
    refundable: boolean;
    changeable: boolean;
    changeFee: number;
    seatSelection: boolean;
    maxPassengersPerBooking: number;
  }) => ({
    cabinClass: fare.cabinClass,
    fareName: fare.fareName,
    fareBasis: fare.fareBasis,
    price: fare.price,
    currency: fare.currency,
    seatsAllocated: fare.seatsAllocated,
    checkedBaggageKg: fare.checkedBaggageKg,
    cabinBaggageKg: fare.cabinBaggageKg,
    refundable: fare.refundable,
    changeable: fare.changeable,
    changeFee: fare.changeFee,
    seatSelection: fare.seatSelection,
    maxPassengersPerBooking: fare.maxPassengersPerBooking,
  });
  const a = JSON.stringify(existingFares.map(fareShape));
  const b = JSON.stringify(next.fares.map(fareShape));
  if (a !== b) changes.push("fares");
  return changes;
}

/* ── Serializers ── */

export function flightImageUrl(id: number, image: string | null, version?: Date | string | null) {
  if (!image) return null;
  if (!image.startsWith("data:image/")) return image;
  const v = version ? new Date(version).getTime() : 0;
  return `/api/flights/${id}/image?v=${v}`;
}

export function toFlightFareView(fare: FlightFare, bookedCount = 0) {
  return {
    id: fare.id,
    flightId: fare.flightId,
    cabinClass: fare.cabinClass,
    cabinLabel: FLIGHT_CABIN_LABELS[fare.cabinClass] ?? fare.cabinClass,
    fareName: fare.fareName,
    fareBasis: fare.fareBasis,
    price: fare.price,
    currency: fare.currency,
    seatsAllocated: fare.seatsAllocated,
    bookedCount,
    remainingSeats: Math.max(0, fare.seatsAllocated - bookedCount),
    checkedBaggageKg: fare.checkedBaggageKg,
    cabinBaggageKg: fare.cabinBaggageKg,
    refundable: fare.refundable,
    changeable: fare.changeable,
    changeFee: fare.changeFee,
    seatSelection: fare.seatSelection,
    salesOpenAt: fare.salesOpenAt ?? null,
    salesCloseAt: fare.salesCloseAt ?? null,
    maxPassengersPerBooking: fare.maxPassengersPerBooking,
  };
}

export function toFlightView(
  row: FlightInstance,
  fares: FlightFare[],
  extra?: {
    bookedByFareId?: Map<number, number>;
    passengerCount?: number;
    origin?: Airport | null;
    destination?: Airport | null;
    route?: FlightRouteRow | null;
    aircraft?: FlightAircraftRow | null;
    [key: string]: unknown;
  },
) {
  const { bookedByFareId, passengerCount, origin, destination, route, aircraft, ...rest } = extra ?? {};
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    flightNumber: row.flightNumber,
    routeId: row.routeId,
    aircraftId: row.aircraftId ?? null,
    originCode: row.originCode,
    destinationCode: row.destinationCode,
    origin: origin ? toAirportView(origin) : null,
    destination: destination ? toAirportView(destination) : null,
    departureAt: row.departureAt,
    arrivalAt: row.arrivalAt,
    bookingOpensAt: row.bookingOpensAt ?? null,
    bookingClosesAt: row.bookingClosesAt ?? null,
    checkinOpensAt: row.checkinOpensAt ?? null,
    checkinClosesAt: row.checkinClosesAt ?? null,
    boardingOpensAt: row.boardingOpensAt ?? null,
    boardingClosesAt: row.boardingClosesAt ?? null,
    status: row.status,
    operationStatus: row.operationStatus,
    delayMinutes: row.delayMinutes,
    disruptionReason: row.disruptionReason ?? null,
    image: flightImageUrl(row.id, row.image ?? null, row.updatedAt),
    tags: row.tags ?? [],
    fares: fares.map((fare) => toFlightFareView(fare, bookedByFareId?.get(fare.id) ?? 0)),
    passengerCount: passengerCount ?? 0,
    aircraft: aircraft ? toAircraftView(aircraft) : null,
    route: route ? { id: route.id, routeCode: route.routeCode ?? null, durationMinutes: route.durationMinutes } : null,
    publishingPaymentId: row.publishingPaymentId ?? null,
    publishedAt: row.publishedAt ?? null,
    pausedAt: row.pausedAt ?? null,
    archivedAt: row.archivedAt ?? null,
    cancelledAt: row.cancelledAt ?? null,
    rejectedReason: row.rejectedReason ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...rest,
  };
}

export type PublicFlightView = ReturnType<typeof toFlightView> & {
  operator: { id: number; businessName: string; isVerified: boolean } | null;
  bookable: boolean;
};

export function toPublicFlightView(row: FlightInstance, fares: FlightFare[], extra: {
  bookedByFareId?: Map<number, number>;
  origin?: Airport | null;
  destination?: Airport | null;
  operator?: { id: number; businessName: string; isVerified: boolean } | null;
}): PublicFlightView {
  const view = toFlightView(row, fares, {
    bookedByFareId: extra.bookedByFareId,
    origin: extra.origin,
    destination: extra.destination,
  }) as Record<string, unknown>;
  for (const key of [
    "publishingPaymentId",
    "businessProfileId",
    "archivedAt",
    "rejectedReason",
    "pausedAt",
    "createdAt",
    "updatedAt",
  ]) {
    delete view[key];
  }
  return {
    ...(view as unknown as ReturnType<typeof toFlightView>),
    operator: extra.operator ?? null,
    bookable: isFlightBookable(row.status, row.operationStatus),
  };
}

export function toPassengerView(passenger: FlightPassenger) {
  return {
    id: passenger.id,
    bookingId: passenger.bookingId,
    flightId: passenger.flightId,
    name: passenger.name,
    passengerType: passenger.passengerType,
    documentType: passenger.documentType ?? null,
    documentNumber: passenger.documentNumber ?? null,
    seatNumber: passenger.seatNumber ?? null,
    ticketNumber: passenger.ticketNumber,
    boardingToken: passenger.boardingToken,
    status: passenger.status,
    checkedInAt: passenger.checkedInAt ?? null,
    boardedAt: passenger.boardedAt ?? null,
  };
}

export function toFlightBookingView(
  booking: FlightBooking,
  passengers: FlightPassenger[],
  extra?: Record<string, unknown>,
) {
  return {
    id: booking.id,
    businessProfileId: booking.businessProfileId,
    flightId: booking.flightId,
    fareId: booking.fareId ?? null,
    reference: booking.reference,
    paymentId: booking.paymentId ?? null,
    cabinClass: booking.cabinClass,
    cabinLabel: FLIGHT_CABIN_LABELS[booking.cabinClass] ?? booking.cabinClass,
    contactName: booking.contactName,
    contactEmail: booking.contactEmail ?? null,
    contactPhone: booking.contactPhone ?? null,
    passengerCount: booking.passengerCount,
    totalAmount: booking.totalAmount,
    currency: booking.currency,
    status: booking.status,
    bookedAt: booking.bookedAt,
    passengers: passengers.map(toPassengerView),
    ...(extra ?? {}),
  };
}

/* ── Bookability / inventory helpers ── */

export function isFlightBookable(status: FlightListingStatus, operationStatus: FlightOperationStatus): boolean {
  return status === "published" && operationStatus === "scheduled";
}

/** Passengers that still hold a seat: not cancelled and not refunded. */
export const ACTIVE_BOOKING_STATUSES = ["confirmed"] as const;
export const ACTIVE_PASSENGER_STATUSES = ["booked", "checked_in", "boarded"] as const;

export async function fareBookedCounts(fareIds: number[], client: Pick<typeof db, "select"> = db) {
  const map = new Map<number, number>();
  if (fareIds.length === 0) return map;
  const rows = await client
    .select({ fareId: flightBookings.fareId, count: sql<number>`count(*)::int` })
    .from(flightPassengers)
    .innerJoin(flightBookings, eq(flightPassengers.bookingId, flightBookings.id))
    .where(
      and(
        inArray(flightBookings.fareId, fareIds),
        inArray(flightBookings.status, [...ACTIVE_BOOKING_STATUSES]),
        inArray(flightPassengers.status, [...ACTIVE_PASSENGER_STATUSES]),
      ),
    )
    .groupBy(flightBookings.fareId);
  for (const row of rows) {
    if (row.fareId !== null) map.set(row.fareId, Number(row.count));
  }
  return map;
}

export function flightCommissionFor(profileCommissionRate: string | number | null | undefined, amount: number) {
  const rate =
    profileCommissionRate !== null && profileCommissionRate !== undefined
      ? Number(profileCommissionRate)
      : platformFlightCommissionPercent();
  const safeRate = Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : platformFlightCommissionPercent();
  return { rate: safeRate, amount: Math.min(amount, Math.round((amount * safeRate) / 100)) };
}

/* ── Booking preparation (server-side price) ── */

export type NormalizedFlightPassenger = {
  name: string;
  passengerType: "adult" | "child" | "infant";
  documentType: string | null;
  documentNumber: string | null;
};

export type NormalizedFlightBookingRequest = {
  passengers: NormalizedFlightPassenger[];
  contactName: string;
  contactEmail: string | null;
  contactPhone: string;
  totalAmount: number;
  currency: string;
};

export function prepareFlightBooking(
  fare: FlightFare,
  raw: unknown,
  buyerEmail?: string | null,
): NormalizedFlightBookingRequest {
  if (!isRecord(raw)) throw new FlightError("Send the passenger details as JSON.");
  if (!Array.isArray(raw.passengers) || raw.passengers.length === 0) {
    throw new FlightError("Add at least one passenger.");
  }
  if (raw.passengers.length > fare.maxPassengersPerBooking) {
    throw new FlightError(`This fare allows at most ${fare.maxPassengersPerBooking} passenger${fare.maxPassengersPerBooking === 1 ? "" : "s"} per booking.`);
  }
  const passengers: NormalizedFlightPassenger[] = raw.passengers.map((item, index) => {
    if (!isRecord(item)) throw new FlightError(`Passenger ${index + 1} is not valid.`);
    const name = requiredText(item.name, `Passenger ${index + 1} name`, 255, 2);
    const typeRaw = String(item.passengerType ?? "adult").trim();
    if (!["adult", "child", "infant"].includes(typeRaw)) {
      throw new FlightError(`Passenger ${name} type must be adult, child or infant.`);
    }
    return {
      name,
      passengerType: typeRaw as NormalizedFlightPassenger["passengerType"],
      documentType: optionalText(item.documentType, `Passenger ${name} document type`, 30),
      documentNumber: optionalText(item.documentNumber, `Passenger ${name} document number`, 60),
    };
  });

  const contactName = optionalText(raw.contactName, "Contact name", 255) ?? passengers[0].name;
  const contactPhone = requiredText(raw.contactPhone, "Contact phone", 50, 6);
  if (!/\d{6,15}/.test(contactPhone.replace(/\D/g, ""))) {
    throw new FlightError("Enter a valid contact phone number.");
  }
  const contactEmailRaw = optionalText(raw.contactEmail, "Contact email", 255) ?? buyerEmail ?? null;
  if (contactEmailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmailRaw)) {
    throw new FlightError("Enter a valid contact email address.");
  }
  if (fare.currency.toUpperCase() !== "MWK") throw new FlightError("Only MWK flight fares can be paid right now.");
  const totalAmount = fare.price * passengers.length;
  if (!Number.isInteger(totalAmount) || totalAmount <= 0 || totalAmount > 1_000_000_000) {
    throw new FlightError("This flight fare has no payable amount.");
  }
  return {
    passengers,
    contactName,
    contactEmail: contactEmailRaw ? contactEmailRaw.toLowerCase() : null,
    contactPhone,
    totalAmount,
    currency: fare.currency.toUpperCase(),
  };
}

/* ── Fulfilment: paid flight booking → booking + e-tickets + seats ── */

export type FlightBookingIntent = {
  kind: "flight-booking";
  flightId: number;
  fareId: number;
  businessProfileId: number;
  flightNumber: string;
  originCode: string;
  destinationCode: string;
  cabinClass: FlightCabinClass;
  passengers: NormalizedFlightPassenger[];
  contactName: string;
  contactEmail: string | null;
  contactPhone: string;
  totalAmount: number;
};

export type FlightFulfilment =
  | { booking: FlightBooking; passengers: FlightPassenger[]; created: boolean; problem?: undefined }
  | { booking?: undefined; passengers?: undefined; created: false; problem: "not-ready" | "price-mismatch" | "unavailable" | "sold-out" | "closed" };

export function flightReference() {
  return `LMT-FLT-${crypto.randomBytes(5).toString("hex").toUpperCase()}`;
}

/**
 * Turns a SUCCEEDED flight-booking payment into exactly one confirmed booking with one
 * e-ticket per passenger. Idempotent: the payment row is locked and bookings.payment_id is
 * unique. Seats are assigned atomically; a flight with no free seats is flagged for refund
 * instead of overselling.
 */
export async function fulfilFlightBooking(paymentId: number): Promise<FlightFulfilment> {
  let problem: FlightFulfilment["problem"];
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`);
    const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
    if (!payment || payment.status !== "succeeded") return null;

    const meta = (payment.metadata ?? {}) as Record<string, unknown>;
    const rawIntent = meta.intent as Partial<FlightBookingIntent> | undefined;
    if (!rawIntent || rawIntent.kind !== "flight-booking") return null;
    if (!Number.isInteger(rawIntent.flightId) || !Number.isInteger(rawIntent.fareId)) return null;
    if (!Number.isInteger(rawIntent.businessProfileId)) return null;
    if (!Array.isArray(rawIntent.passengers) || rawIntent.passengers.length === 0) return null;
    const intent = rawIntent as FlightBookingIntent;
    if (typeof intent.totalAmount !== "number") return null;

    const [existing] = await tx.select().from(flightBookings).where(eq(flightBookings.paymentId, payment.id)).limit(1);
    if (existing) {
      const existingPassengers = await tx
        .select()
        .from(flightPassengers)
        .where(eq(flightPassengers.bookingId, existing.id));
      return { booking: existing, passengers: existingPassengers, created: false };
    }

    if (payment.businessProfileId !== intent.businessProfileId || meta.collection !== "business") {
      problem = "unavailable";
      return null;
    }
    if (Math.round(payment.amount) !== intent.totalAmount || payment.currency.toUpperCase() !== "MWK") {
      problem = "price-mismatch";
      return null;
    }

    // Lock the flight row so two payments can never claim the same seat or oversell inventory.
    await tx.execute(sql`SELECT id FROM flight_instances WHERE id = ${intent.flightId} FOR UPDATE`);
    const [flight] = await tx
      .select()
      .from(flightInstances)
      .where(eq(flightInstances.id, intent.flightId))
      .limit(1);
    if (
      !flight ||
      flight.businessProfileId !== intent.businessProfileId ||
      !["published", "paused"].includes(flight.status) ||
      ["cancelled", "completed", "arrived", "departed"].includes(flight.operationStatus)
    ) {
      problem = "unavailable";
      await tx
        .insert(reconciliationFlags)
        .values({
          gatewayRef: payment.reference,
          amount: payment.amount,
          currency: payment.currency,
          issue: `Paid for flight #${intent.flightId} but the flight is no longer available. Refund required.`,
          status: "needs-review",
        })
        .onConflictDoNothing();
      return null;
    }
    if (new Date(flight.departureAt).getTime() <= Date.now()) {
      problem = "closed";
      await tx
        .insert(reconciliationFlags)
        .values({
          gatewayRef: payment.reference,
          amount: payment.amount,
          currency: payment.currency,
          issue: `Paid for flight #${flight.id} after departure. Refund or rebook required.`,
          status: "needs-review",
        })
        .onConflictDoNothing();
      return null;
    }

    const [fare] = await tx
      .select()
      .from(flightFares)
      .where(and(eq(flightFares.id, intent.fareId), eq(flightFares.flightId, flight.id)))
      .limit(1);
    if (!fare) {
      problem = "unavailable";
      await tx
        .insert(reconciliationFlags)
        .values({
          gatewayRef: payment.reference,
          amount: payment.amount,
          currency: payment.currency,
          issue: `Paid for fare #${intent.fareId} on flight #${flight.id} but the fare no longer exists. Refund required.`,
          status: "needs-review",
        })
        .onConflictDoNothing();
      return null;
    }
    const expectedTotal = fare.price * intent.passengers.length;
    if (expectedTotal !== payment.amount || fare.currency.toUpperCase() !== payment.currency.toUpperCase()) {
      problem = "price-mismatch";
      return null;
    }

    const [{ count: alreadyBooked }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(flightPassengers)
      .innerJoin(flightBookings, eq(flightPassengers.bookingId, flightBookings.id))
      .where(
        and(
          eq(flightBookings.fareId, fare.id),
          inArray(flightBookings.status, [...ACTIVE_BOOKING_STATUSES]),
          inArray(flightPassengers.status, [...ACTIVE_PASSENGER_STATUSES]),
        ),
      );
    if (Number(alreadyBooked) + intent.passengers.length > fare.seatsAllocated) {
      problem = "sold-out";
      await tx
        .insert(reconciliationFlags)
        .values({
          gatewayRef: payment.reference,
          amount: payment.amount,
          currency: payment.currency,
          issue: `Paid for ${intent.passengers.length} seat(s) on flight ${flight.flightNumber} (${fare.cabinClass}) but the fare is sold out. Refund required.`,
          status: "needs-review",
        })
        .onConflictDoNothing();
      return null;
    }

    // Assign specific seats from the aircraft seat map when the fare allows seat selection.
    const seats: (string | null)[] = intent.passengers.map(() => null);
    if (fare.seatSelection) {
      const [aircraft] = flight.aircraftId
        ? await tx
            .select()
            .from(flightAircraft)
            .where(eq(flightAircraft.id, flight.aircraftId))
            .limit(1)
        : [];
      if (aircraft) {
        await tx.execute(sql`SELECT id FROM flight_aircraft WHERE id = ${aircraft.id} FOR UPDATE`);
        const used = await tx
          .select({ seatNumber: flightPassengers.seatNumber })
          .from(flightPassengers)
          .where(and(eq(flightPassengers.flightId, flight.id), sql`${flightPassengers.seatNumber} IS NOT NULL`));
        const usedSet = new Set(used.map((row) => (row.seatNumber ?? "").toUpperCase()));
        const free = (aircraft.seats ?? [])
          .filter((seat) => !seat.blocked && seat.cabinClass === fare.cabinClass && !usedSet.has(seat.seatNumber.toUpperCase()))
          .sort((a, b) => a.row - b.row || a.column.localeCompare(b.column))
          .slice(0, intent.passengers.length)
          .map((seat) => seat.seatNumber);
        if (free.length < intent.passengers.length) {
          problem = "sold-out";
          await tx
            .insert(reconciliationFlags)
            .values({
              gatewayRef: payment.reference,
              amount: payment.amount,
              currency: payment.currency,
              issue: `Paid for ${intent.passengers.length} seat(s) on flight ${flight.flightNumber} but only ${free.length} seat(s) remain on the aircraft map. Refund required.`,
              status: "needs-review",
            })
            .onConflictDoNothing();
          return null;
        }
        for (let i = 0; i < free.length; i++) seats[i] = free[i];
      }
    }

    const reference = flightReference();
    const [profile] = await tx
      .select({ commissionRate: businessProfiles.commissionRate })
      .from(businessProfiles)
      .where(eq(businessProfiles.id, payment.businessProfileId))
      .limit(1);
    const commission = flightCommissionFor(profile?.commissionRate, payment.amount);

    const [created] = await tx
      .insert(flightBookings)
      .values({
        businessProfileId: payment.businessProfileId,
        flightId: flight.id,
        fareId: fare.id,
        reference,
        paymentId: payment.id,
        cabinClass: fare.cabinClass,
        contactName: intent.contactName || intent.passengers[0].name,
        contactEmail: intent.contactEmail ?? (typeof meta.buyerEmail === "string" ? meta.buyerEmail : null),
        contactPhone: intent.contactPhone,
        passengerCount: intent.passengers.length,
        totalAmount: payment.amount,
        currency: payment.currency,
        commissionRate: commission.rate.toFixed(2),
        commissionAmount: commission.amount,
        status: "confirmed",
        createdByUserId: payment.userId,
      })
      .returning();

    const createdPassengers: FlightPassenger[] = [];
    for (let i = 0; i < intent.passengers.length; i++) {
      const p = intent.passengers[i];
      const [passenger] = await tx
        .insert(flightPassengers)
        .values({
          bookingId: created.id,
          flightId: flight.id,
          name: p.name,
          passengerType: p.passengerType ?? "adult",
          documentType: p.documentType ?? null,
          documentNumber: p.documentNumber ?? null,
          seatNumber: seats[i],
          ticketNumber: `LMT-ETK-${crypto.randomBytes(6).toString("hex").toUpperCase()}`,
          boardingToken: crypto.randomBytes(18).toString("hex"),
          status: "booked",
        })
        .returning();
      createdPassengers.push(passenger);
    }

    await tx.insert(bookings).values({
      userId: payment.userId,
      kind: "flight",
      reference,
      title: `${flight.flightNumber} ${flight.originCode} → ${flight.destinationCode}`,
      detail: `${FLIGHT_CABIN_LABELS[fare.cabinClass]} · ${intent.passengers.length} passenger${intent.passengers.length === 1 ? "" : "s"}`,
      scheduledFor: flight.departureAt,
      amount: payment.amount,
      currency: payment.currency,
      paymentId: payment.id,
      quantity: intent.passengers.length,
      status: "upcoming",
    });

    return { booking: created, passengers: createdPassengers, created: true };
  });

  if (result) return result;
  return { created: false, problem: problem ?? "not-ready" };
}

export function isFlightBookingPayment(metadata: unknown): boolean {
  const meta = (metadata ?? {}) as Record<string, unknown>;
  const intent = meta.intent as Record<string, unknown> | undefined;
  return meta.paymentType === "flight-booking" || intent?.kind === "flight-booking";
}

/* ── Check-in and boarding ── */

export function boardingPassView(passenger: FlightPassenger, flight: FlightInstance, booking: FlightBooking) {
  return {
    bookingReference: booking.reference,
    passengerName: passenger.name,
    flightNumber: flight.flightNumber,
    originCode: flight.originCode,
    destinationCode: flight.destinationCode,
    departureAt: flight.departureAt,
    arrivalAt: flight.arrivalAt,
    cabinClass: booking.cabinClass,
    seatNumber: passenger.seatNumber ?? null,
    ticketNumber: passenger.ticketNumber,
    boardingToken: passenger.boardingToken,
    status: passenger.status,
    checkedInAt: passenger.checkedInAt ?? null,
  };
}

/** Result values recorded for every gate scan attempt. */
export type BoardingScanResult =
  | "boarded"
  | "already-boarded"
  | "invalid"
  | "wrong-flight"
  | "cancelled"
  | "not-paid"
  | "flight-closed";

export async function scanBoardingToken(
  flightId: number,
  token: string,
  staffUserId: number,
  device: string | null,
): Promise<{
  result: BoardingScanResult;
  message: string;
  passenger?: FlightPassenger;
  flight?: FlightInstance;
}> {
  const cleanToken = token.trim();
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM flight_instances WHERE id = ${flightId} FOR UPDATE`);
    const [flight] = await tx.select().from(flightInstances).where(eq(flightInstances.id, flightId)).limit(1);
    if (!flight) return { result: "invalid" as const, message: "Flight not found." };

    const [passenger] = cleanToken
      ? await tx.select().from(flightPassengers).where(eq(flightPassengers.boardingToken, cleanToken)).limit(1)
      : [];
    let result: BoardingScanResult = "invalid";
    let message = "Boarding pass is not valid.";
    let eligible = false;

    if (!passenger) {
      result = "invalid";
      message = "Boarding pass is not valid.";
    } else if (passenger.flightId !== flight.id) {
      result = "wrong-flight";
      message = "This boarding pass belongs to another flight.";
    } else if (flight.operationStatus === "cancelled") {
      result = "cancelled";
      message = "This flight is cancelled. Boarding is closed.";
    } else if (["departed", "arrived", "completed"].includes(flight.operationStatus)) {
      result = "flight-closed";
      message = "This flight has already departed. Boarding is closed.";
    } else if (["cancelled", "refunded"].includes(passenger.status)) {
      result = "cancelled";
      message = "This passenger ticket is cancelled or refunded.";
    } else if (passenger.status === "boarded") {
      result = "already-boarded";
      message = "This passenger was already boarded.";
    } else if (!["booked", "checked_in"].includes(passenger.status)) {
      result = "cancelled";
      message = "This passenger cannot board.";
    } else {
      const [booking] = await tx.select().from(flightBookings).where(eq(flightBookings.id, passenger.bookingId)).limit(1);
      if (!booking || booking.status !== "confirmed") {
        result = "cancelled";
        message = "This booking is not confirmed.";
      } else if (booking.paymentId) {
        const [payment] = await tx.select({ status: payments.status }).from(payments).where(eq(payments.id, booking.paymentId)).limit(1);
        if (payment && payment.status !== "succeeded") {
          result = "not-paid";
          message = "This booking has no confirmed payment.";
        } else {
          eligible = true;
        }
      } else {
        eligible = true;
      }
    }

    if (eligible && passenger) {
      const now = new Date();
      const [updated] = await tx
        .update(flightPassengers)
        .set({
          status: "boarded",
          boardedAt: now,
          boardedByUserId: staffUserId,
          checkedInAt: passenger.checkedInAt ?? now,
          checkedInByUserId: passenger.checkedInByUserId ?? staffUserId,
          updatedAt: now,
        })
        .where(
          and(
            eq(flightPassengers.id, passenger.id),
            inArray(flightPassengers.status, ["booked", "checked_in"]),
          ),
        )
        .returning();
      if (updated) {
        result = "boarded";
        message = `Boarded ${passenger.name}${passenger.seatNumber ? ` · seat ${passenger.seatNumber}` : ""}.`;
      } else {
        const [again] = await tx.select().from(flightPassengers).where(eq(flightPassengers.id, passenger.id)).limit(1);
        if (again?.status === "boarded") {
          result = "already-boarded";
          message = "This passenger was already boarded.";
        } else {
          result = "cancelled";
          message = "This passenger cannot board.";
        }
      }
    }

    await tx.insert(flightBoardingScans).values({
      flightId: flight.id,
      passengerId: passenger && passenger.flightId === flight.id ? passenger.id : null,
      token: cleanToken.slice(0, 255) || null,
      result,
      staffUserId,
      device: device ? device.slice(0, 100) : null,
    });

    const [fresh] = passenger ? await tx.select().from(flightPassengers).where(eq(flightPassengers.id, passenger.id)).limit(1) : [];
    return { result, message, ...(fresh ? { passenger: fresh } : {}), flight };
  });
}

/**
 * Controlled operational transitions: open-boarding → close-boarding/depart → arrive → complete,
 * plus delay and cancel. Invalid transitions throw a FlightError(409).
 */
export function nextOperationState(
  current: FlightOperationStatus,
  action: "open-boarding" | "close-boarding" | "depart" | "arrive" | "complete" | "delay" | "cancel",
): FlightOperationStatus {
  if (action === "delay") {
    if (!["scheduled", "delayed", "boarding"].includes(current)) {
      throw new FlightError(`A flight that is ${current} cannot be delayed.`, 409);
    }
    return "delayed";
  }
  if (action === "cancel") {
    if (["cancelled", "arrived", "completed"].includes(current)) {
      throw new FlightError(`A flight that is ${current} cannot be cancelled.`, 409);
    }
    return "cancelled";
  }
  if (action === "open-boarding") {
    if (!["scheduled", "delayed"].includes(current)) {
      throw new FlightError(`Boarding cannot open from ${current}.`, 409);
    }
    return "boarding";
  }
  if (action === "close-boarding") {
    if (current !== "boarding") throw new FlightError("Boarding is not open for this flight.", 409);
    return "boarding";
  }
  if (action === "depart") {
    if (!["scheduled", "delayed", "boarding"].includes(current)) {
      throw new FlightError(`A flight that is ${current} cannot depart.`, 409);
    }
    return "departed";
  }
  if (action === "arrive") {
    if (current !== "departed") throw new FlightError("Only a departed flight can be marked arrived.", 409);
    return "arrived";
  }
  if (action === "complete") {
    if (current !== "arrived") throw new FlightError("Only an arrived flight can be completed.", 409);
    return "completed";
  }
  throw new FlightError("Unknown flight operation.", 400);
}

/* ── Shared operator queries ── */

/** Recent publishing payments for one flight, exactly like parcel services (service = 'flight'). */
export async function flightPublishingPaymentsFor(flightId: number, businessProfileId: number) {
  const rows = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.businessProfileId, businessProfileId),
        sql`${payments.metadata}->>'paymentType' = 'publishing-fee'`,
        sql`${payments.metadata}->>'service' = 'flight'`,
        sql`${payments.metadata}->>'listingId' = ${String(flightId)}`,
      ),
    )
    .orderBy(sql`${payments.createdAt} DESC`)
    .limit(10);
  return rows.map((payment) => ({
    id: payment.id,
    status: payment.status,
    amount: payment.amount,
    currency: payment.currency,
    method: payment.method,
    reference: payment.reference,
    paidAt: payment.paidAt ?? null,
    createdAt: payment.createdAt,
    metadata: payment.metadata,
  }));
}

/** Counts active passengers (booked, checked-in or boarded) on a flight. */
export async function activePassengerCountForFlight(flightId: number, client: Pick<typeof db, "select"> = db) {
  const [row] = await client
    .select({ count: sql<number>`count(*)::int` })
    .from(flightPassengers)
    .innerJoin(flightBookings, eq(flightPassengers.bookingId, flightBookings.id))
    .where(
      and(
        eq(flightPassengers.flightId, flightId),
        inArray(flightBookings.status, [...ACTIVE_BOOKING_STATUSES]),
        inArray(flightPassengers.status, [...ACTIVE_PASSENGER_STATUSES]),
      ),
    );
  return Number(row?.count ?? 0);
}

/** True when the aircraft is already assigned to an overlapping live flight for this operator. */
export async function aircraftHasOverlap(
  businessProfileId: number,
  aircraftId: number,
  departureAt: Date,
  arrivalAt: Date,
  excludeFlightId?: number,
) {
  const rows = await db
    .select({ id: flightInstances.id, flightNumber: flightInstances.flightNumber, departureAt: flightInstances.departureAt, arrivalAt: flightInstances.arrivalAt })
    .from(flightInstances)
    .where(
      and(
        eq(flightInstances.businessProfileId, businessProfileId),
        eq(flightInstances.aircraftId, aircraftId),
        inArray(flightInstances.status, ["pending_payment", "ready_to_publish", "published", "paused"]),
        notInArray(flightInstances.operationStatus, ["cancelled", "completed"]),
        sql`${flightInstances.departureAt} < ${arrivalAt}`,
        sql`${flightInstances.arrivalAt} > ${departureAt}`,
        ...(excludeFlightId ? [sql`${flightInstances.id} <> ${excludeFlightId}`] : []),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export function airportsByCodeMap(rows: Airport[]) {
  return new Map(rows.map((row) => [row.code.toUpperCase(), row]));
}

export type FlightOperationAction =
  | "open-boarding"
  | "close-boarding"
  | "delay"
  | "cancel"
  | "depart"
  | "arrive"
  | "complete";

/**
 * Applies a controlled operational change to one owned flight and keeps the customer read-model
 * booking in step when the flight completes. Returns the updated flight.
 */
export async function applyFlightOperation(
  flight: FlightInstance,
  action: FlightOperationAction,
  body: Record<string, unknown>,
): Promise<FlightInstance> {
  const next = nextOperationState(flight.operationStatus, action);
  let delayMinutes = flight.delayMinutes;
  let disruptionReason = flight.disruptionReason ?? null;
  let cancelledAt = flight.cancelledAt ?? null;

  if (action === "delay") {
    delayMinutes = integer(body.delayMinutes, "Delay minutes", { min: 1, max: 2880 });
    disruptionReason = requiredText(body.reason, "Delay reason", 300, 3);
  }
  if (action === "cancel") {
    disruptionReason = requiredText(body.reason, "Cancellation reason", 300, 3);
    cancelledAt = new Date();
  }

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(flightInstances)
      .set({
        operationStatus: next,
        delayMinutes,
        disruptionReason,
        cancelledAt,
        ...(action === "cancel" ? { pausedAt: null } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(flightInstances.id, flight.id),
          eq(flightInstances.businessProfileId, flight.businessProfileId),
          eq(flightInstances.operationStatus, flight.operationStatus),
        ),
      )
      .returning();
    if (!updated) throw new FlightError("The flight changed in another request. Refresh and try again.", 409);

    if (action === "complete") {
      await tx
        .update(flightBookings)
        .set({ status: "completed", updatedAt: new Date() })
        .where(and(eq(flightBookings.flightId, flight.id), eq(flightBookings.status, "confirmed")));
      await tx.execute(sql`
        UPDATE bookings SET status = 'completed', updated_at = now()
        WHERE reference IN (SELECT reference FROM flight_bookings WHERE flight_id = ${flight.id})
      `);
    }
    return updated;
  });
}
