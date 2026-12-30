import crypto from "crypto";
import { and, eq, gte, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  businessProfiles,
  bookings,
  parcelEvents,
  parcelServices,
  parcels,
  payments,
  reconciliationFlags,
  type Parcel,
  type ParcelBranch,
  type ParcelPricingBreakdown,
  type ParcelPricingModel,
  type ParcelService,
  type ParcelServiceStatus,
  type ParcelShipmentStatus,
} from "@/drizzle/schema";
import { publishingFeeMwk, platformParcelCommissionPercent } from "@/lib/fees";
import { validatePoster } from "@/lib/poster";
import { merchantSettingsView } from "@/lib/merchant";

/* ── Constants shared by the API and dashboard ── */

export const PARCEL_SERVICE_STATUSES: ParcelServiceStatus[] = [
  "draft",
  "pending_payment",
  "ready_to_publish",
  "published",
  "paused",
  "rejected",
  "expired",
  "archived",
];

export const PARCEL_PRICING_MODELS: ParcelPricingModel[] = ["base_per_kg", "flat", "distance"];

export const PARCEL_CATEGORIES = [
  "documents",
  "clothing",
  "electronics",
  "food",
  "cosmetics",
  "books",
  "household",
  "fragile",
  "auto_parts",
  "medical_supplies",
  "general_goods",
] as const;

export const PARCEL_OPERATING_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/** PayChangu currently settles MWK only, so services must price in MWK. */
export const PARCEL_CURRENCIES = ["MWK"] as const;

export const PARCEL_STATUS_FLOW: Record<ParcelShipmentStatus, ParcelShipmentStatus[]> = {
  registered: ["picked-up", "in-transit", "cancelled"],
  "picked-up": ["in-transit", "at-branch", "out-for-delivery", "delivery-failed", "returned", "cancelled"],
  "in-transit": ["at-branch", "out-for-delivery", "delivery-failed", "returned"],
  "at-branch": ["in-transit", "out-for-delivery", "delivery-failed", "returned"],
  "out-for-delivery": ["delivered", "delivery-failed", "returned"],
  "delivery-failed": ["out-for-delivery", "returned", "cancelled"],
  delivered: [],
  failed: ["out-for-delivery", "returned"],
  cancelled: [],
  returned: [],
};

export class ParcelError extends Error {
  constructor(message: string, public status = 400, public code?: string) {
    super(message);
    this.name = "ParcelError";
  }
}

/** Fields that change coverage, price or the identity of a published service and need a new publishing fee. */
const MATERIAL_FIELDS = [
  "name",
  "originCoverage",
  "destinationCoverage",
  "acceptedParcelCategories",
  "pricingModel",
  "baseFee",
  "perKgFee",
  "perKmFee",
  "pickupSurcharge",
  "handlingFee",
  "insuranceRatePercent",
  "currency",
  "minimumWeightKg",
  "maximumWeightKg",
  "expectedDeliveryMinDays",
  "expectedDeliveryMaxDays",
  "operatingDays",
  "branches",
  "pickupEnabled",
  "localDelivery",
] as const;

export type NormalizedParcelService = {
  name: string;
  description: string;
  originCoverage: string[];
  destinationCoverage: string[];
  acceptedParcelCategories: string[];
  prohibitedItemsPolicy: string;
  pricingModel: ParcelPricingModel;
  baseFee: number;
  perKgFee: number;
  perKmFee: number;
  pickupSurcharge: number;
  handlingFee: number;
  insuranceRatePercent: string;
  currency: string;
  minimumWeightKg: string;
  maximumWeightKg: string;
  expectedDeliveryMinDays: number;
  expectedDeliveryMaxDays: number;
  operatingDays: string[];
  branches: ParcelBranch[];
  contactName: string;
  contactPhone: string;
  cancellationPolicy: string;
  failedDeliveryPolicy: string;
  refundPolicy: string;
  maxLengthCm: number | null;
  maxWidthCm: number | null;
  maxHeightCm: number | null;
  declaredValueLimit: number | null;
  pickupEnabled: boolean;
  localDelivery: boolean;
  dailyCapacity: number | null;
  image: string | null;
  tags: string[];
};

/* ── Small validation helpers ── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function requiredText(value: unknown, label: string, max: number, min = 1): string {
  if (typeof value !== "string") throw new ParcelError(`${label} is required.`);
  const text = value.trim();
  if (text.length < min) throw new ParcelError(`${label} is required.`);
  if (text.length > max) throw new ParcelError(`${label} must be ${max} characters or fewer.`);
  return text;
}

function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ParcelError(`${label} must be text.`);
  const text = value.trim();
  if (!text) return null;
  if (text.length > max) throw new ParcelError(`${label} must be ${max} characters or fewer.`);
  return text;
}

function textList(
  value: unknown,
  label: string,
  options: { min?: number; max: number; itemMax: number; allowed?: readonly string[] },
): string[] {
  if (!Array.isArray(value)) throw new ParcelError(`${label} must be a list.`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw new ParcelError(`${label} must contain text values.`);
    const item = raw.trim();
    if (!item) continue;
    if (item.length > options.itemMax) {
      throw new ParcelError(`${label} values must be ${options.itemMax} characters or fewer.`);
    }
    if (options.allowed && !options.allowed.includes(item)) {
      throw new ParcelError(`${label} contains an unsupported value: ${item}.`);
    }
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  if (options.min !== undefined && out.length < options.min) {
    throw new ParcelError(`${label} needs at least ${options.min} value${options.min === 1 ? "" : "s"}.`);
  }
  if (out.length > options.max) throw new ParcelError(`${label} can have at most ${options.max} values.`);
  return out;
}

function integer(
  value: unknown,
  label: string,
  options: { min?: number; max?: number; fallback?: number } = {},
): number {
  if ((value === undefined || value === null || value === "") && options.fallback !== undefined) {
    return options.fallback;
  }
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new ParcelError(`${label} must be a whole number.`);
  if (options.min !== undefined && n < options.min) {
    throw new ParcelError(`${label} must be at least ${options.min}.`);
  }
  if (options.max !== undefined && n > options.max) {
    throw new ParcelError(`${label} must be at most ${options.max}.`);
  }
  return n;
}

function optionalInteger(
  value: unknown,
  label: string,
  options: { min?: number; max?: number } = {},
): number | null {
  if (value === undefined || value === null || value === "") return null;
  return integer(value, label, options);
}

function numberValue(value: unknown, label: string, options: { min?: number; max?: number } = {}): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new ParcelError(`${label} must be a number.`);
  if (options.min !== undefined && n < options.min) throw new ParcelError(`${label} must be at least ${options.min}.`);
  if (options.max !== undefined && n > options.max) throw new ParcelError(`${label} must be at most ${options.max}.`);
  return n;
}

function bool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  throw new ParcelError("A yes/no field has an invalid value.");
}

function moneyLabel(value: string): string {
  return `MWK ${Number(value).toLocaleString("en-US")}`;
}

/* ── Service input validation ── */

function existingServiceInput(row: ParcelService): Record<string, unknown> {
  return {
    name: row.name,
    description: row.description,
    originCoverage: row.originCoverage ?? [],
    destinationCoverage: row.destinationCoverage ?? [],
    acceptedParcelCategories: row.acceptedParcelCategories ?? [],
    prohibitedItemsPolicy: row.prohibitedItemsPolicy,
    pricingModel: row.pricingModel,
    baseFee: row.baseFee,
    perKgFee: row.perKgFee,
    perKmFee: row.perKmFee,
    pickupSurcharge: row.pickupSurcharge,
    handlingFee: row.handlingFee,
    insuranceRatePercent: row.insuranceRatePercent,
    currency: row.currency,
    minimumWeightKg: row.minimumWeightKg,
    maximumWeightKg: row.maximumWeightKg,
    expectedDeliveryMinDays: row.expectedDeliveryMinDays,
    expectedDeliveryMaxDays: row.expectedDeliveryMaxDays,
    operatingDays: row.operatingDays ?? [],
    branches: row.branches ?? [],
    contactName: row.contactName,
    contactPhone: row.contactPhone,
    cancellationPolicy: row.cancellationPolicy,
    failedDeliveryPolicy: row.failedDeliveryPolicy,
    refundPolicy: row.refundPolicy,
    maxLengthCm: row.maxLengthCm,
    maxWidthCm: row.maxWidthCm,
    maxHeightCm: row.maxHeightCm,
    declaredValueLimit: row.declaredValueLimit,
    pickupEnabled: row.pickupEnabled,
    localDelivery: row.localDelivery,
    dailyCapacity: row.dailyCapacity,
    image: row.image,
    tags: row.tags ?? [],
  };
}

/**
 * Validates a full service payload. On update, the caller passes the existing row;
 * only known fields from `raw` overwrite it, so status, owner, payment and timestamps
 * can never be mass-assigned by the client.
 */
export function validateParcelServiceInput(
  raw: unknown,
  existing?: ParcelService,
): NormalizedParcelService {
  if (!isRecord(raw)) throw new ParcelError("Send the parcel service details as JSON.");
  const source: Record<string, unknown> = existing ? existingServiceInput(existing) : {};
  if (existing) {
    for (const key of Object.keys(existingServiceInput(existing))) {
      if (raw[key] !== undefined) source[key] = raw[key];
    }
  } else {
    Object.assign(source, raw);
  }

  const name = requiredText(source.name, "Service name", 160, 3);
  const description = requiredText(source.description, "Description", 3000, 10);
  const originCoverage = textList(source.originCoverage, "Origin coverage", { min: 1, max: 60, itemMax: 80 });
  const destinationCoverage = textList(source.destinationCoverage, "Destination coverage", {
    min: 1,
    max: 60,
    itemMax: 80,
  });
  const acceptedParcelCategories = textList(source.acceptedParcelCategories, "Accepted parcel categories", {
    min: 1,
    max: PARCEL_CATEGORIES.length,
    itemMax: 50,
    allowed: PARCEL_CATEGORIES,
  });
  const prohibitedItemsPolicy = requiredText(source.prohibitedItemsPolicy, "Prohibited items policy", 5000, 5);

  const pricingModelRaw = String(source.pricingModel ?? "base_per_kg").trim();
  if (!PARCEL_PRICING_MODELS.includes(pricingModelRaw as ParcelPricingModel)) {
    throw new ParcelError("Choose base_per_kg, flat or distance pricing.");
  }
  const pricingModel = pricingModelRaw as ParcelPricingModel;

  const currency = String(source.currency ?? "MWK").trim().toUpperCase();
  if (!PARCEL_CURRENCIES.includes(currency as (typeof PARCEL_CURRENCIES)[number])) {
    throw new ParcelError("Only MWK is supported for parcel services right now.");
  }

  const MAX_MONEY = 1_000_000_000;
  const baseFee = integer(source.baseFee, "Base fee", { min: 0, max: MAX_MONEY, fallback: 0 });
  const perKgFee = integer(source.perKgFee, "Per-kg fee", { min: 0, max: MAX_MONEY, fallback: 0 });
  const perKmFee = integer(source.perKmFee, "Per-km fee", { min: 0, max: MAX_MONEY, fallback: 0 });
  const pickupSurcharge = integer(source.pickupSurcharge, "Pickup surcharge", { min: 0, max: MAX_MONEY, fallback: 0 });
  const handlingFee = integer(source.handlingFee, "Handling fee", { min: 0, max: MAX_MONEY, fallback: 0 });
  const insuranceRate = numberValue(source.insuranceRatePercent ?? 0, "Insurance rate", { min: 0, max: 100 });

  if (pricingModel === "base_per_kg" && perKgFee <= 0) {
    throw new ParcelError("Per-kg pricing needs a per-kg fee above zero.");
  }
  if (pricingModel === "flat" && baseFee <= 0) {
    throw new ParcelError("Flat pricing needs a base fee above zero.");
  }
  if (pricingModel === "distance" && perKmFee <= 0) {
    throw new ParcelError("Distance pricing needs a per-km fee above zero.");
  }
  if (baseFee + perKgFee + perKmFee + pickupSurcharge + handlingFee <= 0) {
    throw new ParcelError("Set at least one delivery charge above zero.");
  }

  const minWeight = numberValue(source.minimumWeightKg, "Minimum weight", { min: 0.01, max: 100_000 });
  const maxWeight = numberValue(source.maximumWeightKg, "Maximum weight", { min: 0.01, max: 100_000 });
  if (minWeight > maxWeight) throw new ParcelError("Minimum weight cannot be more than maximum weight.");

  const minDays = integer(source.expectedDeliveryMinDays, "Minimum delivery days", { min: 0, max: 365 });
  const maxDays = integer(source.expectedDeliveryMaxDays, "Maximum delivery days", { min: 0, max: 365 });
  if (minDays > maxDays) throw new ParcelError("Minimum delivery days cannot be more than maximum delivery days.");

  const operatingDays = textList(source.operatingDays, "Operating days", {
    min: 1,
    max: 7,
    itemMax: 3,
    allowed: PARCEL_OPERATING_DAYS,
  }).map((day) => day.toLowerCase());

  if (!Array.isArray(source.branches) || source.branches.length === 0) {
    throw new ParcelError("Add at least one branch or drop-off point.");
  }
  if (source.branches.length > 20) throw new ParcelError("A service can have at most 20 branches or drop-off points.");
  const branches: ParcelBranch[] = source.branches.map((branch, index) => {
    if (!isRecord(branch)) throw new ParcelError(`Branch ${index + 1} is not valid.`);
    return {
      name: requiredText(branch.name, `Branch ${index + 1} name`, 120, 2),
      address: requiredText(branch.address, `Branch ${index + 1} address`, 300, 3),
      city: optionalText(branch.city, `Branch ${index + 1} city`, 100),
      phone: optionalText(branch.phone, `Branch ${index + 1} phone`, 50),
      hours: optionalText(branch.hours, `Branch ${index + 1} opening hours`, 100),
    };
  });

  const contactName = requiredText(source.contactName, "Contact name", 160, 2);
  const contactPhone = requiredText(source.contactPhone, "Contact phone", 50, 7);
  if (!/\d{7,15}/.test(contactPhone.replace(/\D/g, ""))) {
    throw new ParcelError("Enter a valid contact phone number.");
  }

  const cancellationPolicy = requiredText(source.cancellationPolicy, "Cancellation policy", 3000, 5);
  const failedDeliveryPolicy = requiredText(source.failedDeliveryPolicy, "Failed delivery policy", 3000, 5);
  const refundPolicy = requiredText(source.refundPolicy, "Refund policy", 3000, 5);

  const maxLengthCm = optionalInteger(source.maxLengthCm, "Maximum length", { min: 1, max: 5000 });
  const maxWidthCm = optionalInteger(source.maxWidthCm, "Maximum width", { min: 1, max: 5000 });
  const maxHeightCm = optionalInteger(source.maxHeightCm, "Maximum height", { min: 1, max: 5000 });
  const declaredValueLimit = optionalInteger(source.declaredValueLimit, "Declared-value limit", {
    min: 0,
    max: MAX_MONEY,
  });
  const pickupEnabled = bool(source.pickupEnabled, false);
  const localDelivery = bool(source.localDelivery, false);
  const dailyCapacity = optionalInteger(source.dailyCapacity, "Daily capacity", { min: 1, max: 1_000_000 });
  const tags = source.tags === undefined || source.tags === null
    ? []
    : textList(source.tags, "Tags", { min: 0, max: 20, itemMax: 40 });

  // The dashboard receives a short image URL, not the stored upload. Sending it back unchanged
  // means "keep the current image" rather than uploading that URL as new artwork.
  let imageInput = source.image ?? null;
  if (existing && typeof imageInput === "string" && imageInput.startsWith(`/api/parcel-services/${existing.id}/image`)) {
    imageInput = existing.image;
  }
  const imageCheck = validatePoster(imageInput);
  if (!imageCheck.ok) throw new ParcelError(imageCheck.error);

  const sameOnlyCoverage =
    originCoverage.length === 1 &&
    destinationCoverage.length === 1 &&
    originCoverage[0].toLowerCase() === destinationCoverage[0].toLowerCase();
  if (sameOnlyCoverage && !localDelivery) {
    throw new ParcelError("Enable local delivery to offer service between the same origin and destination.");
  }

  return {
    name,
    description,
    originCoverage,
    destinationCoverage,
    acceptedParcelCategories,
    prohibitedItemsPolicy,
    pricingModel,
    baseFee,
    perKgFee,
    perKmFee,
    pickupSurcharge,
    handlingFee,
    insuranceRatePercent: insuranceRate.toFixed(2),
    currency,
    minimumWeightKg: minWeight.toFixed(2),
    maximumWeightKg: maxWeight.toFixed(2),
    expectedDeliveryMinDays: minDays,
    expectedDeliveryMaxDays: maxDays,
    operatingDays,
    branches,
    contactName,
    contactPhone,
    cancellationPolicy,
    failedDeliveryPolicy,
    refundPolicy,
    maxLengthCm,
    maxWidthCm,
    maxHeightCm,
    declaredValueLimit,
    pickupEnabled,
    localDelivery,
    dailyCapacity,
    image: imageCheck.value,
    tags,
  };
}

/** Lists the material fields that differ between the saved service and the validated update. */
export function materialParcelServiceChanges(existing: ParcelService, next: NormalizedParcelService): string[] {
  const current = existingServiceInput(existing);
  const changes: string[] = [];
  for (const field of MATERIAL_FIELDS) {
    if (JSON.stringify(current[field] ?? null) !== JSON.stringify((next as unknown as Record<string, unknown>)[field] ?? null)) {
      changes.push(field);
    }
  }
  return changes;
}

/* ── Readiness / publish helpers ── */

export interface ParcelServiceReadiness {
  kybVerified: boolean;
  businessActive: boolean;
  merchantReady: boolean;
  merchantStatus: string;
  canPublish: boolean;
  publishingFee: number;
  issues: string[];
}

export async function parcelServiceReadiness(profile: {
  id: number;
  isVerified: boolean;
  accountStatus: string;
}): Promise<ParcelServiceReadiness> {
  const merchant = await merchantSettingsView(profile.id);
  const merchantReady = Boolean(merchant.ownAccountReady && merchant.verifiedAt);
  const kybVerified = Boolean(profile.isVerified);
  const businessActive = profile.accountStatus === "active";
  const issues: string[] = [];
  if (!kybVerified) issues.push("Business KYB verification is not complete.");
  if (!businessActive) issues.push("This business account is not active.");
  if (!merchantReady) {
    issues.push("Connect and verify your PayChangu merchant account in Payment settings first. Customers will pay shipment fees into that account.");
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

export function parcelServiceInputChangedFields(patch: unknown): string[] {
  if (!isRecord(patch)) return [];
  return Object.keys(patch).filter((key) => key !== "republish");
}

export function parcelServiceCanEdit(status: ParcelServiceStatus): boolean {
  return status !== "archived";
}

/* ── Serializers ── */

export function parcelServiceImageUrl(id: number, image: string | null, version?: Date | string | null) {
  if (!image) return null;
  if (!image.startsWith("data:image/")) return image;
  const v = version ? new Date(version).getTime() : 0;
  return `/api/parcel-services/${id}/image?v=${v}`;
}

export function toParcelServiceView(row: ParcelService, extra?: Record<string, unknown>) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    name: row.name,
    description: row.description,
    originCoverage: row.originCoverage ?? [],
    destinationCoverage: row.destinationCoverage ?? [],
    acceptedParcelCategories: row.acceptedParcelCategories ?? [],
    prohibitedItemsPolicy: row.prohibitedItemsPolicy,
    pricingModel: row.pricingModel,
    baseFee: row.baseFee,
    perKgFee: row.perKgFee,
    perKmFee: row.perKmFee,
    pickupSurcharge: row.pickupSurcharge,
    handlingFee: row.handlingFee,
    insuranceRatePercent: Number(row.insuranceRatePercent),
    currency: row.currency,
    minimumWeightKg: Number(row.minimumWeightKg),
    maximumWeightKg: Number(row.maximumWeightKg),
    expectedDeliveryMinDays: row.expectedDeliveryMinDays,
    expectedDeliveryMaxDays: row.expectedDeliveryMaxDays,
    operatingDays: row.operatingDays ?? [],
    branches: row.branches ?? [],
    contactName: row.contactName,
    contactPhone: row.contactPhone,
    cancellationPolicy: row.cancellationPolicy,
    failedDeliveryPolicy: row.failedDeliveryPolicy,
    refundPolicy: row.refundPolicy,
    maxLengthCm: row.maxLengthCm,
    maxWidthCm: row.maxWidthCm,
    maxHeightCm: row.maxHeightCm,
    declaredValueLimit: row.declaredValueLimit,
    pickupEnabled: row.pickupEnabled,
    localDelivery: row.localDelivery,
    dailyCapacity: row.dailyCapacity,
    image: parcelServiceImageUrl(row.id, row.image ?? null, row.updatedAt),
    tags: row.tags ?? [],
    status: row.status,
    publishingPaymentId: row.publishingPaymentId ?? null,
    publishedAt: row.publishedAt ?? null,
    pausedAt: row.pausedAt ?? null,
    archivedAt: row.archivedAt ?? null,
    rejectedReason: row.rejectedReason ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(extra ?? {}),
  };
}

export function toPublicParcelServiceView(row: ParcelService) {
  const safe: Record<string, unknown> = { ...toParcelServiceView(row) };
  for (const key of [
    "publishingPaymentId",
    "businessProfileId",
    "archivedAt",
    "rejectedReason",
    "pausedAt",
    "createdAt",
    "updatedAt",
  ]) {
    delete safe[key];
  }
  return safe;
}

export function toParcelView(row: Parcel, extra?: Record<string, unknown>) {
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    serviceId: row.serviceId ?? null,
    reference: row.reference,
    senderName: row.senderName,
    senderPhone: row.senderPhone ?? null,
    senderEmail: row.senderEmail ?? null,
    recipientName: row.recipientName,
    recipientPhone: row.recipientPhone ?? null,
    recipientEmail: row.recipientEmail ?? null,
    origin: row.origin,
    destination: row.destination,
    pickupAddress: row.pickupAddress ?? null,
    deliveryAddress: row.deliveryAddress ?? null,
    category: row.category ?? null,
    itemDescription: row.itemDescription ?? null,
    declaredValue: row.declaredValue,
    pricingBreakdown: row.pricingBreakdown ?? null,
    pickupType: row.pickupType,
    pickupDate: row.pickupDate ?? null,
    pickupWindow: row.pickupWindow ?? null,
    deliveryInstructions: row.deliveryInstructions ?? null,
    weightKg: row.weightKg,
    courierId: row.courierId ?? null,
    status: row.status,
    nextStatuses: PARCEL_STATUS_FLOW[row.status] ?? [],
    amount: row.amount,
    currency: row.currency,
    paymentId: row.paymentId ?? null,
    paymentStatus: row.paymentStatus,
    commissionRate: row.commissionRate ? Number(row.commissionRate) : null,
    commissionAmount: row.commissionAmount,
    deliveryAttempts: row.deliveryAttempts,
    proofOfDelivery: row.proofOfDelivery ?? null,
    deliveredAt: row.deliveredAt ?? null,
    cancelledAt: row.cancelledAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(extra ?? {}),
  };
}

/* ── Pricing and shipment preparation ── */

export type QuoteInput = {
  weightKg: number;
  distanceKm?: number | null;
  pickupType?: "drop_off" | "pickup";
  addHandling?: boolean;
  insured?: boolean;
  declaredValue?: number;
};

export function parcelCoverageMatches(coverage: string[], place: string): boolean {
  const p = place.trim().toLowerCase();
  return coverage.some((raw) => {
    const c = raw.trim().toLowerCase();
    return c === "*" || c === "nationwide" || c === "all" || c === p || p.includes(c);
  });
}

/** Server-side quote. The client never sends or chooses the price. */
export function quoteParcelService(service: ParcelService, input: QuoteInput): ParcelPricingBreakdown {
  const weight = numberValue(input.weightKg, "Weight", { min: 0.01, max: 100_000 });
  const minWeight = Number(service.minimumWeightKg);
  const maxWeight = Number(service.maximumWeightKg);
  if (weight < minWeight || weight > maxWeight) {
    throw new ParcelError(`Weight must be between ${minWeight} kg and ${maxWeight} kg for this service.`);
  }
  const pickupType = input.pickupType === "pickup" ? "pickup" : "drop_off";
  if (pickupType === "pickup" && !service.pickupEnabled) {
    throw new ParcelError("This service does not offer collection from the sender's address.");
  }
  const declaredValue = integer(input.declaredValue ?? 0, "Declared value", {
    min: 0,
    max: service.declaredValueLimit ?? 1_000_000_000,
  });
  if (service.declaredValueLimit !== null && declaredValue > service.declaredValueLimit) {
    throw new ParcelError(`Declared value cannot be more than MWK ${service.declaredValueLimit.toLocaleString("en-US")}.`);
  }

  const base = service.baseFee;
  let weightCharge = 0;
  let distanceCharge = 0;
  let distanceKm: number | undefined;

  if (service.pricingModel === "base_per_kg") {
    weightCharge = Math.round(weight * service.perKgFee);
  } else if (service.pricingModel === "distance") {
    distanceKm = numberValue(input.distanceKm, "Distance", { min: 0.1, max: 5000 });
    distanceCharge = Math.round(distanceKm * service.perKmFee);
  }

  const pickupCharge = pickupType === "pickup" ? service.pickupSurcharge : 0;
  const handlingCharge = input.addHandling ? service.handlingFee : 0;
  const insuranceRate = Number(service.insuranceRatePercent);
  const insured = Boolean(input.insured);
  if (insured && insuranceRate <= 0) throw new ParcelError("This service does not offer shipment insurance.");
  if (insured && declaredValue <= 0) throw new ParcelError("Enter the declared value to add insurance.");
  const insuranceCharge = insured ? Math.round((declaredValue * insuranceRate) / 100) : 0;

  const total = base + weightCharge + distanceCharge + pickupCharge + handlingCharge + insuranceCharge;
  if (!Number.isInteger(total) || total <= 0) throw new ParcelError("This shipment has no payable amount.");

  return {
    base,
    weight: weightCharge,
    distance: distanceCharge,
    pickup: pickupCharge,
    handling: handlingCharge,
    insurance: insuranceCharge,
    total,
    currency: service.currency,
    billableWeightKg: Number(weight.toFixed(2)),
    ...(distanceKm !== undefined ? { distanceKm } : {}),
  };
}

export type NormalizedParcelShipment = {
  senderName: string;
  senderPhone: string;
  senderEmail: string | null;
  recipientName: string;
  recipientPhone: string;
  recipientEmail: string | null;
  origin: string;
  destination: string;
  pickupAddress: string | null;
  deliveryAddress: string;
  category: string;
  itemDescription: string | null;
  declaredValue: number;
  pickupType: "drop_off" | "pickup";
  pickupDate: string | null;
  pickupWindow: string | null;
  deliveryInstructions: string | null;
  weightKg: number;
  distanceKm: number | null;
  addHandling: boolean;
  insured: boolean;
};

export type ParcelShipmentIntent = {
  kind: "parcel-shipment";
  serviceId: number;
  businessProfileId: number;
  serviceName: string;
  shipment: NormalizedParcelShipment;
  quote: ParcelPricingBreakdown;
};

function phone(value: unknown, label: string, required = true): string {
  const raw = optionalText(value, label, 50);
  if (!raw) {
    if (required) throw new ParcelError(`${label} is required.`);
    return "";
  }
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) throw new ParcelError(`${label} must be a valid phone number.`);
  return raw;
}

function email(value: unknown, label: string): string | null {
  const raw = optionalText(value, label, 255);
  if (!raw) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) throw new ParcelError(`${label} must be a valid email address.`);
  return raw.toLowerCase();
}

/**
 * Validates a shipment request against a published courier service and returns
 * both the normalized shipment and the server-calculated quote.
 */
export function prepareParcelShipment(
  service: ParcelService,
  raw: unknown,
): { shipment: NormalizedParcelShipment; quote: ParcelPricingBreakdown } {
  if (!isRecord(raw)) throw new ParcelError("Send the shipment details as JSON.");

  const senderName = requiredText(raw.senderName, "Sender name", 255, 2);
  const senderPhone = phone(raw.senderPhone, "Sender phone", true);
  const senderEmail = email(raw.senderEmail, "Sender email");
  const recipientName = requiredText(raw.recipientName, "Recipient name", 255, 2);
  const recipientPhone = phone(raw.recipientPhone, "Recipient phone", true);
  const recipientEmail = email(raw.recipientEmail, "Recipient email");
  const origin = requiredText(raw.origin, "Origin", 255, 2);
  const destination = requiredText(raw.destination, "Destination", 255, 2);

  if (!parcelCoverageMatches(service.originCoverage ?? [], origin)) {
    throw new ParcelError(`This service does not cover pick-up from ${origin}.`);
  }
  if (!parcelCoverageMatches(service.destinationCoverage ?? [], destination)) {
    throw new ParcelError(`This service does not deliver to ${destination}.`);
  }
  if (origin.toLowerCase() === destination.toLowerCase() && !service.localDelivery) {
    throw new ParcelError("Origin and destination are the same. Choose a different destination or use a local-delivery service.");
  }

  const pickupType = raw.pickupType === "pickup" || raw.pickup === true ? "pickup" : "drop_off";
  if (pickupType === "pickup" && !service.pickupEnabled) {
    throw new ParcelError("This service does not offer collection from the sender's address.");
  }
  const pickupAddress = optionalText(raw.pickupAddress, "Pick-up address", 500);
  if (pickupType === "pickup" && !pickupAddress) throw new ParcelError("Pick-up address is required for door collection.");
  const deliveryAddress = requiredText(raw.deliveryAddress, "Delivery address", 500, 4);

  const category = String(raw.category ?? "").trim();
  if (!category) throw new ParcelError("Choose the parcel category.");
  if (!(service.acceptedParcelCategories ?? []).includes(category)) {
    throw new ParcelError("This service does not accept that parcel category.");
  }
  if (!PARCEL_CATEGORIES.includes(category as (typeof PARCEL_CATEGORIES)[number])) {
    throw new ParcelError("Unsupported parcel category.");
  }

  const itemDescription = optionalText(raw.itemDescription, "Item description", 1000);
  const deliveryInstructions = optionalText(raw.deliveryInstructions, "Delivery instructions", 1000);
  const pickupWindow = optionalText(raw.pickupWindow, "Pick-up window", 100);

  let pickupDate: string | null = null;
  if (raw.pickupDate !== undefined && raw.pickupDate !== null && raw.pickupDate !== "") {
    const date = new Date(String(raw.pickupDate));
    if (Number.isNaN(date.getTime())) throw new ParcelError("Pick-up date is not valid.");
    if (date.getTime() < Date.now() - 60 * 60_000) throw new ParcelError("Pick-up date cannot be in the past.");
    const day = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][date.getDay()];
    if (!(service.operatingDays ?? []).includes(day)) {
      throw new ParcelError("The service does not operate on the selected pick-up day.");
    }
    pickupDate = date.toISOString();
  }

  const weightKg = numberValue(raw.weightKg, "Weight", { min: 0.01, max: 100_000 });
  const declaredValue = integer(raw.declaredValue ?? 0, "Declared value", { min: 0, max: 1_000_000_000 });
  const distanceKm =
    raw.distanceKm === undefined || raw.distanceKm === null || raw.distanceKm === ""
      ? null
      : numberValue(raw.distanceKm, "Distance", { min: 0.1, max: 5000 });
  const addHandling = bool(raw.addHandling ?? raw.handling, false);
  const insured = bool(raw.insured, false);

  const quote = quoteParcelService(service, {
    weightKg,
    distanceKm,
    pickupType,
    addHandling,
    insured,
    declaredValue,
  });

  return {
    shipment: {
      senderName,
      senderPhone,
      senderEmail,
      recipientName,
      recipientPhone,
      recipientEmail,
      origin,
      destination,
      pickupAddress,
      deliveryAddress,
      category,
      itemDescription,
      declaredValue,
      pickupType,
      pickupDate,
      pickupWindow,
      deliveryInstructions,
      weightKg,
      distanceKm,
      addHandling,
      insured,
    },
    quote,
  };
}

/** True while the service has capacity for one more shipment today. */
export async function parcelServiceHasCapacity(service: ParcelService, tx?: Pick<typeof db, "select">): Promise<boolean> {
  if (service.dailyCapacity === null) return true;
  const client = tx ?? db;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const [row] = await client
    .select({ count: sql<number>`count(*)::int` })
    .from(parcels)
    .where(
      and(
        eq(parcels.serviceId, service.id),
        gte(parcels.createdAt, start),
        ne(parcels.status, "cancelled"),
      ),
    );
  return (row?.count ?? 0) < service.dailyCapacity;
}

export function parcelReference() {
  return `LMT-PCL-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

export function parcelCommissionFor(profileCommissionRate: string | number | null | undefined, amount: number) {
  const rate = profileCommissionRate !== null && profileCommissionRate !== undefined
    ? Number(profileCommissionRate)
    : platformParcelCommissionPercent();
  const safeRate = Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : platformParcelCommissionPercent();
  return { rate: safeRate, amount: Math.min(amount, Math.round((amount * safeRate) / 100)) };
}

export function parcelBookingStatus(status: ParcelShipmentStatus): "delivered" | "cancelled" | "in-transit" | "upcoming" {
  if (status === "delivered") return "delivered";
  if (status === "cancelled") return "cancelled";
  if (["picked-up", "in-transit", "at-branch", "out-for-delivery", "delivery-failed", "failed", "returned"].includes(status)) {
    return "in-transit";
  }
  return "upcoming";
}

/** Keeps the customer's general bookings list in step with the parcel timeline. */
export async function syncParcelBooking(
  tx: Pick<typeof db, "update">,
  parcel: Pick<Parcel, "reference" | "status" | "deliveredAt" | "cancelledAt">,
) {
  await tx
    .update(bookings)
    .set({
      status: parcelBookingStatus(parcel.status),
      scheduledFor: parcel.deliveredAt ?? parcel.cancelledAt ?? new Date(),
      updatedAt: new Date(),
    })
    .where(eq(bookings.reference, `PARCEL-${parcel.reference}`));
}

export type ParcelFulfilment =
  | { parcel: Parcel; created: boolean; problem?: undefined }
  | { parcel?: undefined; created: false; problem: "not-ready" | "unavailable" | "capacity" | "price-mismatch" };

/**
 * Turns a SUCCEEDED parcel-shipment payment into exactly one registered shipment.
 * Idempotent: payments are locked, and parcels.payment_id is unique. Safe to call
 * from the webhook, the status poll, and a retry.
 */
export async function fulfilParcelShipment(paymentId: number): Promise<ParcelFulfilment> {
  let problem: ParcelFulfilment["problem"];
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`);
    const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
    if (!payment || payment.status !== "succeeded") return null;

    const meta = (payment.metadata ?? {}) as Record<string, unknown>;
    const rawIntent = meta.intent as Partial<ParcelShipmentIntent> | undefined;
    if (!rawIntent || rawIntent.kind !== "parcel-shipment") return null;
    if (!Number.isInteger(rawIntent.serviceId) || !Number.isInteger(rawIntent.businessProfileId)) return null;
    if (!rawIntent.quote || !rawIntent.shipment || typeof rawIntent.quote.total !== "number") return null;
    const intent = rawIntent as ParcelShipmentIntent;

    const [existing] = await tx.select().from(parcels).where(eq(parcels.paymentId, payment.id)).limit(1);
    if (existing) return { parcel: existing, created: false };

    if (payment.businessProfileId !== intent.businessProfileId || meta.collection !== "business") {
      problem = "unavailable";
      return null;
    }
    if (Math.round(payment.amount) !== intent.quote.total || payment.currency.toUpperCase() !== intent.quote.currency) {
      problem = "price-mismatch";
      return null;
    }

    const [service] = await tx.select().from(parcelServices).where(eq(parcelServices.id, intent.serviceId)).limit(1);
    if (!service || service.businessProfileId !== intent.businessProfileId || !["published", "paused"].includes(service.status)) {
      problem = "unavailable";
      await tx
        .insert(reconciliationFlags)
        .values({
          gatewayRef: payment.reference,
          amount: payment.amount,
          currency: payment.currency,
          issue: `Paid for parcel service #${intent.serviceId} but the service is no longer available. Refund required.`,
          status: "needs-review",
        })
        .onConflictDoNothing();
      return null;
    }

    if (!(await parcelServiceHasCapacity(service, tx))) {
      problem = "capacity";
      await tx
        .insert(reconciliationFlags)
        .values({
          gatewayRef: payment.reference,
          amount: payment.amount,
          currency: payment.currency,
          issue: `Paid for parcel service #${service.id} but today's capacity is full. Refund or book on the next available day.`,
          status: "needs-review",
        })
        .onConflictDoNothing();
      return null;
    }

    const s = intent.shipment;
    const reference = parcelReference();
    const [profile] = await tx
      .select({ commissionRate: businessProfiles.commissionRate })
      .from(businessProfiles)
      .where(eq(businessProfiles.id, payment.businessProfileId))
      .limit(1);
    const commission = parcelCommissionFor(profile?.commissionRate, payment.amount);

    const [created] = await tx
      .insert(parcels)
      .values({
        businessProfileId: payment.businessProfileId,
        serviceId: service.id,
        reference,
        senderName: s.senderName,
        senderPhone: s.senderPhone,
        senderEmail: s.senderEmail,
        recipientName: s.recipientName,
        recipientPhone: s.recipientPhone,
        recipientEmail: s.recipientEmail,
        origin: s.origin,
        destination: s.destination,
        pickupAddress: s.pickupAddress,
        deliveryAddress: s.deliveryAddress,
        category: s.category,
        itemDescription: s.itemDescription,
        declaredValue: s.declaredValue,
        pricingBreakdown: intent.quote,
        pickupType: s.pickupType,
        pickupDate: s.pickupDate ? new Date(s.pickupDate) : null,
        pickupWindow: s.pickupWindow,
        deliveryInstructions: s.deliveryInstructions,
        weightKg: s.weightKg.toFixed(2),
        status: "registered",
        amount: payment.amount,
        currency: payment.currency,
        paymentId: payment.id,
        paymentStatus: "paid",
        commissionRate: commission.rate.toFixed(2),
        commissionAmount: commission.amount,
        createdByUserId: payment.userId,
      })
      .returning();

    await tx.insert(parcelEvents).values({
      parcelId: created.id,
      location: s.origin,
      status: "registered",
      note: "Payment confirmed. Shipment registered and tracking number issued.",
      scannedBy: typeof meta.buyerEmail === "string" ? meta.buyerEmail : "Online booking",
      createdByUserId: payment.userId,
    });

    await tx.insert(bookings).values({
      userId: payment.userId,
      kind: "parcel",
      reference: `PARCEL-${reference}`,
      title: `Parcel ${s.origin} to ${s.destination}`,
      detail: `${intent.serviceName} · ${s.category.replace(/_/g, " ")} · ${s.weightKg} kg`,
      scheduledFor: created.pickupDate ?? created.createdAt,
      amount: payment.amount,
      currency: payment.currency,
      status: "upcoming",
    });

    return { parcel: created, created: true };
  });

  if (result) return result;
  return { created: false, problem: problem ?? "not-ready" };
}

export function isParcelShipmentPayment(metadata: unknown): boolean {
  const meta = (metadata ?? {}) as Record<string, unknown>;
  const intent = meta.intent as Record<string, unknown> | undefined;
  return meta.paymentType === "parcel-shipment" || intent?.kind === "parcel-shipment";
}

export { moneyLabel };
