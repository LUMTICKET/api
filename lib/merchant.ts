// Business merchant accounts.
//
// A business owner connects their OWN PayChangu merchant account in Settings. Ticket buyers then pay
// with a push payment (TNM Mpamba / Airtel Money PIN prompt, or card) that goes straight into that
// account. The platform's own merchant account stays in .env and is used for:
//   - the publishing fee a business pays to list a ticket (PLATFORM merchant account)
//   - commission invoices a business pays us after collecting sales in its own account
//
// PayChangu keys are secrets. They are encrypted with AES-256-GCM before they are stored, are never
// returned to any client (only a short hint), and are only decrypted on the server when a payment
// must be started or checked with that business's account.
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessPaymentSettings } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { cleanPaychanguKey } from "@/lib/paychangu";

const ALGORITHM = "aes-256-gcm";

function encryptionKey(): Buffer {
  const raw = process.env.PAYMENT_SETTINGS_ENC_KEY?.trim() || process.env.JWT_SECRET?.trim();
  if (!raw) throw new Error("Missing env var: PAYMENT_SETTINGS_ENC_KEY (or JWT_SECRET)");
  return crypto.createHash("sha256").update(raw).digest();
}

/** "v1.<iv>.<tag>.<ciphertext>" in base64. AES-256-GCM, so a changed value fails to decrypt. */
export function encryptSecret(value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}

export function decryptSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, encryptionKey(), Buffer.from(parts[1], "base64"));
    decipher.setAuthTag(Buffer.from(parts[2], "base64"));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], "base64")), decipher.final()]).toString("utf8");
  } catch (err) {
    console.error("Could not decrypt a payment setting (wrong PAYMENT_SETTINGS_ENC_KEY?):", err);
    return null;
  }
}

/** The platform's own merchant account. It stays in .env; business owners never see it. */
export function platformMerchantKey(): string | null {
  return cleanPaychanguKey(process.env.PAYCHANGU_SECRET_KEY);
}

/** Short, safe hint for the UI, e.g. "sec-live-…8F2A". Never the whole key. */
export function keyHint(value: string | null): string | null {
  if (!value) return null;
  return `${value.slice(0, 8)}…${value.slice(-4)}`;
}

export function keyMode(value: string | null): "test" | "live" | null {
  if (!value) return null;
  return /^sec-test/i.test(value) ? "test" : "live";
}

export async function getMerchantSettings(businessProfileId: number) {
  await ensureOperationalSchema();
  const [row] = await db
    .select()
    .from(businessPaymentSettings)
    .where(eq(businessPaymentSettings.businessProfileId, businessProfileId))
    .limit(1);
  return row ?? null;
}

/** Everything the Settings screen may see. Secrets are replaced by a hint and a boolean. */
export async function merchantSettingsView(businessProfileId: number) {
  const row = await getMerchantSettings(businessProfileId);
  const ownKey = decryptSecret(row?.secretKeyEnc);
  const webhookSecret = decryptSecret(row?.webhookSecretEnc);
  const ownAccountReady = Boolean(cleanPaychanguKey(ownKey)) && row?.status === "active";  return {
    mode: ownAccountReady ? ("business" as const) : ("platform" as const),
    configured: Boolean(row),
    ownAccountReady,
    status: row?.status ?? "not-set",
    lastError: row?.lastError ?? null,
    keySet: Boolean(ownKey),
    keyHint: keyHint(ownKey),
    keyMode: keyMode(ownKey),
    webhookSecretSet: Boolean(webhookSecret),
    accountName: row?.accountName ?? null,
    mobileMoneyNumber: row?.mobileMoneyNumber ?? null,
    mobileMoneyOperator: row?.mobileMoneyOperator ?? null,
    verifiedAt: row?.verifiedAt ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

/**
 * Where money for a new sale must go.
 *  business: the business's own account is connected and verified. We charge with its key, so the
 *            money lands in its merchant account and we invoice commission separately.
 *  platform: no usable business account. We charge with the platform key and pay the business out
 *            (the existing payouts flow) minus commission.
 */
export async function resolveMerchantAccount(businessProfileId: number): Promise<{
  mode: "business" | "platform";
  secretKey: string | null;
}> {
  const settings = await getMerchantSettings(businessProfileId);
  const ownKey = decryptSecret(settings?.secretKeyEnc);
  if (ownKey && settings?.status === "active") return { mode: "business", secretKey: ownKey };
  return { mode: "platform", secretKey: platformMerchantKey() };
}

/**
 * Shown to a ticket buyer when the seller has not connected their PayChangu account.
 * Ticket money must go straight into the seller's own account, so there is no other way to pay.
 */
export const SELLER_PAYMENT_NOT_SET =
  "Unable to make payment to ticket buyers. This seller cannot accept payments right now. Please try again later.";

/** True only when the seller's own PayChangu account is connected and usable for ticket sales. */
export async function sellerCanCollectPayment(businessProfileId: number): Promise<boolean> {
  const account = await resolveMerchantAccount(businessProfileId);
  return account.mode === "business" && Boolean(account.secretKey);
}

/** The key a payment must be checked with, based on how it was collected. */
export async function secretKeyForPayment(businessProfileId: number, collection: unknown): Promise<string | null> {
  if (collection === "business") {
    const settings = await getMerchantSettings(businessProfileId);
    const ownKey = decryptSecret(settings?.secretKeyEnc);
    if (ownKey) return ownKey;
  }
  return platformMerchantKey();
}

/** Saves the business's own merchant account. The key is checked before it is kept. */
export async function saveMerchantSettings(
  businessProfileId: number,
  patch: {
    secretKey?: string | null;
    webhookSecret?: string | null;
    accountName?: string | null;
    mobileMoneyNumber?: string | null;
    mobileMoneyOperator?: "tnm" | "airtel" | null;
    status?: "pending" | "active" | "invalid";
    lastError?: string | null;
    verifiedAt?: Date | null;
  },
) {
  await ensureOperationalSchema();
  const existing = await getMerchantSettings(businessProfileId);
  const values: Record<string, unknown> = {
    secretKeyEnc: patch.secretKey === undefined ? existing?.secretKeyEnc ?? null : patch.secretKey ? encryptSecret(patch.secretKey) : null,
    webhookSecretEnc:
      patch.webhookSecret === undefined
        ? existing?.webhookSecretEnc ?? null
        : patch.webhookSecret
          ? encryptSecret(patch.webhookSecret)
          : null,
    accountName: patch.accountName === undefined ? existing?.accountName ?? null : patch.accountName,
    mobileMoneyNumber: patch.mobileMoneyNumber === undefined ? existing?.mobileMoneyNumber ?? null : patch.mobileMoneyNumber,
    mobileMoneyOperator:
      patch.mobileMoneyOperator === undefined ? existing?.mobileMoneyOperator ?? null : patch.mobileMoneyOperator,
    status: patch.status ?? existing?.status ?? "pending",
    lastError: patch.lastError === undefined ? existing?.lastError ?? null : patch.lastError,
    verifiedAt: patch.verifiedAt === undefined ? existing?.verifiedAt ?? null : patch.verifiedAt,
    updatedAt: new Date(),
  };
  if (existing) {
    const [updated] = await db
      .update(businessPaymentSettings)
      .set(values)
      .where(eq(businessPaymentSettings.id, existing.id))
      .returning();
    return updated;
  }
  const [created] = await db
    .insert(businessPaymentSettings)
    .values({ businessProfileId, ...values } as typeof businessPaymentSettings.$inferInsert)
    .returning();
  return created;
}

export async function clearMerchantSecretKey(businessProfileId: number) {
  await ensureOperationalSchema();
  const existing = await getMerchantSettings(businessProfileId);
  if (!existing) return null;
  const [updated] = await db
    .update(businessPaymentSettings)
    .set({ secretKeyEnc: null, webhookSecretEnc: null, status: "pending", lastError: null, verifiedAt: null, updatedAt: new Date() })
    .where(eq(businessPaymentSettings.id, existing.id))
    .returning();
  return updated;
}

/** Every webhook signing secret that may sign a PayChangu callback (platform + connected businesses). */
export async function webhookSecrets(): Promise<string[]> {
  await ensureOperationalSchema();
  const secrets = new Set<string>();
  const platformWebhook = cleanPaychanguKey(process.env.PAYCHANGU_WEBHOOK_SECRET);
  const platformKey = platformMerchantKey();
  if (platformWebhook) secrets.add(platformWebhook);
  if (platformKey) secrets.add(platformKey);
  const rows = await db.select().from(businessPaymentSettings).limit(500);
  for (const row of rows) {
    const secret = decryptSecret(row.webhookSecretEnc) ?? decryptSecret(row.secretKeyEnc);
    if (secret) secrets.add(secret);
  }
  return [...secrets];
}

/** The platform's merchant account display name, so a business knows who it is paying. */
export function platformAccountName(): string {
  return process.env.PLATFORM_ACCOUNT_NAME?.trim() || "Lumticket";
}
