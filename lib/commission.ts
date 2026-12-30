// Platform commission on sales a business collects into its OWN merchant account.
//
// Money flow when a business connects its PayChangu account:
//   1. The buyer pays the full ticket price with a push payment into the BUSINESS merchant account.
//   2. The business keeps the money. We record the platform's commission for that sale.
//   3. Every sale is added to the business's open commission invoice.
//   4. The business pays the invoice (push payment to the platform merchant account in .env).
//
// When a business has no connected account, the platform collects instead (lib/payouts.ts pays out
// the business net of commission), so no invoice is needed.
import crypto from "crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  businessProfiles,
  commissionCharges,
  commissionInvoices,
  events,
  payments,
  users,
} from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import {
  commissionRatePercent,
  isEventTier,
  platformCommissionPercent,
  platformFlightCommissionPercent,
  platformParcelCommissionPercent,
  type EventTier,
} from "@/lib/fees";
import { readIntent } from "@/lib/purchase";
import { sendCommissionInvoiceEmail } from "@/lib/email";

const DUE_DAYS = 7;

function period(date = new Date()) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
  return { start, end };
}

function ymd(date: Date) {
  return date.toISOString().slice(0, 10);
}

function invoiceNumber(businessProfileId: number) {
  const now = new Date();
  const stamp = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  return `LTI-${String(businessProfileId).padStart(4, "0")}-${stamp}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

async function businessEmail(profile: { email: string | null; userId: number }): Promise<string | null> {
  if (profile.email?.includes("@")) return profile.email;
  const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, profile.userId)).limit(1);
  return owner?.email?.includes("@") ? owner.email : null;
}

/** Recalculates an invoice from its charges, so the total always matches the sales. */
export async function refreshInvoiceTotals(invoiceId: number) {
  const rows = await db.select().from(commissionCharges).where(eq(commissionCharges.invoiceId, invoiceId));
  const gross = rows.reduce((n, r) => n + r.grossAmount, 0);
  const amount = rows.reduce((n, r) => n + r.amount, 0);
  const rate = rows.length ? Number(rows[0].rate) : platformCommissionPercent();
  const [updated] = await db
    .update(commissionInvoices)
    .set({ grossSales: gross, amount, commissionRate: rate.toFixed(2), updatedAt: new Date() })
    .where(eq(commissionInvoices.id, invoiceId))
    .returning();
  return updated;
}

/** Finds the open invoice for this business, or creates one for the current month. */
async function openInvoiceFor(businessProfileId: number) {
  const [existing] = await db
    .select()
    .from(commissionInvoices)
    .where(and(eq(commissionInvoices.businessProfileId, businessProfileId), inArray(commissionInvoices.status, ["open", "sent"])))
    .orderBy(desc(commissionInvoices.createdAt))
    .limit(1);
  if (existing) return existing;

  const { start, end } = period();
  const [created] = await db
    .insert(commissionInvoices)
    .values({
      businessProfileId,
      invoiceNumber: invoiceNumber(businessProfileId),
      periodStart: ymd(start),
      periodEnd: ymd(end),
      commissionRate: platformCommissionPercent().toFixed(2),
      dueAt: new Date(Date.now() + DUE_DAYS * 24 * 3600_000),
      status: "open",
    })
    .returning();
  return created;
}

async function emailInvoice(invoiceId: number) {
  const [invoice] = await db.select().from(commissionInvoices).where(eq(commissionInvoices.id, invoiceId)).limit(1);
  if (!invoice) return false;
  const [profile] = await db.select().from(businessProfiles).where(eq(businessProfiles.id, invoice.businessProfileId)).limit(1);
  if (!profile) return false;
  const to = await businessEmail(profile);
  if (!to) return false;
  const charges = await db.select().from(commissionCharges).where(eq(commissionCharges.invoiceId, invoiceId));
  const [claimed] = await db
    .update(commissionInvoices)
    .set({ emailedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(commissionInvoices.id, invoiceId), eq(commissionInvoices.status, "sent")))
    .returning({ id: commissionInvoices.id });
  if (!claimed) return false;
  try {
    await sendCommissionInvoiceEmail({
      to,
      businessName: profile.businessName,
      invoiceNumber: invoice.invoiceNumber,
      periodStart: invoice.periodStart,
      periodEnd: invoice.periodEnd,
      rate: Number(invoice.commissionRate),
      amount: invoice.amount,
      grossSales: invoice.grossSales,
      currency: invoice.currency,
      sales: charges.length,
      dueAt: invoice.dueAt ? ymd(invoice.dueAt) : null,
    });
    return true;
  } catch (err) {
    console.error("Commission invoice email failed (will retry):", err);
    await db.update(commissionInvoices).set({ emailedAt: null }).where(eq(commissionInvoices.id, invoiceId));
    return false;
  }
}

/**
 * Adds the platform commission for one succeeded ticket sale that the business collected.
 * Idempotent: commission_charges.payment_id is unique, so a retry or a double webhook cannot bill twice.
 */
export async function recordCommissionForPayment(paymentId: number) {
  await ensureOperationalSchema();
  const [payment] = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  if (!payment || payment.status !== "succeeded") return null;
  const meta = (payment.metadata ?? {}) as Record<string, unknown>;
  if (meta.collection !== "business") return null; // platform-collected sales are split at payout time
  if (meta.paymentType === "commission-invoice" || meta.paymentType === "publishing-fee") return null;

  const intent = readIntent(payment.metadata);
  const rawIntent = (meta.intent ?? {}) as Record<string, unknown>;
  const parcelIntent = meta.paymentType === "parcel-shipment" || rawIntent.kind === "parcel-shipment";
  const flightIntent = meta.paymentType === "flight-booking" || rawIntent.kind === "flight-booking";
  const [profile] = await db
    .select()
    .from(businessProfiles)
    .where(eq(businessProfiles.id, payment.businessProfileId))
    .limit(1);
  if (!profile) return null;

  // A rate set on the business wins. Otherwise use the parcel/flight rate, event tier, or platform default.
  let rate = profile.commissionRate ? Number(profile.commissionRate) : null;
  let tier: EventTier | null = null;
  if (rate === null && parcelIntent) {
    rate = platformParcelCommissionPercent();
  } else if (rate === null && flightIntent) {
    rate = platformFlightCommissionPercent();
  } else if (rate === null && intent) {
    const [event] = await db.select({ tier: events.tier }).from(events).where(eq(events.id, intent.eventId)).limit(1);
    tier = event && isEventTier(event.tier) ? event.tier : "standard";
    rate = commissionRatePercent(tier);
  }
  if (rate === null) rate = platformCommissionPercent();

  const amount = Math.min(payment.amount, Math.round((payment.amount * rate) / 100));
  const flightPassengers = Array.isArray(rawIntent.passengers) ? rawIntent.passengers.length : 1;
  const description = parcelIntent
    ? `Parcel shipment ${String(rawIntent.serviceName ?? "courier service")} - ${String((rawIntent.shipment && (rawIntent.shipment as Record<string, unknown>).origin) ?? "")} to ${String((rawIntent.shipment && (rawIntent.shipment as Record<string, unknown>).destination) ?? "")}`
    : flightIntent
      ? `Flight ${String(rawIntent.flightNumber ?? "booking")} ${String(rawIntent.originCode ?? "")} to ${String(rawIntent.destinationCode ?? "")} - ${String(rawIntent.cabinClass ?? "")} x ${flightPassengers}`
      : intent
        ? `${intent.quantity} x ${intent.ticketName} - ${intent.eventTitle}`
        : "Ticket sale";

  await db
    .insert(commissionCharges)
    .values({
      businessProfileId: payment.businessProfileId,
      paymentId: payment.id,
      grossAmount: payment.amount,
      rate: rate.toFixed(2),
      amount,
      currency: payment.currency,
      description: description.slice(0, 255),
    })
    .onConflictDoNothing();

  const [charge] = await db.select().from(commissionCharges).where(eq(commissionCharges.paymentId, payment.id)).limit(1);
  if (!charge || charge.invoiceId) return charge ?? null;

  const invoice = await openInvoiceFor(payment.businessProfileId);
  await db
    .update(commissionCharges)
    .set({ invoiceId: invoice.id })
    .where(eq(commissionCharges.id, charge.id));
  const refreshed = await refreshInvoiceTotals(invoice.id);

  // First sale on an invoice: issue and email it straight away, so the business always knows
  // what it owes us. Later sales update the same invoice and are shown in the app.
  if (refreshed && refreshed.amount > 0 && !refreshed.issuedAt) {
    const [sent] = await db
      .update(commissionInvoices)
      .set({
        status: "sent",
        issuedAt: new Date(),
        dueAt: refreshed.dueAt ?? new Date(Date.now() + DUE_DAYS * 24 * 3600_000),
        updatedAt: new Date(),
      })
      .where(eq(commissionInvoices.id, refreshed.id))
      .returning();
    if (sent) await emailInvoice(sent.id);
  }
  return refreshed ?? invoice;
}

/** Issues the current open invoice: finalises the total, marks it sent and emails it to the business. */
export async function issueCommissionInvoice(businessProfileId: number) {
  await ensureOperationalSchema();
  const invoice = await openInvoiceFor(businessProfileId);
  const refreshed = (await refreshInvoiceTotals(invoice.id)) ?? invoice;
  const [sent] = await db
    .update(commissionInvoices)
    .set({ status: "sent", issuedAt: new Date(), dueAt: refreshed.dueAt ?? new Date(Date.now() + DUE_DAYS * 24 * 3600_000), updatedAt: new Date() })
    .where(eq(commissionInvoices.id, invoice.id))
    .returning();
  if (!sent || sent.amount <= 0) return sent ?? refreshed;
  await emailInvoice(sent.id);
  const [after] = await db.select().from(commissionInvoices).where(eq(commissionInvoices.id, sent.id)).limit(1);
  return after ?? sent;
}

export async function markCommissionInvoicePaid(invoiceId: number, paymentId: number) {
  await ensureOperationalSchema();
  const [updated] = await db
    .update(commissionInvoices)
    .set({ status: "paid", paidAt: new Date(), paymentId, updatedAt: new Date() })
    .where(eq(commissionInvoices.id, invoiceId))
    .returning();
  return updated ?? null;
}

/** Invoice rows for one business, newest first, with their sales lines. */
export async function listCommissionInvoices(businessProfileId: number) {
  await ensureOperationalSchema();
  const invoices = await db
    .select()
    .from(commissionInvoices)
    .where(eq(commissionInvoices.businessProfileId, businessProfileId))
    .orderBy(desc(commissionInvoices.createdAt))
    .limit(60);
  const charges = invoices.length
    ? await db
        .select()
        .from(commissionCharges)
        .where(eq(commissionCharges.businessProfileId, businessProfileId))
        .orderBy(desc(commissionCharges.createdAt))
        .limit(500)
    : [];
  const totalOwed = invoices
    .filter((invoice) => invoice.status === "open" || invoice.status === "sent")
    .reduce((n, invoice) => n + invoice.amount, 0);
  return {
    invoices: invoices.map((invoice) => ({
      ...invoice,
      lines: charges.filter((charge) => charge.invoiceId === invoice.id),
    })),
    totalOwed,
    paidTotal: invoices.filter((invoice) => invoice.status === "paid").reduce((n, invoice) => n + invoice.amount, 0),
    currency: invoices[0]?.currency ?? "MWK",
  };
}

/** The business's current commission rate, tier rule and what is still owed. */
export async function commissionSummary(businessProfileId: number) {
  const [profile] = await db
    .select({ commissionRate: businessProfiles.commissionRate })
    .from(businessProfiles)
    .where(eq(businessProfiles.id, businessProfileId))
    .limit(1);
  const { totalOwed, currency } = await listCommissionInvoices(businessProfileId);
  const ownRate = profile?.commissionRate ? Number(profile.commissionRate) : null;
  return {
    rate: ownRate ?? platformCommissionPercent(),
    rateSource: ownRate === null ? "platform" : "business",
    totalOwed,
    currency,
    dueDays: DUE_DAYS,
  };
}
