import jwt from "jsonwebtoken";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { customers } from "@/drizzle/schema";
import {
  comparePassword,
  hashPassword,
  isStrongEnoughPassword,
  isValidEmail,
  normalizeEmail,
} from "@/lib/auth";
import { sendPasswordChangedEmail } from "@/lib/email";
import { ensureCustomerSchema } from "@/lib/ensure-customer-schema";
import { ensureCustomerRecord } from "@/lib/customers";

export const CUSTOMER_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const CUSTOMER_REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

const BASE_SECRET = process.env.JWT_SECRET ?? "dev-jwt-secret-change-me";
// A separate secret so a customer token can never pass as a business user token.
const CUSTOMER_SECRET = `${BASE_SECRET}:customer-account`;

export type CustomerRow = typeof customers.$inferSelect;

export interface CustomerPublic {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  country: string | null;
  avatar: string | null;
  provider: "email" | "google";
  emailVerified: boolean;
  /** True when the customer signed in with a temporary password and should change it. */
  mustChangePassword: boolean;
  preferences: Record<string, unknown>;
  createdAt: Date;
}

export function toCustomerPublic(row: CustomerRow): CustomerPublic {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    country: row.country,
    avatar: row.avatar,
    provider: row.provider === "google" ? "google" : "email",
    emailVerified: Boolean(row.emailVerifiedAt),
    mustChangePassword: Boolean(row.mustChangePassword),
    preferences: row.preferences ?? {},
    createdAt: row.createdAt,
  };
}

export async function findCustomerByEmail(rawEmail: string) {
  await ensureCustomerSchema();
  const email = normalizeEmail(rawEmail);
  if (!email) return null;
  const [row] = await db
    .select()
    .from(customers)
    .where(sql`lower(${customers.email}) = ${email}`)
    .limit(1);
  return row ?? null;
}

export async function findCustomerByGoogleId(googleId: string) {
  await ensureCustomerSchema();
  const [row] = await db
    .select()
    .from(customers)
    .where(eq(customers.googleId, googleId))
    .limit(1);
  return row ?? null;
}

export async function findCustomerById(id: number) {
  await ensureCustomerSchema();
  const [row] = await db.select().from(customers).where(eq(customers.id, id)).limit(1);
  return row ?? null;
}

/** Finds (or creates) the customer for a verified email and marks the email confirmed. */
export async function signInCustomerByEmail(
  rawEmail: string,
  input: { name?: string | null; phone?: string | null; country?: string | null } = {},
) {
  await ensureCustomerSchema();
  const email = normalizeEmail(rawEmail);
  const name = input.name?.trim() || null;
  const phone = input.phone?.trim() || null;
  const country = input.country?.trim() || null;

  let row = await findCustomerByEmail(email);
  if (row) {
    const [updated] = await db
      .update(customers)
      .set({
        name: name || row.name || email.split("@")[0] || "Customer",
        phone: phone || row.phone,
        country: country || row.country,
        emailVerifiedAt: row.emailVerifiedAt ?? new Date(),
        lastLoginAt: new Date(),
        status: row.status === "suspended" ? "suspended" : "active",
        updatedAt: new Date(),
      })
      .where(eq(customers.id, row.id))
      .returning();
    row = updated ?? row;
    return { customer: row, isNewAccount: false };
  }

  const fallbackName = name || email.split("@")[0] || "Customer";
  // If a guest booking already created an admin-visible customer row with this
  // email (no login fields), claim it instead of creating a duplicate.
  const [existing] = await db
    .select()
    .from(customers)
    .where(and(sql`lower(${customers.email}) = ${email}`, eq(customers.status, "active")))
    .limit(1);
  if (existing) {
    const [updated] = await db
      .update(customers)
      .set({
        userId: existing.userId,
        name: existing.name && existing.name !== "Customer" ? existing.name : fallbackName,
        phone: phone || existing.phone,
        country: country || existing.country,
        emailVerifiedAt: new Date(),
        lastLoginAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(customers.id, existing.id))
      .returning();
    return { customer: updated ?? existing, isNewAccount: false };
  }

  const [created] = await db
    .insert(customers)
    .values({
      name: fallbackName,
      email,
      phone: phone || null,
      country: country || null,
      status: "active",
      provider: "email",
      emailVerifiedAt: new Date(),
      lastLoginAt: new Date(),
    })
    .returning();
  return { customer: created, isNewAccount: true };
}

/** Finds or creates a customer from a verified Google profile, linking by email when needed. */
export async function signInCustomerByGoogle(profile: {
  googleId: string;
  email: string;
  name?: string | null;
  avatar?: string | null;
}) {
  await ensureCustomerSchema();
  const email = normalizeEmail(profile.email);
  const name = profile.name?.trim() || email.split("@")[0] || "Customer";
  const avatar = profile.avatar?.trim() || null;

  let row: CustomerRow | null = await findCustomerByGoogleId(profile.googleId);
  if (!row) row = await findCustomerByEmail(email);

  if (row) {
    const [updated] = await db
      .update(customers)
      .set({
        googleId: row.googleId || profile.googleId,
        email: row.email || email,
        name: row.name && row.name !== "Customer" ? row.name : name,
        avatar: avatar || row.avatar,
        emailVerifiedAt: row.emailVerifiedAt ?? new Date(),
        lastLoginAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(customers.id, row.id))
      .returning();
    return { customer: updated ?? row, isNewAccount: false };
  }

  const [created] = await db
    .insert(customers)
    .values({
      name,
      email,
      avatar,
      googleId: profile.googleId,
      provider: "google",
      status: "active",
      emailVerifiedAt: new Date(),
      lastLoginAt: new Date(),
    })
    .returning();
  return { customer: created, isNewAccount: true };
}

export function startCustomerSession(customer: Pick<CustomerRow, "id" | "email">) {
  const email = customer.email ?? "";
  const token = jwt.sign(
    { purpose: "customer", tokenType: "access", customerId: customer.id, email },
    CUSTOMER_SECRET,
    { expiresIn: CUSTOMER_SESSION_TTL_SECONDS },
  );
  const refreshToken = jwt.sign(
    { purpose: "customer", tokenType: "refresh", customerId: customer.id, email },
    CUSTOMER_SECRET,
    { expiresIn: CUSTOMER_REFRESH_TTL_SECONDS },
  );
  return {
    token,
    refreshToken,
    expiresIn: CUSTOMER_SESSION_TTL_SECONDS,
    refreshExpiresIn: CUSTOMER_REFRESH_TTL_SECONDS,
  };
}

export function refreshCustomerSession(refreshToken: unknown) {
  if (typeof refreshToken !== "string" || !refreshToken) return null;
  try {
    const decoded = jwt.verify(refreshToken, CUSTOMER_SECRET) as {
      purpose?: string;
      tokenType?: string;
      customerId?: number;
    };
    if (decoded.purpose !== "customer" || decoded.tokenType !== "refresh" || !decoded.customerId) return null;
    return decoded.customerId;
  } catch {
    return null;
  }
}

/** The signed-in customer for a request, or null when there is no valid customer token. */
export async function getCurrentCustomer(req: NextRequest): Promise<CustomerRow | null> {
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, CUSTOMER_SECRET) as {
      purpose?: string;
      tokenType?: string;
      customerId?: number;
    };
    if (decoded.purpose !== "customer" || decoded.tokenType !== "access" || !decoded.customerId) return null;
    await ensureCustomerSchema();
    const [row] = await db.select().from(customers).where(eq(customers.id, decoded.customerId)).limit(1);
    if (!row || row.status === "suspended") return null;
    return row;
  } catch {
    return null;
  }
}

/** Updates editable details and preferences for a signed-in customer. */
export async function updateCustomerProfile(
  customerId: number,
  patch: {
    name?: unknown;
    phone?: unknown;
    country?: unknown;
    preferences?: unknown;
  },
) {
  await ensureCustomerSchema();
  const [current] = await db.select().from(customers).where(eq(customers.id, customerId)).limit(1);
  if (!current) return null;

  const next: Partial<typeof customers.$inferInsert> = { updatedAt: new Date() };
  if (typeof patch.name === "string") next.name = patch.name.trim().slice(0, 255) || current.name;
  if (typeof patch.phone === "string") next.phone = patch.phone.trim().slice(0, 50) || null;
  if (typeof patch.country === "string") next.country = patch.country.trim().slice(0, 100) || null;

  if (patch.preferences && typeof patch.preferences === "object" && !Array.isArray(patch.preferences)) {
    const input = patch.preferences as Record<string, unknown>;
    const allowed: Record<string, unknown> = {};
    if (typeof input.currency === "string") allowed.currency = input.currency.slice(0, 3).toUpperCase();
    if (typeof input.language === "string") allowed.language = input.language.slice(0, 20);
    if (typeof input.smsUpdates === "boolean") allowed.smsUpdates = input.smsUpdates;
    if (typeof input.emailUpdates === "boolean") allowed.emailUpdates = input.emailUpdates;
    if (typeof input.departureReminders === "boolean") allowed.departureReminders = input.departureReminders;
    next.preferences = { ...(current.preferences ?? {}), ...allowed };
  }

  const [updated] = await db.update(customers).set(next).where(eq(customers.id, customerId)).returning();
  return updated ?? current;
}

/** Keeps the admin-visible customer row in sync when a customer signs in. */
export async function touchCustomerRecord(customer: CustomerRow) {
  if (!customer.email) return;
  await ensureCustomerRecord({
    userId: null,
    name: customer.name,
    email: customer.email,
    phone: customer.phone,
    country: customer.country,
  }).catch((err) => console.error("touchCustomerRecord failed:", err));
}

/* ───────────────────────── Password accounts ───────────────────────── */

export type PasswordAuthResult =
  | { ok: true; customer: CustomerRow; isNewAccount?: boolean }
  | { ok: false; error: string; status: number };

const MAX_PASSWORD_LENGTH = 128;
const PASSWORD_TOO_SHORT = "Use at least 8 characters for your password.";

/** Creates a password account for an email sign-up and signs the customer in. */
export async function signUpCustomerWithPassword(
  input: {
    email?: unknown;
    password?: unknown;
    name?: unknown;
    phone?: unknown;
    country?: unknown;
  },
): Promise<PasswordAuthResult> {
  await ensureCustomerSchema();
  if (!isValidEmail(input.email)) return { ok: false, error: "Enter a valid email address.", status: 400 };
  const email = normalizeEmail(input.email);
  const password = typeof input.password === "string" ? input.password : "";
  if (!isStrongEnoughPassword(password)) return { ok: false, error: PASSWORD_TOO_SHORT, status: 400 };
  if (password.length > MAX_PASSWORD_LENGTH) {
    return { ok: false, error: "That password is too long. Use 128 characters or fewer.", status: 400 };
  }

  const name = typeof input.name === "string" ? input.name.trim().slice(0, 255) || null : null;
  const phone = typeof input.phone === "string" ? input.phone.trim().slice(0, 50) || null : null;
  const country = typeof input.country === "string" ? input.country.trim().slice(0, 100) || null : null;
  const passwordHash = await hashPassword(password);
  const existing = await findCustomerByEmail(email);

  if (existing) {
    if (existing.status === "suspended") {
      return { ok: false, error: "This account is suspended. Contact support.", status: 403 };
    }
    if (existing.googleId && !existing.passwordHash) {
      return { ok: false, error: "This email uses Google sign-in. Continue with Google instead.", status: 409 };
    }
    if (existing.passwordHash) {
      return { ok: false, error: "An account with this email already exists. Sign in instead.", status: 409 };
    }
    // Claim an admin-created customer row that had no login details yet.
    const [updated] = await db
      .update(customers)
      .set({
        name: name || existing.name || email.split("@")[0] || "Customer",
        phone: phone || existing.phone,
        country: country || existing.country,
        passwordHash,
        mustChangePassword: false,
        provider: existing.provider === "google" ? "google" : "email",
        emailVerifiedAt: existing.emailVerifiedAt ?? new Date(),
        lastLoginAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(customers.id, existing.id))
      .returning();
    return { ok: true, customer: updated ?? existing, isNewAccount: false };
  }

  const [created] = await db
    .insert(customers)
    .values({
      name: name || email.split("@")[0] || "Customer",
      email,
      phone,
      country,
      passwordHash,
      mustChangePassword: false,
      provider: "email",
      status: "active",
      emailVerifiedAt: new Date(),
      lastLoginAt: new Date(),
    })
    .returning();
  return { ok: true, customer: created, isNewAccount: true };
}

/** Signs in with email and password (including a guest's temporary password). */
export async function signInCustomerWithPassword(
  rawEmail: unknown,
  password: unknown,
): Promise<PasswordAuthResult> {
  await ensureCustomerSchema();
  const email = normalizeEmail(rawEmail);
  if (!isValidEmail(email) || typeof password !== "string" || !password) {
    return { ok: false, error: "Enter your email and password.", status: 400 };
  }
  const row = await findCustomerByEmail(email);
  if (!row || !row.passwordHash) {
    return { ok: false, error: "Email or password is incorrect.", status: 401 };
  }
  const valid = await comparePassword(password, row.passwordHash);
  if (!valid) return { ok: false, error: "Email or password is incorrect.", status: 401 };
  if (row.status === "suspended") {
    return { ok: false, error: "This account is suspended. Contact support.", status: 403 };
  }
  const [updated] = await db
    .update(customers)
    .set({
      lastLoginAt: new Date(),
      emailVerifiedAt: row.emailVerifiedAt ?? new Date(),
      updatedAt: new Date(),
    })
    .where(eq(customers.id, row.id))
    .returning();
  return { ok: true, customer: updated ?? row };
}

/**
 * Changes the signed-in customer's password.
 * A guest's temporary password can be replaced without re-entering it.
 * Everyone else must enter their current password first.
 */
export async function changeCustomerPassword(
  customerId: number,
  input: { currentPassword?: unknown; newPassword?: unknown },
): Promise<PasswordAuthResult> {
  await ensureCustomerSchema();
  const newPassword = typeof input.newPassword === "string" ? input.newPassword : "";
  if (!isStrongEnoughPassword(newPassword)) return { ok: false, error: PASSWORD_TOO_SHORT, status: 400 };
  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    return { ok: false, error: "That password is too long. Use 128 characters or fewer.", status: 400 };
  }
  const [row] = await db.select().from(customers).where(eq(customers.id, customerId)).limit(1);
  if (!row) return { ok: false, error: "Customer not found.", status: 404 };
  if (row.status === "suspended") {
    return { ok: false, error: "This account is suspended. Contact support.", status: 403 };
  }

  const currentPassword = typeof input.currentPassword === "string" ? input.currentPassword : "";
  if (row.passwordHash && !row.mustChangePassword) {
    if (!currentPassword) return { ok: false, error: "Enter your current password.", status: 400 };
    const matches = await comparePassword(currentPassword, row.passwordHash);
    if (!matches) return { ok: false, error: "Current password is incorrect.", status: 401 };
  }

  const passwordHash = await hashPassword(newPassword);
  const [updated] = await db
    .update(customers)
    .set({ passwordHash, mustChangePassword: false, updatedAt: new Date() })
    .where(eq(customers.id, row.id))
    .returning();

  if (updated?.email) {
    await sendPasswordChangedEmail({ to: updated.email, name: updated.name }).catch((err) =>
      console.error("Customer password changed email failed:", err),
    );
  }
  return { ok: true, customer: updated ?? row };
}

export async function hasCustomerEmail(email: string | null) {
  if (!email) return false;
  const [row] = await db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.email, email), isNotNull(customers.email)))
    .limit(1);
  return Boolean(row);
}
