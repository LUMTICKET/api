import crypto from "crypto";
import jwt from "jsonwebtoken";
import { and, desc, eq, gt, isNull, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { passwordResets, sessions, twoFactorChallenges, users } from "@/drizzle/schema";
import { findUserByIdentifier, hashPassword } from "@/lib/auth";
import { sendPasswordChangedEmail, sendPasswordResetEmail } from "@/lib/email";
import { maskEmail } from "@/lib/email-verify";

/**
 * Forgotten password, in three steps. The code only ever goes to the email stored on the account:
 *   1. POST /api/auth/forgot-password         { identifier }                  -> OTP emailed, `challengeToken`
 *   2. POST /api/auth/forgot-password/verify  { challengeToken, code }        -> `resetToken` (15 min, single use)
 *   3. POST /api/auth/reset-password          { resetToken, newPassword }     -> password changed, every session signed out
 */
export const RESET_CODE_TTL_MS = 10 * 60 * 1000;
export const RESET_TOKEN_TTL_SECONDS = 15 * 60;
const RESEND_AFTER_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const CODE_LENGTH = 6;
const BASE_SECRET = process.env.JWT_SECRET ?? "dev-jwt-secret-change-me";
const TOKEN_SECRET = `${BASE_SECRET}:password-reset-proof`; // derived: can never pass as a sign-in token

const hashCode = (code: string) => crypto.createHash("sha256").update(`${BASE_SECRET}:password-reset:${code}`).digest("hex");

export type RequestResult =
  | { ok: true; challengeToken: string; expiresIn: number; maskedDestination: string | null; devCode?: string }
  | { ok: false; error: string; status: number };

/**
 * Emails a reset code. An unknown identifier gets the same answer as a known one, so this endpoint can't be
 * used to find out who has an account. A code asked for again within a minute isn't re-sent (no email flooding).
 */
export async function requestPasswordReset(identifier: string): Promise<RequestResult> {
  const user = await findUserByIdentifier(identifier);
  const expiresIn = Math.round(RESET_CODE_TTL_MS / 1000);
  const typedEmail = identifier.includes("@") ? maskEmail(identifier.trim().toLowerCase()) : null;

  if (!user || !user.email || user.email.endsWith("@lumticket.internal")) {
    return { ok: true, challengeToken: crypto.randomBytes(32).toString("hex"), expiresIn, maskedDestination: typedEmail };
  }
  const masked = maskEmail(user.email);

  const [recent] = await db
    .select()
    .from(passwordResets)
    .where(and(eq(passwordResets.userId, user.id), isNull(passwordResets.consumedAt), gt(passwordResets.expiresAt, new Date())))
    .orderBy(desc(passwordResets.createdAt))
    .limit(1);
  if (recent && Date.now() - recent.createdAt.getTime() < RESEND_AFTER_MS) {
    return { ok: true, challengeToken: recent.token, expiresIn, maskedDestination: typedEmail ?? masked };
  }

  const code = String(crypto.randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, "0");
  const token = crypto.randomBytes(32).toString("hex");
  await db.delete(passwordResets).where(eq(passwordResets.userId, user.id)); // one live reset per account
  await db.insert(passwordResets).values({ userId: user.id, token, codeHash: hashCode(code), expiresAt: new Date(Date.now() + RESET_CODE_TTL_MS) });

  try {
    await sendPasswordResetEmail({ to: user.email, name: user.name, code, expiresInMinutes: Math.round(RESET_CODE_TTL_MS / 60000) });
  } catch (err) {
    console.error("Password reset email failed:", err);
    await db.delete(passwordResets).where(eq(passwordResets.token, token));
    return { ok: false, error: "We couldn't send the reset email. Please try again in a moment.", status: 502 };
  }
  return {
    ok: true,
    challengeToken: token,
    expiresIn,
    maskedDestination: typedEmail ?? masked,
    ...(process.env.NODE_ENV !== "production" ? { devCode: code } : {}),
  };
}

export type VerifyResult =
  | { ok: true; resetToken: string; expiresIn: number }
  | { ok: false; error: string; status: number };

/** Checks the emailed code. On success returns a single-use `resetToken` that allows choosing a new password. */
export async function verifyResetCode(challengeToken: unknown, code: unknown): Promise<VerifyResult> {
  const [row] = await db
    .select()
    .from(passwordResets)
    .where(and(eq(passwordResets.token, String(challengeToken ?? "")), isNull(passwordResets.consumedAt)))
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
      .update(passwordResets)
      .set({ attempts, ...(locked ? { consumedAt: new Date() } : {}) })
      .where(eq(passwordResets.id, row.id));
    return locked
      ? { ok: false, error: "Too many wrong codes. Request a new one.", status: 429 }
      : { ok: false, error: "That code isn't right. Check the email and try again.", status: 401 };
  }

  const marked = await db
    .update(passwordResets)
    .set({ verifiedAt: new Date() })
    .where(and(eq(passwordResets.id, row.id), isNull(passwordResets.verifiedAt), isNull(passwordResets.consumedAt)))
    .returning({ id: passwordResets.id });
  if (!marked.length) return { ok: false, error: "That code was already used. Request a new one.", status: 401 };

  const resetToken = jwt.sign({ purpose: "password-reset", cid: row.id, uid: row.userId }, TOKEN_SECRET, { expiresIn: RESET_TOKEN_TTL_SECONDS });
  return { ok: true, resetToken, expiresIn: RESET_TOKEN_TTL_SECONDS };
}

export type ResetResult = { ok: true } | { ok: false; error: string; status: number };

/** Sets the new password (once per reset), signs the account out everywhere and tells the owner by email. */
export async function resetPassword(resetToken: unknown, newPassword: string): Promise<ResetResult> {
  let claims: { purpose?: string; cid?: number; uid?: number };
  try {
    claims = jwt.verify(String(resetToken ?? ""), TOKEN_SECRET) as typeof claims;
  } catch {
    return { ok: false, error: "This reset has expired. Start again from \"Forgot password\".", status: 401 };
  }
  if (claims.purpose !== "password-reset" || !Number.isInteger(claims.cid) || !Number.isInteger(claims.uid)) {
    return { ok: false, error: "This reset is not valid. Start again from \"Forgot password\".", status: 401 };
  }

  const hash = await hashPassword(newPassword);
  const done = await db.transaction(async (tx) => {
    // Single use: only a verified, unused reset can change the password.
    const claimed = await tx
      .update(passwordResets)
      .set({ consumedAt: new Date() })
      .where(
        and(
          eq(passwordResets.id, claims.cid!),
          eq(passwordResets.userId, claims.uid!),
          isNotNull(passwordResets.verifiedAt),
          isNull(passwordResets.consumedAt),
        ),
      )
      .returning({ userId: passwordResets.userId });
    if (!claimed.length) return null;

    const [user] = await tx.update(users).set({ password: hash, updatedAt: new Date() }).where(eq(users.id, claims.uid!)).returning();
    const now = new Date();
    await tx.update(sessions).set({ revokedAt: now, updatedAt: now }).where(and(eq(sessions.userId, claims.uid!), isNull(sessions.revokedAt)));
    await tx.delete(twoFactorChallenges).where(eq(twoFactorChallenges.userId, claims.uid!));
    return user ?? null;
  });
  if (!done) return { ok: false, error: "This reset was already used or has expired. Start again from \"Forgot password\".", status: 401 };

  sendPasswordChangedEmail({ to: done.email, name: done.name }).catch((err) => console.error("Password changed email failed:", err));
  return { ok: true };
}
