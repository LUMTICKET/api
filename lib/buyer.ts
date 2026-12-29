import crypto from "crypto";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { readConfirmedEmail } from "@/lib/email-verify";

/**
 * Ticket buyers don't need an account, but they do need a CONFIRMED email (see lib/email-verify.ts).
 * payments.user_id and bookings.user_id are required, so these purchases are attached to one shared
 * internal user that has no password and can never sign in. The buyer's real, confirmed email lives in
 * payments.metadata.buyerEmail, and that is where the ticket is sent.
 */
const BUYER_EMAIL = "buyers@lumticket.internal";
const OLD_BUYER_EMAIL = "guests@lumticket.internal"; // the same internal user under its earlier name

async function emailBuyerUserId(): Promise<number> {
  const find = async (email: string) =>
    (await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1))[0]?.id;
  const current = await find(BUYER_EMAIL);
  if (current) return current;
  const old = await find(OLD_BUYER_EMAIL);
  if (old) {
    await db.update(users).set({ email: BUYER_EMAIL, name: "Email buyer" }).where(eq(users.id, old));
    return old;
  }
  await db.insert(users).values({ email: BUYER_EMAIL, name: "Email buyer", twoFactorEnabled: false }).onConflictDoNothing();
  return (await find(BUYER_EMAIL))!;
}

export type Buyer = {
  userId: number;
  email: string;
  name: string | null;
  /** True for a signed-in customer; false for someone who bought with a confirmed email. */
  signedIn: boolean;
  /** Merged into payments.metadata (email buyers: the confirmed email + the token that lets them poll the payment). */
  meta: Record<string, unknown>;
};

/**
 * Who is buying: a signed-in customer (Bearer token), or someone who confirmed their email (`emailToken`).
 * The email always comes from the confirmed token, never from the request body, so the ticket can only
 * go to an inbox the buyer proved they control.
 */
export async function resolveBuyer(
  req: NextRequest,
  body: { emailToken?: unknown } | null,
): Promise<{ ok: true; buyer: Buyer } | { ok: false; error: string; status: number; code?: string }> {
  const user = await getCurrentUser(req);
  if (user) return { ok: true, buyer: { userId: user.id, email: user.email, name: user.name, signedIn: true, meta: {} } };

  const email = readConfirmedEmail(body?.emailToken);
  if (!email) {
    return {
      ok: false,
      error: "Confirm your email first. We send you a code so your ticket reaches the right person.",
      status: 401,
      code: "email-not-confirmed",
    };
  }
  const userId = await emailBuyerUserId();
  const accessToken = crypto.randomBytes(24).toString("hex");
  return { ok: true, buyer: { userId, email, name: null, signedIn: false, meta: { buyerEmail: email, emailConfirmed: true, accessToken } } };
}

/** Constant-time check of the token an email buyer polls their payment with. */
export function accessTokenMatches(metadata: unknown, token: string | null): boolean {
  const m = (metadata as Record<string, unknown> | null) ?? {};
  const expected = m.accessToken ?? m.guestToken; // `guestToken` = payments started before the rename
  if (typeof expected !== "string" || !token || token.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(token));
}
