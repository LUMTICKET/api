import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { events, payments, ticketTypes } from "@/drizzle/schema";
import { resolveBuyer } from "@/lib/buyer";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { resolveMerchantAccount, SELLER_PAYMENT_NOT_SET } from "@/lib/merchant";
import { normalizeMsisdn, PAYMENT_PROVIDER, PaychanguError, paychanguErrorDetail, startPaychanguPayment } from "@/lib/paychangu";
import type { PurchaseIntent } from "@/lib/purchase";
import { ticketSaleBlock } from "@/lib/event-tickets";
import { sellerIsAllowed } from "@/lib/publish-readiness";

const methods = ["tnm", "airtel"] as const;
const MAX_QTY = 10;

/**
 * POST /api/checkout/tickets — anyone buys tickets for a published event. No account or password: the buyer
 * confirms their email first (POST /api/checkout/email, then /api/checkout/email/confirm) and sends the
 * resulting `emailToken`; the ticket is emailed to that confirmed address. A signed-in customer can send
 * their Bearer token instead.
 * Body: { ticketTypeId, quantity, emailToken, method: tnm|airtel, phone }
 * Without a valid emailToken (or Bearer token) -> 401 { code: "email-not-confirmed" }.
 * An email buyer's response includes `accessToken`, which they send as ?token= when polling /api/checkout/tickets/:paymentId.
 *
 * The SERVER decides the price (ticket type price x quantity) and which business is paid;
 * the client never sends an amount. The booking is created only after the server has verified
 * the payment with PayChangu (webhook or status poll, see lib/paychangu.ts and lib/purchase.ts).
 *
 *  tnm | airtel + phone -> push payment: PIN prompt on the phone (PayChangu direct charge).
 * There is no hosted checkout page.
 */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const body = await req.json().catch(() => null);
    const who = await resolveBuyer(req, body);
    if (!who.ok) return NextResponse.json({ error: who.error, code: who.code }, { status: who.status });
    const buyer = who.buyer;
    const ticketTypeId = Number(body?.ticketTypeId);
    const quantity = Number(body?.quantity ?? 1);
    const method = body?.method ?? "tnm";
    const phone = normalizeMsisdn(body.phone);

    if (!Number.isInteger(ticketTypeId) || ticketTypeId <= 0) {
      return NextResponse.json({ error: "ticketTypeId is required" }, { status: 400 });
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) {
      return NextResponse.json({ error: `quantity must be between 1 and ${MAX_QTY}` }, { status: 400 });
    }
    if (!methods.includes(method)) {
      return NextResponse.json({ error: "method must be tnm or airtel" }, { status: 400 });
    }
    if (!phone) {
      return NextResponse.json({ error: "Enter a valid Malawian mobile money number, e.g. 0999 123 456" }, { status: 400 });
    }

    const [row] = await db
      .select({ ticket: ticketTypes, event: events })
      .from(ticketTypes)
      .innerJoin(events, eq(ticketTypes.eventId, events.id))
      .where(eq(ticketTypes.id, ticketTypeId))
      .limit(1);
    if (!row || row.event.status !== "published" || row.event.salesPaused || row.event.startsAt <= new Date() || !(await sellerIsAllowed(row.event.businessProfileId))) {
      return NextResponse.json({ error: "This ticket is not on sale" }, { status: 404 });
    }
    const saleBlock = ticketSaleBlock(row.ticket, quantity);
    if (saleBlock) return NextResponse.json({ error: saleBlock }, { status: 400 });
    if (row.ticket.currency.toUpperCase() !== "MWK") {
      return NextResponse.json({ error: "Only MWK is supported" }, { status: 400 });
    }
    if (quantity > row.event.maxPerUser) {
      return NextResponse.json({ error: `You can buy at most ${row.event.maxPerUser} tickets for this event` }, { status: 400 });
    }
    if (row.ticket.remaining < quantity) {
      return NextResponse.json(
        { error: row.ticket.remaining === 0 ? "Sold out" : `Only ${row.ticket.remaining} left` },
        { status: 409 },
      );
    }

    const amount = row.ticket.price * quantity;
    if (!Number.isInteger(amount) || amount <= 0) {
      return NextResponse.json({ error: "This ticket cannot be purchased online" }, { status: 400 });
    }

    const intent: PurchaseIntent = {
      kind: "ticket-purchase",
      ticketTypeId: row.ticket.id,
      eventId: row.event.id,
      quantity,
      ticketName: row.ticket.name,
      eventTitle: row.event.title,
    };
    const reference = `LT${crypto.randomBytes(8).toString("hex").toUpperCase()}`; // 18 chars
    const narrative = `${quantity} x ${row.ticket.name} - ${row.event.title}`.slice(0, 100);

    // The seller's own merchant account must receive the money. If the seller has not set their
    // PayChangu secret key in Settings, the sale cannot go through at all: we never collect into the
    // platform account for ticket sales.
    const merchant = await resolveMerchantAccount(row.event.businessProfileId);
    if (merchant.mode !== "business" || !merchant.secretKey) {
      return NextResponse.json({ error: SELLER_PAYMENT_NOT_SET }, { status: 400 });
    }
    const collection = merchant.mode;

    const [payment] = await db
      .insert(payments)
      .values({
        businessProfileId: row.event.businessProfileId,
        userId: buyer.userId,
        provider: PAYMENT_PROVIDER,
        method,
        amount,
        currency: "MWK",
        status: "pending",
        reference,
        metadata: { paymentType: "ticket-purchase", intent, collection, ...buyer.meta },
      })
      .returning();

    try {
      const r = await startPaychanguPayment({
        paymentId: payment.id,
        reference,
        method,
        phone,
        amount,
        title: row.event.title,
        description: narrative,
        email: buyer.email,
        name: buyer.name,
        baseMetadata: { paymentType: "ticket-purchase", intent, collection, ...buyer.meta },
        audience: "buyer",
        secretKey: merchant.mode === "business" ? merchant.secretKey : null,
      });
      return NextResponse.json(
        { paymentId: payment.id, provider: PAYMENT_PROVIDER, status: "pending", amount, currency: "MWK", collection, ...(r.flow ? { flow: r.flow } : {}), ...(!buyer.signedIn ? { accessToken: buyer.meta.accessToken } : {}) },
        { status: 201 },
      );
    } catch (err) {
      await db
        .update(payments)
        .set({ status: "failed", metadata: { intent, ...buyer.meta, initiationError: err instanceof PaychanguError ? err.body : String(err) }, updatedAt: new Date() })
        .where(eq(payments.id, payment.id));
      if (err instanceof PaychanguError) {
        console.error("PayChangu rejected ticket payment:", err.status, err.body);
        return NextResponse.json(
          { error: paychanguErrorDetail(err.body) ?? "PayChangu could not start the payment", paymentId: payment.id, providerStatus: err.status },
          { status: err.status >= 400 && err.status < 500 ? 400 : 502 },
        );
      }
      console.error("Ticket checkout initiation error:", err);
      return NextResponse.json({ error: "Could not start the payment. Please try again.", paymentId: payment.id }, { status: 502 });
    }
  } catch (err) {
    console.error("Ticket checkout error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
