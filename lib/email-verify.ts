import crypto from "crypto";
import jwt from "jsonwebtoken";
import { and, eq, gt, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { emailVerifications } from "@/drizzle/schema";
import { normalizeEmail } from "@/lib/auth";
import { sendBuyerConfirmEmail } from "@/lib/email";

/**
 * Buying a ticket needs no account, but the buyer must prove the email is theirs first:
 *   1. POST /api/checkout/email          { email }                -> a 6-digit code is emailed, `challengeToken` returned
 *   2. POST /api/checkout/email/confirm  { challengeToken, code } -> `emailToken` (proof of that address, valid 30 min)
 *   3. POST /api/checkout/tickets | /bus { emailToken, ... }      -> the payment; the ticket goes to the confirmed address
 * Checkout never takes an email from the request body, only from a valid `emailToken`.
 */
export const CODE_TTL_MS = 10 * 60 * 1000;
export const EMAIL_TOKEN_TTL_SECONDS = 30 * 60;
const MAX_ATTEMPTS = 5;
const CODE_LENGTH = 6;
const BASE_SECRET = process.env.JWT_SECRET ?? "dev-jwt-secret-change-me";
// Derived, so an emailToken can never be mistaken for (or forged into) a sign-in token.
const TOKEN_SECRET = `${BASE_SECRET}:buyer-email-proof`;

const hashCode = (code: string) => crypto.createHash("sha256").update(`${BASE_SECRET}:buyer-email:${code}`).digest("hex");

export function maskEmail(email: string) {
  const [local = "", domain = ""] = email.split("@");
  if (!domain) return "your email";
  return `${local.slice(0, 1) || "*"}${"*".repeat(Math.max(Math.min(local.length - 1, 3), 1))}@${domain}`;
}

/** Emails a fresh code. Any older unused code for the same address stops working. */
export async function startEmailVerification(rawEmail: string, options: { temporaryPassword?: string | null } = {}) {
  const email = normalizeEmail(rawEmail);
  const code = String(crypto.randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, "0");
  const token = crypto.randomBytes(32).toString("hex");

  await db.delete(emailVerifications).where(eq(emailVerifications.email, email));
  await db.insert(emailVerifications).values({
    email,
    token,
    codeHash: hashCode(code),
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });

  try {
    await sendBuyerConfirmEmail({
      to: email,
      code,
      expiresInMinutes: Math.round(CODE_TTL_MS / 60000),
      temporaryPassword: options.temporaryPassword ?? null,
    });
  } catch (err) {
    console.error("Buyer confirmation email failed:", err);
    await db.delete(emailVerifications).where(eq(emailVerifications.token, token));
    return { ok: false as const };
  }
  return {
    ok: true as const,
    challengeToken: token,
    expiresIn: Math.round(CODE_TTL_MS / 1000),
    maskedEmail: maskEmail(email),
    /** Only outside production, so the flow can be tested without a mailbox. */
    ...(process.env.NODE_ENV !== "production" ? { devCode: code } : {}),
  };
}

export type ConfirmResult =
  | { ok: true; email: string; emailToken: string; expiresIn: number }
  | { ok: false; error: string; status: number };

/** Checks the code the buyer typed. On success returns the proof (`emailToken`) checkout requires. */
export async function confirmEmailCode(challengeToken: unknown, code: unknown): Promise<ConfirmResult> {
  const [row] = await db
    .select()
    .from(emailVerifications)
    .where(and(eq(emailVerifications.token, String(challengeToken ?? "")), isNull(emailVerifications.consumedAt)))
    .limit(1);
  if (!row) return { ok: false, error: "That code is no longer valid. Request a new one.", status: 401 };
  if (row.expiresAt < new Date()) return { ok: false, error: "That code has expired. Request a new one.", status: 410 };

  const submitted = String(code ?? "").trim();
  const valid =
    new RegExp(`^\\d{${CODE_LENGTH}}$`).test(submitted) &&
    crypto.timingSafeEqual(Buffer.from(row.codeHash, "hex"), Buffer.from(hashCode(submitted), "hex"));

  if (!valid) {
    const attempts = row.attempts + 1;
    const locked = attempts >= MAX_ATTEMPTS;
    await db
      .update(emailVerifications)
      .set({ attempts, ...(locked ? { consumedAt: new Date() } : {}) })
      .where(eq(emailVerifications.id, row.id));
    return locked
      ? { ok: false, error: "Too many wrong codes. Request a new one.", status: 429 }
      : { ok: false, error: "That code isn't right. Check the email and try again.", status: 401 };
  }

  // Single use: claim it atomically so two requests can't both succeed with one code.
  const claimed = await db
    .update(emailVerifications)
    .set({ consumedAt: new Date() })
    .where(and(eq(emailVerifications.id, row.id), isNull(emailVerifications.consumedAt), gt(emailVerifications.expiresAt, new Date())))
    .returning({ id: emailVerifications.id });
  if (!claimed.length) return { ok: false, error: "That code is no longer valid. Request a new one.", status: 401 };

  const emailToken = jwt.sign({ purpose: "buyer-email", email: row.email }, TOKEN_SECRET, { expiresIn: EMAIL_TOKEN_TTL_SECONDS });
  return { ok: true, email: row.email, emailToken, expiresIn: EMAIL_TOKEN_TTL_SECONDS };
}

/** The confirmed email inside a valid `emailToken`, or null. */
export function readConfirmedEmail(emailToken: unknown): string | null {
  if (typeof emailToken !== "string" || !emailToken) return null;
  try {
    const d = jwt.verify(emailToken, TOKEN_SECRET) as { purpose?: string; email?: string };
    return d.purpose === "buyer-email" && typeof d.email === "string" ? d.email : null;
  } catch {
    return null;
  }
}
