import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { commissionInvoices, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getProfileByUserId } from "@/lib/ownership";
import { normalizeMsisdn, PAYMENT_PROVIDER, PaychanguError, paychanguErrorDetail, settlePaychanguPayment, startPaychanguPayment } from "@/lib/paychangu";

const methods = ["tnm", "airtel"] as const;
type Method = (typeof methods)[number];

/**
 * POST /api/finance/commission-invoices/:id/pay
 * Body: { method: tnm|airtel, phone }
 *
 * Pays a commission invoice to the PLATFORM merchant account (.env key). Direct charge only:
 * the payer gets a push payment (PIN prompt) on the phone. No hosted checkout page.
 * The invoice is marked paid only after PayChangu confirms the payment (webhook or poll).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const invoiceId = Number((await params).id);
    if (!Number.isInteger(invoiceId) || invoiceId <= 0) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });

    const [invoice] = await db
      .select()
      .from(commissionInvoices)
      .where(and(eq(commissionInvoices.id, invoiceId), eq(commissionInvoices.businessProfileId, profile.id)))
      .limit(1);
    if (!invoice) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
    if (invoice.status === "paid") return NextResponse.json({ error: "This invoice is already paid." }, { status: 409 });
    if (invoice.amount <= 0) return NextResponse.json({ error: "This invoice has no amount to pay yet." }, { status: 400 });

    const body = await req.json().catch(() => null);
    const method = (body?.method ?? "tnm") as Method;
    if (!methods.includes(method)) return NextResponse.json({ error: "method must be tnm or airtel" }, { status: 400 });
    const phone = normalizeMsisdn(body?.phone);
    if (!phone) {
      return NextResponse.json({ error: "Enter a valid Malawian mobile money number, e.g. 0999 123 456" }, { status: 400 });
    }

    const reference = `LTC${crypto.randomBytes(7).toString("hex").toUpperCase()}`;
    const meta = { paymentType: "commission-invoice", invoiceId: invoice.id, collection: "platform" };
    const [payment] = await db
      .insert(payments)
      .values({
        businessProfileId: profile.id,
        userId: user.id,
        provider: PAYMENT_PROVIDER,
        method,
        amount: invoice.amount,
        currency: invoice.currency,
        status: "pending",
        reference,
        metadata: meta,
      })
      .returning();

    try {
      const started = await startPaychanguPayment({
        paymentId: payment.id,
        reference,
        method,
        phone,
        amount: invoice.amount,
        title: "Lumticket commission",
        description: `Commission invoice ${invoice.invoiceNumber}`,
        email: user.email,
        name: user.name ?? profile.businessName,
        baseMetadata: meta,
        audience: "business",
      });
      return NextResponse.json(
        {
          ...payment,
          flow: started.flow ?? "mobile-money",
          invoiceNumber: invoice.invoiceNumber,
        },
        { status: 201 },
      );
    } catch (err) {
      await db
        .update(payments)
        .set({ status: "failed", metadata: { ...meta, initiationError: err instanceof PaychanguError ? err.body : String(err) }, updatedAt: new Date() })
        .where(eq(payments.id, payment.id));
      if (err instanceof PaychanguError) {
        return NextResponse.json(
          { error: paychanguErrorDetail(err.body) ?? "PayChangu could not start the payment", paymentId: payment.id },
          { status: 400 },
        );
      }
      return NextResponse.json({ error: "Could not start the payment. Please try again.", paymentId: payment.id }, { status: 502 });
    }
  } catch (err) {
    console.error("Pay commission invoice error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** GET /api/finance/commission-invoices/:id/pay?paymentId= — poll the payment and settle the invoice. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const invoiceId = Number((await params).id);
    const paymentId = Number(new URL(req.url).searchParams.get("paymentId"));
    if (!Number.isInteger(invoiceId) || !Number.isInteger(paymentId)) {
      return NextResponse.json({ error: "invoice id and paymentId are required" }, { status: 400 });
    }
    const [payment] = await db
      .select()
      .from(payments)
      .where(and(eq(payments.id, paymentId), eq(payments.businessProfileId, profile.id)))
      .limit(1);
    if (!payment || !(payment.metadata as Record<string, unknown> | null)?.invoiceId) {
      return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    }
    if (payment.status === "pending") await settlePaychanguPayment(payment.id);
    const [after] = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
    const [invoice] = await db.select().from(commissionInvoices).where(eq(commissionInvoices.id, invoiceId)).limit(1);
    return NextResponse.json({ status: after?.status ?? "pending", invoice: invoice ?? null });
  } catch (err) {
    console.error("Poll commission invoice payment error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
