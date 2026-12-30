import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { customers, payments, users } from "@/drizzle/schema";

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

  await ensureCustomerRecord({
    userId: payment.userId,
    name: user?.name || null,
    email: user?.email || buyerEmail,
    phone: user?.phone || null,
    country: user?.country || null,
  });
}
