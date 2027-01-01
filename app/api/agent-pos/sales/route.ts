import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { events, payments, ticketTypes } from "@/drizzle/schema";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getCurrentAgent, getAgentBalance } from "@/lib/agent-pos";
import { resolveMerchantAccount, SELLER_PAYMENT_NOT_SET } from "@/lib/merchant";
import { normalizeMsisdn, PAYMENT_PROVIDER, PaychanguError, paychanguErrorDetail, startPaychanguPayment } from "@/lib/paychangu";
import { getSeatState, parseSeatLabels } from "@/lib/bus-seats";
import { ticketSaleBlock } from "@/lib/event-tickets";
import type { BusPurchaseIntent, PurchaseIntent } from "@/lib/purchase";
import { busRoutes, businessProfiles, parcelServices, schedules } from "@/drizzle/schema";
import { sellerIsAllowed } from "@/lib/publish-readiness";
import { ParcelError, parcelServiceHasCapacity, prepareParcelShipment, type ParcelShipmentIntent } from "@/lib/parcels";

const methods = ["tnm", "airtel"] as const;
const MAX_QTY = 10;

/** GET is defined below in the same file. */
export const dynamic = "force-dynamic";

/**
 * GET /api/agent-pos/sales — recent sales made by the signed-in agent.
 * Each row is one booking with its payment status and method.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const result = await getCurrentAgent(req);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

    const rows = await db.execute<{
      id: number;
      reference: string;
      kind: string;
      title: string;
      detail: string | null;
      amount: number;
      currency: string;
      status: string;
      scheduled_for: string | Date;
      created_at: string | Date;
      payment_id: number | null;
      payment_status: string | null;
      payment_method: string | null;
      payment_ref: string | null;
    }>(sql`
      SELECT b."id", b."reference", b."kind", b."title", b."detail", b."amount", b."currency",
        b."status", b."scheduled_for", b."created_at",
        p."id" AS payment_id, p."status" AS payment_status, p."method" AS payment_method,
        p."reference" AS payment_ref
      FROM "bookings" b
      LEFT JOIN "parcels" pc ON b."kind" = 'parcel' AND ('PARCEL-' || pc."reference") = b."reference"
      LEFT JOIN "payments" p ON p."id" = COALESCE(b."payment_id", pc."payment_id")
      WHERE b."user_id" = ${result.actor.user.id} AND b."kind" IN ('bus', 'event', 'parcel')
      ORDER BY b."created_at" DESC
      LIMIT 100
    `);

    return NextResponse.json({
      sales: rows.map((r) => ({
        id: r.id,
        reference: r.reference,
        kind: r.kind,
        title: r.title,
        detail: r.detail ?? "",
        amount: r.amount,
        currency: r.currency,
        status: r.status,
        scheduledFor: r.scheduled_for,
        createdAt: r.created_at,
        paymentId: r.payment_id,
        paymentStatus: r.payment_status ?? "paid",
        paymentMethod: r.payment_method ?? "",
        paymentReference: r.payment_ref ?? "",
      })),
    });
  } catch (err) {
    console.error("Agent POS sales list error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * POST /api/agent-pos/sales — an agent sells tickets at the counter.
 * The payment flow is the same as the customer website: PayChangu sends a mobile-money
 * prompt (PIN) to the payer's phone; the ticket is issued only after PayChangu confirms.
 * The payer is the signed-in agent: the agent's own registered number is charged, so no
 * phone number is typed at the counter. The money goes to the business owner's merchant account.
 * The sale amount must fit the agent's balance (recorded funds minus sales).
 *
 * Body (bus):   { kind: "bus", scheduleId, seats: ["1","2"], passengerName, method?: tnm|airtel }
 * Body (event): { kind: "event", ticketTypeId, quantity, passengerName, method?: tnm|airtel }
 * Body (parcel): { kind: "parcel", serviceId, senderName, senderPhone, recipientName, recipientPhone,
 *                 origin, destination, deliveryAddress, category, weightKg, declaredValue?, pickupType?,
 *                 pickupAddress?, distanceKm?, addHandling?, insured?, itemDescription?, method? }
 *   Same parcel flow as the customer website: the server checks capacity and quotes the price,
 *   charges PayChangu into the operator's merchant account, and creates the shipment after payment.
 *   The POS prints the parcel ticket (tracking reference + QR).
 * Returns the pending payment; poll GET /api/agent-pos/sales/:paymentId.
 */
export async function POST(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const who = await getCurrentAgent(req);
    if (!who.ok) return NextResponse.json({ error: who.error }, { status: who.status });
    const { user, agent, channel } = who.actor;

    const body = await req.json().catch(() => null);
    const kind = String(body?.kind ?? "").trim();
    const passengerName = String(body?.passengerName ?? body?.senderName ?? "").trim().slice(0, 200);
    // The payer is the signed-in agent: use the agent's registered number, never a typed one.
    const phone = normalizeMsisdn(agent.phone);
    const method = methods.includes(body?.method)
      ? (body.method as "tnm" | "airtel")
      : phone && /^0(98|99)/.test(phone)
        ? "airtel"
        : "tnm";

    if (kind !== "parcel" && !passengerName) {
      return NextResponse.json({ error: "Enter the passenger or customer name" }, { status: 400 });
    }
    if (!phone) {
      return NextResponse.json(
        { error: "Your agent account has no mobile money number. Ask Lumticket support to add your number." },
        { status: 400 },
      );
    }

    // The sale must fit the agent's balance (recorded funds minus sales).
    const fmtMwk = (n: number) => `MWK ${Math.round(n).toLocaleString("en-US")}`;
    const balanceBlock = async (amount: number): Promise<string | null> => {
      const b = await getAgentBalance(agent.id);
      if (amount > b.balance) {
        return `Not enough balance for this sale. Your balance is ${fmtMwk(b.balance)} and this sale is ${fmtMwk(amount)}. Ask admin to record funds for your number.`;
      }
      return null;
    };
    const agentMeta = {
      agentPos: { agentId: agent.id, agentEmail: agent.email, channelId: channel?.id ?? agent.channelId ?? null, channelName: channel?.name ?? null },
      passengerName,
      buyerName: passengerName,
      buyerPhone: typeof body?.customerPhone === "string" ? body.customerPhone.trim() : undefined,
    };

    if (kind === "bus") {
      const scheduleId = Number(body?.scheduleId);
      if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
        return NextResponse.json({ error: "scheduleId is required" }, { status: 400 });
      }
      const [row] = await db
        .select({ schedule: schedules, route: busRoutes, operator: businessProfiles.businessName })
        .from(schedules)
        .innerJoin(busRoutes, eq(schedules.routeId, busRoutes.id))
        .innerJoin(businessProfiles, eq(busRoutes.businessProfileId, businessProfiles.id))
        .where(eq(schedules.id, scheduleId))
        .limit(1);
      if (!row || !row.route.isPublished || row.schedule.status !== "published" || row.schedule.departureAt <= new Date() || !(await sellerIsAllowed(row.route.businessProfileId))) {
        return NextResponse.json({ error: "This departure is no longer on sale" }, { status: 404 });
      }
      if (row.route.currency.toUpperCase() !== "MWK") return NextResponse.json({ error: "Only MWK is supported" }, { status: 400 });

      const seats = parseSeatLabels(body?.seats, row.schedule.seatsTotal);
      if (!seats) return NextResponse.json({ error: "Choose between 1 and 6 valid seats" }, { status: 400 });

      const { sold, held } = await getSeatState(scheduleId);
      const clash = seats.filter((s) => sold.has(s) || held.has(s));
      if (clash.length) {
        return NextResponse.json(
          { error: `Seat ${clash.join(", ")} ${clash.length > 1 ? "were" : "was"} just taken. Please pick another.`, taken: clash },
          { status: 409 },
        );
      }
      if (row.schedule.seatsSold + held.size + seats.length > row.schedule.seatsTotal) {
        return NextResponse.json({ error: "Not enough seats left on this departure" }, { status: 409 });
      }

      const fare = row.route.fromPrice ?? 0;
      const amount = fare * seats.length;
      if (!Number.isInteger(amount) || amount <= 0) return NextResponse.json({ error: "This trip cannot be sold" }, { status: 400 });
      const short = await balanceBlock(amount);
      if (short) return NextResponse.json({ error: short }, { status: 400 });

      const routeTitle = `${row.route.origin} → ${row.route.destination}`;
      const intent: BusPurchaseIntent = {
        kind: "bus-purchase",
        scheduleId,
        routeId: row.route.id,
        seats,
        routeTitle,
        operator: row.operator,
      };
      const reference = `LT${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
      const narrative = `Seat ${seats.join(", ")} - ${routeTitle}`.slice(0, 100);
      const merchant = await resolveMerchantAccount(row.schedule.businessProfileId);
      if (merchant.mode !== "business" || !merchant.secretKey) {
        return NextResponse.json({ error: SELLER_PAYMENT_NOT_SET }, { status: 400 });
      }
      const collection = merchant.mode;

      const [payment] = await db
        .insert(payments)
        .values({
          businessProfileId: row.schedule.businessProfileId,
          userId: user.id,
          provider: PAYMENT_PROVIDER,
          method,
          amount,
          currency: "MWK",
          status: "pending",
          reference,
          metadata: { intent, collection, ...agentMeta },
        })
        .returning();

      try {
        const r = await startPaychanguPayment({
          paymentId: payment.id,
          reference,
          method,
          phone,
          amount,
          title: routeTitle,
          description: narrative,
          email: agent.email,
          name: agent.name,
          baseMetadata: { intent, collection, ...agentMeta },
          audience: "buyer",
          secretKey: merchant.mode === "business" ? merchant.secretKey : null,
        });
        return NextResponse.json(
          { paymentId: payment.id, provider: PAYMENT_PROVIDER, status: "pending", amount, currency: "MWK", seats, ...(r.flow ? { flow: r.flow } : {}) },
          { status: 201 },
        );
      } catch (err) {
        await db
          .update(payments)
          .set({ status: "failed", metadata: { intent, ...agentMeta, initiationError: err instanceof PaychanguError ? err.body : String(err) }, updatedAt: new Date() })
          .where(eq(payments.id, payment.id));
        if (err instanceof PaychanguError) {
          console.error("PayChangu rejected agent bus payment:", err.status, err.body);
          return NextResponse.json(
            { error: paychanguErrorDetail(err.body) ?? "PayChangu could not start the payment", paymentId: payment.id, providerStatus: err.status },
            { status: err.status >= 400 && err.status < 500 ? 400 : 502 },
          );
        }
        console.error("Agent bus checkout initiation error:", err);
        return NextResponse.json({ error: "Could not start the payment. Please try again.", paymentId: payment.id }, { status: 502 });
      }
    }

    if (kind === "event") {
      const ticketTypeId = Number(body?.ticketTypeId);
      const quantity = Number(body?.quantity ?? 1);
      if (!Number.isInteger(ticketTypeId) || ticketTypeId <= 0) return NextResponse.json({ error: "ticketTypeId is required" }, { status: 400 });
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) {
        return NextResponse.json({ error: `quantity must be between 1 and ${MAX_QTY}` }, { status: 400 });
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
      if (row.ticket.currency.toUpperCase() !== "MWK") return NextResponse.json({ error: "Only MWK is supported" }, { status: 400 });
      if (row.ticket.remaining < quantity) {
        return NextResponse.json({ error: row.ticket.remaining === 0 ? "Sold out" : `Only ${row.ticket.remaining} left` }, { status: 409 });
      }
      const amount = row.ticket.price * quantity;
      if (!Number.isInteger(amount) || amount <= 0) return NextResponse.json({ error: "This ticket cannot be sold" }, { status: 400 });
      const short = await balanceBlock(amount);
      if (short) return NextResponse.json({ error: short }, { status: 400 });

      const intent: PurchaseIntent = {
        kind: "ticket-purchase",
        ticketTypeId: row.ticket.id,
        eventId: row.event.id,
        quantity,
        ticketName: row.ticket.name,
        eventTitle: row.event.title,
      };
      const reference = `LT${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
      const narrative = `${quantity} x ${row.ticket.name} - ${row.event.title}`.slice(0, 100);
      const merchant = await resolveMerchantAccount(row.event.businessProfileId);
      if (merchant.mode !== "business" || !merchant.secretKey) {
        return NextResponse.json({ error: SELLER_PAYMENT_NOT_SET }, { status: 400 });
      }
      const collection = merchant.mode;

      const [payment] = await db
        .insert(payments)
        .values({
          businessProfileId: row.event.businessProfileId,
          userId: user.id,
          provider: PAYMENT_PROVIDER,
          method,
          amount,
          currency: "MWK",
          status: "pending",
          reference,
          metadata: { paymentType: "ticket-purchase", intent, collection, ...agentMeta },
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
          email: agent.email,
          name: agent.name,
          baseMetadata: { paymentType: "ticket-purchase", intent, collection, ...agentMeta },
          audience: "buyer",
          secretKey: merchant.mode === "business" ? merchant.secretKey : null,
        });
        return NextResponse.json(
          { paymentId: payment.id, provider: PAYMENT_PROVIDER, status: "pending", amount, currency: "MWK", quantity, ...(r.flow ? { flow: r.flow } : {}) },
          { status: 201 },
        );
      } catch (err) {
        await db
          .update(payments)
          .set({ status: "failed", metadata: { paymentType: "ticket-purchase", intent, ...agentMeta, initiationError: err instanceof PaychanguError ? err.body : String(err) }, updatedAt: new Date() })
          .where(eq(payments.id, payment.id));
        if (err instanceof PaychanguError) {
          console.error("PayChangu rejected agent event payment:", err.status, err.body);
          return NextResponse.json(
            { error: paychanguErrorDetail(err.body) ?? "PayChangu could not start the payment", paymentId: payment.id, providerStatus: err.status },
            { status: err.status >= 400 && err.status < 500 ? 400 : 502 },
          );
        }
        console.error("Agent event checkout initiation error:", err);
        return NextResponse.json({ error: "Could not start the payment. Please try again.", paymentId: payment.id }, { status: 502 });
      }
    }

    if (kind === "parcel") {
      const serviceId = Number(body?.serviceId);
      if (!Number.isInteger(serviceId) || serviceId <= 0) {
        return NextResponse.json({ error: "serviceId is required" }, { status: 400 });
      }
      const [service] = await db.select().from(parcelServices).where(eq(parcelServices.id, serviceId)).limit(1);
      if (!service || service.status !== "published") {
        return NextResponse.json({ error: "This parcel service is not available right now" }, { status: 404 });
      }
      if (service.currency.toUpperCase() !== "MWK") {
        return NextResponse.json({ error: "Only MWK parcel services can be paid right now" }, { status: 400 });
      }
      if (!(await parcelServiceHasCapacity(service))) {
        return NextResponse.json({ error: "This service has reached its capacity for today" }, { status: 409 });
      }

      let prepared;
      try {
        prepared = prepareParcelShipment(service, body);
      } catch (err) {
        if (err instanceof ParcelError) return NextResponse.json({ error: err.message }, { status: err.status });
        throw err;
      }
      const { shipment, quote } = prepared;

      const short = await balanceBlock(quote.total);
      if (short) return NextResponse.json({ error: short }, { status: 400 });

      const merchant = await resolveMerchantAccount(service.businessProfileId);
      if (merchant.mode !== "business" || !merchant.secretKey) {
        return NextResponse.json({ error: SELLER_PAYMENT_NOT_SET }, { status: 400 });
      }

      const intent: ParcelShipmentIntent = {
        kind: "parcel-shipment",
        serviceId: service.id,
        businessProfileId: service.businessProfileId,
        serviceName: service.name,
        shipment,
        quote,
      };
      const reference = `LT${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
      const narrative = `${service.name}: ${shipment.origin} to ${shipment.destination}`.slice(0, 100);
      const parcelMeta = {
        agentPos: { agentId: agent.id, agentEmail: agent.email, channelId: channel?.id ?? agent.channelId ?? null, channelName: channel?.name ?? null },
        passengerName: shipment.senderName,
        buyerName: shipment.senderName,
        buyerPhone: shipment.senderPhone,
        recipientName: shipment.recipientName,
        recipientPhone: shipment.recipientPhone,
      };
      const metadata = {
        paymentType: "parcel-shipment",
        intent,
        collection: "business" as const,
        buyerEmail: agent.email,
        ...parcelMeta,
      };

      const [payment] = await db
        .insert(payments)
        .values({
          businessProfileId: service.businessProfileId,
          userId: user.id,
          provider: PAYMENT_PROVIDER,
          method,
          amount: quote.total,
          currency: "MWK",
          status: "pending",
          reference,
          metadata,
        })
        .returning();

      try {
        const r = await startPaychanguPayment({
          paymentId: payment.id,
          reference,
          method,
          phone,
          amount: quote.total,
          title: `${service.name} parcel`.slice(0, 60),
          description: narrative,
          email: agent.email,
          name: agent.name,
          baseMetadata: metadata,
          audience: "buyer",
          secretKey: merchant.secretKey,
        });
        return NextResponse.json(
          {
            paymentId: payment.id,
            provider: PAYMENT_PROVIDER,
            status: "pending",
            amount: quote.total,
            currency: "MWK",
            quote,
            serviceName: service.name,
            ...(r.flow ? { flow: r.flow } : {}),
          },
          { status: 201 },
        );
      } catch (err) {
        await db
          .update(payments)
          .set({ status: "failed", metadata: { ...metadata, initiationError: err instanceof PaychanguError ? err.body : String(err) }, updatedAt: new Date() })
          .where(eq(payments.id, payment.id));
        if (err instanceof PaychanguError) {
          console.error("PayChangu rejected agent parcel payment:", err.status, err.body);
          return NextResponse.json(
            { error: paychanguErrorDetail(err.body) ?? "PayChangu could not start the payment", paymentId: payment.id, providerStatus: err.status },
            { status: err.status >= 400 && err.status < 500 ? 400 : 502 },
          );
        }
        console.error("Agent parcel checkout initiation error:", err);
        return NextResponse.json({ error: "Could not start the payment. Please try again.", paymentId: payment.id }, { status: 502 });
      }
    }

    return NextResponse.json({ error: "kind must be bus, event or parcel" }, { status: 400 });
  } catch (err) {
    console.error("Agent POS sale error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
