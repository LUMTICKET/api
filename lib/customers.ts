import crypto from "crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { customers, payments, users } from "@/drizzle/schema";
import { hashPassword } from "@/lib/auth";
import { sendGuestLoginPasswordEmail } from "@/lib/email";

/**
 * Creates or updates the admin-visible customer record for a buyer.
 * Best-effort: callers wrap this in try/catch so a booking never fails
 * because of customer bookkeeping.
 */
export async function ensureCustomerRecord(input: {
  userId?: number | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  country?: string | null;
}): Promise<number | null> {
  const email = input.email?.trim().toLowerCase() || null;
  const phone = input.phone?.trim() || null;
  const name = input.name?.trim() || email || phone || "Customer";
  const country = input.country?.trim() || null;

  let existing: typeof customers.$inferSelect | undefined;
  if (input.userId) {
    [existing] = await db.select().from(customers).where(eq(customers.userId, input.userId)).limit(1);
  }
  if (!existing && email) {
    [existing] = await db.select().from(customers).where(sql`lower(${customers.email}) = ${email}`).limit(1);
  }
  if (!existing && phone) {
    [existing] = await db.select().from(customers).where(eq(customers.phone, phone)).limit(1);
  }

  if (existing) {
    const patch: Partial<typeof customers.$inferInsert> = { updatedAt: new Date() };
    if (input.userId && !existing.userId) patch.userId = input.userId;
    if (email && !existing.email) patch.email = email;
    if (phone && !existing.phone) patch.phone = phone;
    if (country && !existing.country) patch.country = country;
    if (input.name && (!existing.name || existing.name === "Customer")) patch.name = name;
    const [updated] = await db
      .update(customers)
      .set(patch)
      .where(eq(customers.id, existing.id))
      .returning({ id: customers.id });
    return updated?.id ?? existing.id;
  }

  const [created] = await db
    .insert(customers)
    .values({
      userId: input.userId ?? null,
      name,
      email,
      phone,
      country,
      status: "active",
    })
    .returning({ id: customers.id });
  return created?.id ?? null;
}

/** Creates a temporary login password for an email buyer who has no password yet. */
async function issueLoginPassword(email: string, name: string | null): Promise<string | null> {
  const [row] = await db
    .select()
    .from(customers)
    .where(sql`lower(${customers.email}) = ${email.toLowerCase()}`)
    .limit(1);
  if (!row || row.passwordHash || row.status === "suspended") return null;
  const bytes = crypto.randomBytes(5).toString("hex");
  const password = `Lum-${bytes.slice(0, 4)}-${bytes.slice(4, 8)}`;
  const passwordHash = await hashPassword(password);
  await db
    .update(customers)
    .set({
      name: row.name && row.name !== "Customer" ? row.name : name || row.name || email,
      passwordHash,
      mustChangePassword: true,
      emailVerifiedAt: row.emailVerifiedAt ?? new Date(),
      updatedAt: new Date(),
    })
    .where(eq(customers.id, row.id));
  return password;
}

/** Undoes a login password when the email could not be sent, so a retry can try again. */
async function clearIssuedLoginPassword(email: string) {
  await db
    .update(customers)
    .set({ passwordHash: null, mustChangePassword: false, updatedAt: new Date() })
    .where(and(sql`lower(${customers.email}) = ${email.toLowerCase()}`, eq(customers.mustChangePassword, true)));
}

/** Links the buyer of a succeeded payment to a customer record. */
export async function linkCustomerForPayment(paymentId: number): Promise<void> {
  const [payment] = await db
    .select({ userId: payments.userId, metadata: payments.metadata })
    .from(payments)
    .where(eq(payments.id, paymentId))
    .limit(1);
  if (!payment) return;

  const [user] = await db
    .select({ name: users.name, email: users.email, phone: users.phone, country: users.country })
    .from(users)
    .where(eq(users.id, payment.userId))
    .limit(1);

  const meta = (payment.metadata ?? {}) as Record<string, unknown>;
  const buyerEmail = typeof meta.buyerEmail === "string" ? meta.buyerEmail : null;
  const buyerName = typeof meta.buyerName === "string" ? meta.buyerName : null;
  const buyerPhone = typeof meta.buyerPhone === "string" ? meta.buyerPhone : null;
  const buyerCustomerId = Number(meta.buyerCustomerId);

  // A signed-in customer account: keep that exact row up to date.
  if (Number.isInteger(buyerCustomerId) && buyerCustomerId > 0) {
    const [account] = await db
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.id, buyerCustomerId))
      .limit(1);
    if (account) {
      await db
        .update(customers)
        .set({ updatedAt: new Date() })
        .where(eq(customers.id, account.id));
      return;
    }
  }

  // Email buyers all share one internal user, so link their customer rows by email
  // instead of by that shared user id.
  const linkedEmail = (buyerEmail || user?.email || "").trim().toLowerCase();
  const linkedName = buyerName || user?.name || null;
  const customerId = await ensureCustomerRecord({
    userId: buyerEmail ? null : payment.userId,
    name: linkedName,
    email: buyerEmail || user?.email || null,
    phone: buyerPhone || user?.phone || null,
    country: user?.country || null,
  });

  // Booking is paid for: create a login password for an email buyer with no account
  // password yet, and send it by SMTP. Signed-in customers already have an account.
  if (customerId && linkedEmail) {
    const temporaryPassword = await issueLoginPassword(linkedEmail, linkedName);
    if (temporaryPassword) {
      try {
        await sendGuestLoginPasswordEmail({
          to: linkedEmail,
          name: linkedName,
          password: temporaryPassword,
        });
      } catch (err) {
        console.error("Login password email failed:", err);
        await clearIssuedLoginPassword(linkedEmail).catch((rollbackErr) =>
          console.error("Login password rollback failed:", rollbackErr),
        );
      }
    }
  }
}
