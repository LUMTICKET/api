// PayChangu (https://developer.paychangu.com) - the ONLY payment provider for Lumticket.
// TNM Mpamba, Airtel Money and bank cards.
//
//   POST {base}/payment                                  -> { data: { checkout_url } }  hosted page (Bearer secret key)
//   GET  {base}/verify-payment/{tx_ref}                  -> { status, data: { status, amount, currency } }
//   GET  {base}/mobile-money                             -> operators (ids needed for a direct charge)
//   POST {base}/mobile-money/payments/initialize         -> PIN prompt on the payer's phone
//   GET  {base}/mobile-money/payments/{charge_id}/verify -> status of that direct charge
//   Webhook: header `Signature` = HMAC-SHA256(raw body, webhook secret), hex.
//
// A payment only becomes "succeeded" after the SERVER verifies it with PayChangu itself, so a
// spoofed webhook or a tampered redirect can never mark a payment as paid.
import crypto from "crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { payments } from "@/drizzle/schema";
import { createAuditLog } from "@/lib/audit";
import { fulfilTicketPurchase } from "@/lib/purchase";

export const PAYMENT_PROVIDER = "paychangu" as const;
export type PaymentProvider = typeof PAYMENT_PROVIDER;

export class PaychanguError extends Error {
  constructor(message: string, public status: number, public body: unknown) {
    super(message);
    this.name = "PaychanguError";
  }
}

/** A plain sentence for the common setup errors, so the apps never show a bare status code. */
export function paychanguSetupHint(status: number, detail: string | null): string {
  if (status === 401 || status === 403) {
    return "PayChangu did not accept the key. Copy the whole secret key from your PayChangu dashboard, paste it in Settings, save, then try again.";
  }
  if (status === 404) return detail ?? "PayChangu could not find this payment.";
  if (status === 429) return "PayChangu is busy. Wait a moment and try again.";
  if (status >= 500) return "PayChangu had a problem on its side. Try again in a moment.";
  return detail ?? "PayChangu could not start the payment.";
}

export function paychanguErrorDetail(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { message?: unknown; errors?: unknown };
  if (typeof b.message === "string" && b.message) return b.message;
  if (b.errors && typeof b.errors === "object") return JSON.stringify(b.errors);
  return null;
}

const baseUrl = () => (process.env.PAYCHANGU_BASE_URL || "https://api.paychangu.com").replace(/\/$/, "");

/**
 * Cleans a key as copy-pasted into a dashboard (Vercel, PayChangu, or the app's Settings).
 * Removes surrounding quotes, a stray "Bearer " prefix and line breaks, which all make
 * PayChangu answer 401 even though the key looks correct.
 */
export function cleanPaychanguKey(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  let key = raw.trim();
  key = key.replace(/^[\s"']+|[\s"']+$/g, "");
  key = key.replace(/^Bearer\s+/i, "").trim();
  key = key.replace(/\s+/g, "");
  return key || null;
}

/** True when the value has the shape PayChangu gives a SECRET key (any letter case). */
export function isSecretKeyShape(key: string | null): boolean {
  return Boolean(key && /^sec-(test|live)-/i.test(key));
}

/** Test vs live, from the key. PayChangu prints keys in capitals on its dashboard. */
export function keyModeOf(key: string | null): "test" | "live" | null {
  if (!key) return null;
  if (/^sec-test/i.test(key)) return "test";
  if (/^sec-live/i.test(key)) return "live";
  return "live";
}

/**
 * A short, safe sentence about the key the server loaded: its start and length only.
 * A key that ends too early (a partial copy) is the usual reason PayChangu says "unauthorized".
 */
export function loadedKeyDescription(): string {
  const key = cleanPaychanguKey(process.env.PAYCHANGU_SECRET_KEY);
  if (!key) return "Vercel loaded no key for PAYCHANGU_SECRET_KEY.";
  return `Vercel loaded a key that starts with "${key.slice(0, 8)}" and is ${key.length} characters long.`;
}

/** The platform key stays in .env; a business key is passed in for that business's own account. */
function secretKey(override?: string | null) {
  const key = cleanPaychanguKey(override) || cleanPaychanguKey(process.env.PAYCHANGU_SECRET_KEY);
  if (!key) throw new Error("Missing env var: PAYCHANGU_SECRET_KEY");
  return key;
}

async function call<T>(path: string, init: RequestInit = {}, keyOverride?: string | null): Promise<T> {
  const key = secretKey(keyOverride);
  const send = (bearer: string) =>
    fetch(`${baseUrl()}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${bearer}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
  let res = await send(key);
  // PayChangu's dashboard shows keys in capitals. If that copy is refused, try the lower case
  // form once, so a key copied in CAPS still works.
  if ((res.status === 401 || res.status === 403) && key !== key.toLowerCase()) {
    await res.body?.cancel().catch(() => undefined);
    res = await send(key.toLowerCase());
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new PaychanguError(`PayChangu ${path} failed`, res.status, body);
  return body as T;
}

// ---- Helpers ---------------------------------------------------------------------------------

/**
 * Malawian mobile money number in the local format PayChangu expects (0999123456 / 0888123456).
 * Accepts 0999123456, 999123456, 265999123456, +265 999 123 456, 00265999123456. Null if it can't be one.
 */
export function normalizeMsisdn(phone: unknown): string | null {
  const digits = String(phone ?? "").replace(/\D/g, "").replace(/^00/, "");
  if (/^2650?[89]\d{8}$/.test(digits)) return `0${digits.slice(-9)}`;
  if (/^0[89]\d{8}$/.test(digits)) return digits;
  if (/^[89]\d{8}$/.test(digits)) return `0${digits}`;
  return null;
}

/** PayChangu sends amounts as numbers or formatted strings ("10,000.00"). Null when unreadable. */
export function parseAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const n = Number(value.replace(/[^0-9.\-]/g, ""));
  return value.trim() && Number.isFinite(n) ? n : null;
}

/** PayChangu reports Malawi kwacha as "MWK" on hosted checkout and "MK" on direct charges. */
export function normalizeCurrency(value: unknown): string | null {
  const c = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!c) return null;
  return c === "MK" || c === "MWK" || c === "KWACHA" ? "MWK" : c;
}

/** Where a payer lands after the secure page: buyers -> the ticket site, business owners -> the business site. */
export type Audience = "buyer" | "business";
export function returnUrlFor(audience: Audience) {
  const clean = (v: string | undefined, fallback: string) => (v?.trim() || fallback).replace(/\/$/, "");
  const path = (v: string | undefined, fallback: string) => {
    const p = v === undefined ? fallback : v.trim();
    return p && !p.startsWith("/") ? `/${p}` : p;
  };
  if (audience === "buyer") {
    return `${clean(process.env.BUYER_SITE_URL, "https://lumticket.com")}${path(process.env.BUYER_RETURN_PATH, "/tickets")}`;
  }
  return `${clean(process.env.BUSINESS_SITE_URL, "https://business.lumticket.com")}${path(process.env.BUSINESS_RETURN_PATH, "")}`;
}

function splitName(name?: string | null) {
  const [first, ...rest] = (name ?? "").trim().split(/\s+/).filter(Boolean);
  return { first, last: rest.join(" ") };
}

// ---- Hosted checkout (cards, and mobile money on PayChangu's own page) -----------------------

/** Creates a hosted checkout session; send the customer to `checkoutUrl` to pay by mobile money or card. */
export async function initiateCheckout(input: {
  txRef: string; // unique per payment
  amount: number; // whole MWK
  title: string;
  description: string;
  email?: string | null;
  name?: string | null;
  audience?: Audience;
  secretKey?: string | null;
}): Promise<{ checkoutUrl: string }> {
  const { first, last } = splitName(input.name);
  const url = returnUrlFor(input.audience ?? "buyer");
  const body = {
    amount: input.amount,
    currency: "MWK",
    tx_ref: input.txRef,
    // The callback is PayChangu's IPN (webhook). Without an override it points at our own
    // webhook route, not the customer's return page, so a payment settles even if the payer
    // closes the browser.
    callback_url:
      process.env.PAYCHANGU_CALLBACK_URL?.trim() ||
      (process.env.PUBLIC_API_URL ? `${process.env.PUBLIC_API_URL.trim().replace(/\/$/, "")}/api/payments/paychangu/webhook` : url),
    return_url: url,
    ...(input.email ? { email: input.email } : {}),
    ...(first ? { first_name: first } : {}),
    ...(last ? { last_name: last } : {}),
    customization: { title: input.title.slice(0, 60), description: input.description.slice(0, 200) },
    meta: { source: "lumticket" },
  };
  const r = await call<{ data?: { checkout_url?: string } }>("/payment", { method: "POST", body: JSON.stringify(body) }, input.secretKey);
  const checkoutUrl = r?.data?.checkout_url;
  if (!checkoutUrl) throw new PaychanguError("PayChangu returned no checkout_url", 502, r);
  return { checkoutUrl };
}

export type Verification = { status: string; amount: number | null; currency: string | null };

type VerifyBody = {
  status?: string;
  data?: Record<string, unknown> & { transaction?: Record<string, unknown> };
};

/** Asks PayChangu directly. Returns null while the transaction is unknown (e.g. customer hasn't paid yet). */
export async function verifyPayment(txRef: string, options: { secretKey?: string | null } = {}): Promise<Verification | null> {
  try {
    const r = await call<VerifyBody>(`/verify-payment/${encodeURIComponent(txRef)}`, {}, options.secretKey);
    const d = r?.data;
    // Only the transaction's own status counts: the top-level `status` just says the lookup worked.
    if (!d || typeof d.status !== "string") return null;
    return { status: d.status, amount: parseAmount(d.amount), currency: normalizeCurrency(d.currency) };
  } catch (err) {
    if (err instanceof PaychanguError && err.status >= 400 && err.status < 500) return null;
    throw err;
  }
}

// ---- Direct mobile money (our own checkout UI: PIN prompt goes to the payer's phone) ---------

export type Operator = { name: string; refId: string };
let operatorCache: { at: number; ops: Operator[]; error?: unknown } | null = null;

/** Supported mobile money operators. Cached briefly; failures are cached for a minute (and rethrown) so a bad key isn't hammered. */
export async function listMobileMoneyOperators(secretKeyOverride?: string | null): Promise<Operator[]> {
  // A business key is used once to check it, so it is never cached.
  if (!secretKeyOverride && operatorCache && Date.now() - operatorCache.at < (operatorCache.ops.length ? 10 * 60_000 : 60_000)) {
    if (operatorCache.error) throw operatorCache.error;
    return operatorCache.ops;
  }
  try {
    const r = await call<unknown>("/mobile-money", {}, secretKeyOverride);
    const rows = Array.isArray(r) ? r : Array.isArray((r as { data?: unknown })?.data) ? (r as { data: unknown[] }).data : [];
    const ops = rows
      .map((o) => {
        const row = o as { name?: unknown; ref_id?: unknown; refId?: unknown };
        return { name: String(row.name ?? ""), refId: String(row.ref_id ?? row.refId ?? "") };
      })
      .filter((o) => o.name && o.refId);
    if (!secretKeyOverride) operatorCache = { at: Date.now(), ops };
    return ops;
  } catch (error) {
    if (!secretKeyOverride) operatorCache = { at: Date.now(), ops: [], error };
    throw error;
  }
}

/** Checks that a business's PayChangu secret key works, before we store it. Throws when it does not. */
export async function checkSecretKey(secretKey: string): Promise<{ operators: Operator[] }> {
  const operators = await listMobileMoneyOperators(secretKey);
  return { operators };
}

/** Operator id for tnm | airtel: env override first (PAYCHANGU_OPERATOR_TNM / _AIRTEL), else matched by name. */
export async function operatorRefFor(method: "tnm" | "airtel", secretKeyOverride?: string | null): Promise<string | null> {
  const configured = secretKeyOverride ? undefined : process.env[method === "tnm" ? "PAYCHANGU_OPERATOR_TNM" : "PAYCHANGU_OPERATOR_AIRTEL"]?.trim();
  if (configured) return configured;
  try {
    const ops = await listMobileMoneyOperators(secretKeyOverride);
    const match = ops.find((o) => (method === "airtel" ? /airtel/i : /tnm|mpamba/i).test(o.name));
    return match?.refId ?? null;
  } catch (err) {
    console.error("PayChangu operators lookup failed:", err);
    return null;
  }
}

/** True when both TNM and Airtel can be charged directly, i.e. the apps can use their own payment screen. */
export async function mobileMoneyAvailable(secretKeyOverride?: string | null): Promise<boolean> {
  if (!secretKeyOverride && !cleanPaychanguKey(process.env.PAYCHANGU_SECRET_KEY)) return false;
  const [tnm, airtel] = await Promise.all([operatorRefFor("tnm", secretKeyOverride), operatorRefFor("airtel", secretKeyOverride)]);
  return Boolean(tnm && airtel);
}

/** Sends the PIN prompt to `mobile`. The charge settles later; confirm with verifyMobileCharge. */
export async function chargeMobileMoney(input: {
  chargeId: string; // unique per payment
  mobile: string;
  operatorRefId: string;
  amount: number;
  email?: string | null;
  name?: string | null;
  secretKey?: string | null;
}) {
  const { first, last } = splitName(input.name);
  const r = await call<{ status?: string; message?: string; data?: Record<string, unknown> }>("/mobile-money/payments/initialize", {
    method: "POST",
    body: JSON.stringify({
      mobile: input.mobile,
      mobile_money_operator_ref_id: input.operatorRefId,
      amount: String(input.amount),
      charge_id: input.chargeId,
      ...(input.email ? { email: input.email } : {}),
      ...(first ? { first_name: first } : {}),
      ...(last ? { last_name: last } : {}),
    }),
  }, input.secretKey);
  // A 200 whose body says the charge could not be started must not leave the buyer waiting for a prompt.
  if (typeof r?.status === "string" && FAILURE.has(r.status.toLowerCase())) {
    throw new PaychanguError(r.message || "PayChangu could not send the payment prompt", 400, r);
  }
  return r;
}

/** GET /mobile-money/payments/{chargeId}/verify. Null while PayChangu doesn't know the charge yet. */
export async function verifyMobileCharge(chargeId: string, options: { secretKey?: string | null } = {}): Promise<Verification | null> {
  try {
    const r = await call<VerifyBody>(`/mobile-money/payments/${encodeURIComponent(chargeId)}/verify`, {}, options.secretKey);
    const d = r?.data?.transaction ?? r?.data;
    if (!d) return null;
    const topLevel = typeof r.status === "string" ? r.status : "";
    let status = typeof d.status === "string" ? d.status : topLevel;
    // Direct-charge verifies report the outcome in the top-level `status` and carry no data.status.
    // A bare "success" there only proves the lookup worked, so count it as paid only once the
    // charge shows a completion time.
    if (typeof d.status !== "string" && SUCCESS.has(status.toLowerCase()) && !d.completed_at) status = "pending";
    return { status: String(status), amount: parseAmount(d.amount), currency: normalizeCurrency(d.currency) ?? "MWK" };
  } catch (err) {
    if (err instanceof PaychanguError && err.status >= 400 && err.status < 500) return null;
    throw err;
  }
}

// ---- Payouts (money OUT of Lumticket's PayChangu account to an organiser) ----------------------
//   POST {base}/mobile-money/payouts/initialize        TNM / Airtel wallet
//   POST {base}/direct-charge/payouts/initialize       bank account
//   GET  {base}/mobile-money/payments/{charge_id}      status of a mobile money payout
//   GET  {base}/direct-charge/payouts/{charge_id}/details   status of a bank payout
// charge_id must be unique per payout: re-sending the same one cannot pay twice.

export async function sendMobileMoneyPayout(input: {
  chargeId: string;
  mobile: string;
  operatorRefId: string;
  amount: number;
  name?: string | null;
  email?: string | null;
}) {
  const { first, last } = splitName(input.name);
  const r = await call<{ status?: string; message?: string }>("/mobile-money/payouts/initialize", {
    method: "POST",
    body: JSON.stringify({
      mobile: input.mobile,
      mobile_money_operator_ref_id: input.operatorRefId,
      amount: String(input.amount),
      charge_id: input.chargeId,
      ...(input.email ? { email: input.email } : {}),
      ...(first ? { first_name: first } : {}),
      ...(last ? { last_name: last } : {}),
    }),
  });
  if (typeof r?.status === "string" && FAILURE.has(r.status.toLowerCase())) {
    throw new PaychanguError(r.message || "PayChangu rejected the payout", 400, r);
  }
  return r;
}

export async function sendBankPayout(input: {
  chargeId: string;
  bankUuid: string;
  accountName: string;
  accountNumber: string;
  amount: number;
  email?: string | null;
}) {
  const { first, last } = splitName(input.accountName);
  const r = await call<{ status?: string; message?: string }>("/direct-charge/payouts/initialize", {
    method: "POST",
    body: JSON.stringify({
      payout_method: "bank_transfer",
      bank_uuid: input.bankUuid,
      amount: String(input.amount),
      charge_id: input.chargeId,
      bank_account_name: input.accountName,
      bank_account_number: input.accountNumber,
      ...(input.email ? { email: input.email } : {}),
      ...(first ? { first_name: first } : {}),
      ...(last ? { last_name: last } : {}),
    }),
  });
  if (typeof r?.status === "string" && FAILURE.has(r.status.toLowerCase())) {
    throw new PaychanguError(r.message || "PayChangu rejected the payout", 400, r);
  }
  return r;
}

/** Final state of a payout as PayChangu reports it, or null while unknown. */
export async function getPayoutState(chargeId: string, kind: "mobile" | "bank"): Promise<"paid" | "failed" | "pending" | null> {
  const path = kind === "mobile" ? `/mobile-money/payments/${encodeURIComponent(chargeId)}` : `/direct-charge/payouts/${encodeURIComponent(chargeId)}/details`;
  try {
    const r = await call<VerifyBody>(path);
    const d = r?.data?.transaction ?? r?.data;
    const raw = (typeof d?.status === "string" ? d.status : typeof r?.status === "string" ? r.status : "").toLowerCase();
    if (SUCCESS.has(raw)) return "paid";
    if (FAILURE.has(raw)) return "failed";
    return raw ? "pending" : null;
  } catch (err) {
    if (err instanceof PaychanguError && err.status >= 400 && err.status < 500) return null;
    throw err;
  }
}

/** Banks PayChangu can pay out to (for bank payouts). Tolerates uuid/id and name/bank_name field names. */
export async function listSupportedBanks(): Promise<{ uuid: string; name: string }[]> {
  const r = await call<unknown>("/direct-charge/payouts/supported-banks?currency=MWK");
  const rows = Array.isArray(r) ? r : Array.isArray((r as { data?: unknown })?.data) ? (r as { data: unknown[] }).data : [];
  return rows
    .map((b) => {
      const row = b as Record<string, unknown>;
      return { uuid: String(row.uuid ?? row.id ?? ""), name: String(row.name ?? row.bank_name ?? "") };
    })
    .filter((b) => b.uuid && b.name);
}

export type StartedPayment = { flow?: "mobile-money" };

/**
 * Starts a PayChangu payment for an already-inserted `payments` row, shared by ticket purchases, the
 * business publishing fee and commission invoices.
 * DIRECT CHARGE ONLY: PayChangu sends a push payment (PIN prompt) to the payer's phone
 * (`POST /mobile-money/payments/initialize`). There is no hosted checkout page and no `checkoutUrl`.
 * A failure is thrown, with PayChangu's own message, so the app can show the real reason.
 */
export async function startPaychanguPayment(input: {
  paymentId: number;
  reference: string;
  method: "tnm" | "airtel" | "card";
  phone: string | null;
  amount: number;
  title: string;
  description: string;
  email?: string | null;
  name?: string | null;
  /** Kept in payments.metadata (e.g. the ticket purchase intent). */
  baseMetadata?: Record<string, unknown>;
  audience?: Audience;
  /** The business's own PayChangu secret key, or omitted to use the platform key from .env. */
  secretKey?: string | null;
}): Promise<StartedPayment> {
  const base = input.baseMetadata ?? {};
  const save = (extra: Record<string, unknown>) =>
    db.update(payments).set({ metadata: { ...base, ...extra }, updatedAt: new Date() }).where(eq(payments.id, input.paymentId));

  if (input.method === "card") {
    throw new PaychanguError("Choose TNM Mpamba or Airtel Money. Card payment is not enabled.", 400, {
      message: "Choose TNM Mpamba or Airtel Money. Card payment is not enabled.",
    });
  }
  if (!input.phone) {
    throw new PaychanguError("Enter the mobile money number that will pay.", 400, {
      message: "Enter the mobile money number that will pay.",
    });
  }
  // A public key is a common paste mistake and PayChangu always answers 401 for it. Say so directly.
  const keyInUse = cleanPaychanguKey(input.secretKey) || cleanPaychanguKey(process.env.PAYCHANGU_SECRET_KEY);
  if (/^pub-/i.test(keyInUse ?? "")) {
    throw new PaychanguError("PayChangu public key used instead of the secret key", 401, {
      message:
        "PAYCHANGU_SECRET_KEY holds a public key (pub-...). Use the secret key instead (sec-live-... or sec-test-...).",
    });
  }
  // Test keys only accept PayChangu's own test numbers. A real number is rejected, so say why.
  if (/^sec-test/i.test(keyInUse ?? "") && !TEST_NUMBERS.has(input.phone)) {
    throw new PaychanguError("Test mode needs a test mobile money number", 400, {
      message:
        "This is test mode, so use a PayChangu test number: 0899817565 (TNM) or 0990000000 (Airtel). No money moves and no PIN is needed.",
    });
  }

  const operatorRefId = await operatorRefFor(input.method, input.secretKey);
  if (!operatorRefId) {
    throw new PaychanguError("PayChangu returned no mobile money operator", 502, {
      message: "PayChangu did not return a TNM or Airtel operator. Check the PayChangu account, then try again.",
    });
  }

  try {
    // Safe request summary (no full number) so a rejected charge is easy to read in the API logs.
    console.info("PayChangu charge start:", {
      operatorRefId,
      amount: input.amount,
      phoneTail: input.phone.slice(-3),
      chargeIdLength: input.reference.length,
      mode: /^sec-test/i.test(keyInUse ?? "") ? "test" : "live",
    });
    await chargeMobileMoney({
      chargeId: input.reference,
      mobile: input.phone,
      operatorRefId,
      amount: input.amount,
      email: input.email,
      name: input.name,
      secretKey: input.secretKey,
    });
  } catch (err) {
    console.error("PayChangu direct charge failed:", err);
    await save({ directChargeError: err instanceof PaychanguError ? err.body : String(err) });
    if (err instanceof PaychanguError) throw err;
    throw new PaychanguError("Could not send the payment prompt", 502, {
      message: "Could not send the payment prompt to the phone. Try again.",
    });
  }

  await save({ flow: "mobile-money", operator: input.method });
  return { flow: "mobile-money" };
}

export function verifyWebhookSignature(rawBody: string, signature: string | null, secretOverride?: string | null): boolean {
  const secret =
    cleanPaychanguKey(secretOverride) ||
    cleanPaychanguKey(process.env.PAYCHANGU_WEBHOOK_SECRET) ||
    cleanPaychanguKey(process.env.PAYCHANGU_SECRET_KEY);
  if (!secret || !signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature.trim().toLowerCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Setup check: which settings are present (never their values). */
export function paychanguConfigStatus() {
  const rawKey = process.env.PAYCHANGU_SECRET_KEY ?? "";
  const key = cleanPaychanguKey(rawKey) ?? "";
  const missing = key ? [] : ["PAYCHANGU_SECRET_KEY"];
  return {
    provider: PAYMENT_PROVIDER,
    ready: Boolean(key),
    missing,
    mode: keyModeOf(key) ?? "unknown",
    // Safe hints for setup problems: a public key or a quoted value is rejected by PayChangu.
    keyPrefix: key.slice(0, 8),
    keyLength: key.length,
    keyIsSecret: isSecretKeyShape(key),
    keyWasCleaned: Boolean(rawKey) && rawKey !== key,
    keyEndsWithSpace: Boolean(rawKey) && rawKey !== rawKey.trim(),
    webhookSecretSet: Boolean(process.env.PAYCHANGU_WEBHOOK_SECRET),
    returnUrls: { buyer: returnUrlFor("buyer"), business: returnUrlFor("business") },
  };
}

/** Setup check that also asks PayChangu for its operators, so their ids can be copied if needed. */
export async function paychanguDiagnostics() {
  const base = paychanguConfigStatus();
  if (!base.ready) return { ...base, mobileMoneyDirect: false };
  try {
    const operators = await listMobileMoneyOperators();
    const [tnm, airtel] = await Promise.all([operatorRefFor("tnm"), operatorRefFor("airtel")]);
    return { ...base, operators, tnmOperatorFound: Boolean(tnm), airtelOperatorFound: Boolean(airtel), mobileMoneyDirect: Boolean(tnm && airtel) };
  } catch (err) {
    return { ...base, mobileMoneyDirect: false, operatorsError: err instanceof PaychanguError ? paychanguErrorDetail(err.body) ?? err.message : String(err) };
  }
}

/** PayChangu's test mobile money numbers (local format). Real numbers do not work in test mode. */
const TEST_NUMBERS = new Set(["0899817565", "0899817566", "0990000000", "0990000001"]);

const SUCCESS = new Set(["success", "successful", "succeeded", "paid", "completed"]);
const FAILURE = new Set(["failed", "failure", "cancelled", "canceled", "declined", "expired", "refunded", "reversed", "rejected"]);

/**
 * Brings one pending PayChangu payment up to date by verifying it with PayChangu, then issues the
 * ticket if it is a ticket purchase. Safe to call repeatedly (status poll, webhook, or both).
 */
export async function settlePaychanguPayment(paymentId: number): Promise<void> {
  const [payment] = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  if (!payment || payment.provider !== PAYMENT_PROVIDER) return;

  const paymentMeta = (payment.metadata as Record<string, unknown> | null) ?? {};
  // A ticket sale collected into the business's own merchant account must be checked with that
  // business's key. Fees and platform-collected sales are checked with the platform key in .env.
  let collectionKey: string | null = null;
  try {
    const { secretKeyForPayment } = await import("@/lib/merchant");
    collectionKey = await secretKeyForPayment(payment.businessProfileId, paymentMeta.collection);
  } catch (err) {
    console.error("Could not resolve the merchant key for a payment:", err);
  }

  if (payment.status === "pending") {
    const flow = paymentMeta.flow;
    let v: Verification | null;
    try {
      v = flow === "mobile-money"
        ? await verifyMobileCharge(payment.reference, { secretKey: collectionKey })
        : await verifyPayment(payment.reference, { secretKey: collectionKey });
    } catch (err) {
      console.error("PayChangu verify error:", err);
      return;
    }
    if (!v) return;
    const state = v.status.toLowerCase();
    const meta = { ...((payment.metadata as Record<string, unknown>) ?? {}), verification: v };

    if (SUCCESS.has(state)) {
      // Never accept less than the price, or another currency. (An amount PayChangu doesn't report
      // can't be compared; the charge was created for exactly our price, so that case is let through.)
      const wrongCurrency = v.currency !== null && v.currency !== payment.currency.toUpperCase();
      const underpaid = v.amount !== null && v.amount < payment.amount;
      if (wrongCurrency || underpaid) {
        console.error("PayChangu amount/currency mismatch:", { expected: payment.amount, got: v });
        await db.update(payments).set({ metadata: { ...meta, mismatch: true }, updatedAt: new Date() }).where(eq(payments.id, payment.id));
        return;
      }
      const updated = await db
        .update(payments)
        .set({ status: "succeeded", paidAt: new Date(), metadata: meta, updatedAt: new Date() })
        .where(and(eq(payments.id, payment.id), eq(payments.status, "pending")))
        .returning({ id: payments.id });
      if (updated.length) {
        await createAuditLog({
          actorUserId: null,
          businessProfileId: payment.businessProfileId,
          action: "success",
          resourceType: "payment",
          resourceId: payment.id,
          details: { provider: PAYMENT_PROVIDER, reference: payment.reference },
        });
      }
    } else if (FAILURE.has(state)) {
      await db
        .update(payments)
        .set({ status: "failed", metadata: meta, updatedAt: new Date() })
        .where(and(eq(payments.id, payment.id), eq(payments.status, "pending")));
      return;
    } else {
      return; // still processing
    }
  }

  // A commission invoice paid by the business to the platform: mark it settled.
  // Read the status back from the database: the row above may be stale when this call just
  // turned a pending payment into a succeeded one.
  if (typeof paymentMeta.invoiceId === "number") {
    try {
      const [current] = await db
        .select({ status: payments.status })
        .from(payments)
        .where(eq(payments.id, payment.id))
        .limit(1);
      if (current?.status === "succeeded") {
        const { markCommissionInvoicePaid } = await import("@/lib/commission");
        await markCommissionInvoicePaid(paymentMeta.invoiceId, payment.id);
      }
    } catch (err) {
      console.error("Commission invoice settlement error:", err);
    }
    return;
  }

  // A flight booking paid into the operator's merchant account: create the booking and e-tickets,
  // then put the platform commission on the operator's settlement invoice.
  try {
    const { isFlightBookingPayment, fulfilFlightBooking } = await import("@/lib/flights");
    if (isFlightBookingPayment(paymentMeta)) {
      const result = await fulfilFlightBooking(payment.id);
      if (result.booking && paymentMeta.collection === "business") {
        const { recordCommissionForPayment } = await import("@/lib/commission");
        await recordCommissionForPayment(payment.id);
      }
      return;
    }
  } catch (err) {
    console.error("Flight booking fulfilment error:", err);
    return;
  }

  // A parcel shipment paid into the courier's merchant account: create the shipment,
  // then put the platform commission on the courier's settlement invoice.
  try {
    const { isParcelShipmentPayment, fulfilParcelShipment } = await import("@/lib/parcels");
    if (isParcelShipmentPayment(paymentMeta)) {
      const result = await fulfilParcelShipment(payment.id);
      if (result.parcel) {
        const { linkCustomerForPayment } = await import("@/lib/customers");
        await linkCustomerForPayment(payment.id).catch((err) => console.error("linkCustomerForPayment failed:", err));
        if (paymentMeta.collection === "business") {
          const { recordCommissionForPayment } = await import("@/lib/commission");
          await recordCommissionForPayment(payment.id);
        }
      }
      return;
    }
  } catch (err) {
    console.error("Parcel shipment fulfilment error:", err);
    return;
  }

  // Succeeded (now or earlier): make sure a ticket purchase has its booking.
  try {
    const result = await fulfilTicketPurchase(payment.id);
    if (result.booking) {
      // Email the buyer their ticket right away, even if they closed the page while paying.
      const { emailTicketForPayment } = await import("@/lib/ticket-email");
      await emailTicketForPayment(payment.id).catch((err) => console.error("Ticket email error:", err));
      if (paymentMeta.collection === "business") {
        // The business already received the ticket money in its own merchant account.
        // It owes the platform commission, so add the sale to its commission invoice.
        const { recordCommissionForPayment } = await import("@/lib/commission");
        await recordCommissionForPayment(payment.id);
      } else {
        // Platform collected the money: pay the organiser their share (Lumticket keeps its commission).
        // Imported lazily because lib/payouts.ts itself builds on this file.
        const { sendOrganiserPayout } = await import("@/lib/payouts");
        await sendOrganiserPayout(payment.id);
      }
    }
  } catch (err) {
    console.error("Ticket fulfilment / payout error:", err);
  }
}
