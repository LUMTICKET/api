import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { events, payments } from "@/drizzle/schema";
import { getCurrentUser } from "@/lib/auth-kyb";
import { publishingFeeMwk } from "@/lib/fees";
import { getManagedProfile } from "@/lib/ownership";
import { publishBlockers } from "@/lib/publish-readiness";
import {
  normalizeMsisdn,
  PAYMENT_PROVIDER,
  PaychanguError,
  loadedKeyDescription,
  paychanguConfigStatus,
  paychanguErrorDetail,
  paychanguSetupHint,
  settlePaychanguPayment,
  startPaychanguPayment,
} from "@/lib/paychangu";

const methods = ["tnm", "airtel"] as const;
type Method = (typeof methods)[number];

/**
 * POST /api/payments/paychangu — a business owner pays the listing publishing fee.
 * Body: { businessProfileId, method: tnm|airtel, phone, description? }
 * Direct charge only: PayChangu sends a push payment (PIN prompt) to the phone.
 * No hosted checkout page.
 * The amount is always the server-side publishing fee. The payment only becomes "succeeded" once
 * the server has verified it with PayChangu (webhook or the GET poll below).
 */
export async function POST(req: NextRequest) {
  try {
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json().catch(() => null);
    const businessProfileId = Number(body?.businessProfileId);
    const method = (body?.method ?? "tnm") as Method;
    const currency = body?.currency ?? "MWK";
    const amount = publishingFeeMwk();

    if (!Number.isInteger(businessProfileId) || businessProfileId <= 0) {
      return NextResponse.json({ error: "businessProfileId is required" }, { status: 400 });
    }
    if (!methods.includes(method)) return NextResponse.json({ error: "method must be tnm or airtel" }, { status: 400 });
    if (String(currency).toUpperCase() !== "MWK") return NextResponse.json({ error: "Only MWK is supported" }, { status: 400 });

    // The phone number is required: PayChangu sends the push payment to it.
    const phone = normalizeMsisdn(body?.phone);
    if (!phone) {
      return NextResponse.json({ error: "Enter a valid Malawian mobile money number, e.g. 0999 123 456" }, { status: 400 });
    }

    const profile = await getManagedProfile(businessProfileId, user.ownerId);
    if (!profile) return NextResponse.json({ error: "You need to be the owner or an admin of this business to pay the publishing fee." }, { status: 403 });

    const blockers = await publishBlockers(profile);
    if (blockers.length) return NextResponse.json({ error: blockers.join(" "), issues: blockers }, { status: 403 });

    const reference = `LT${crypto.randomBytes(8).toString("hex").toUpperCase()}`; // 18 chars, unique per payment
    const narrative = String(body?.description ?? "Event publishing fee").slice(0, 100);

    // Never charge twice: hand back an unused paid fee, or a prompt still waiting on the phone.
    const findOpenFee = async (tx: Pick<typeof db, "select">) =>
      (await tx.select().from(payments).where(and(
        eq(payments.businessProfileId, profile.id),
        eq(payments.provider, PAYMENT_PROVIDER),
        sql`${payments.metadata}->>'paymentType' = 'publishing-fee'`,
        sql`NOT (${payments.metadata} ?| array['service','usedFor','usedForEventId','usedForScheduleId','reversed'])`,
        sql`NOT EXISTS (SELECT 1 FROM events WHERE events.payment_id = ${payments.id})`,
        sql`((${payments.status} = 'succeeded' AND ${payments.amount} >= ${amount}) OR (${payments.status} = 'pending' AND ${payments.createdAt} > now() - interval '15 minutes'))`,
      )).orderBy(desc(payments.id)).limit(1))[0];

    const earlier = await findOpenFee(db);
    if (earlier?.status === "pending") await settlePaychanguPayment(earlier.id);

    // The lock makes two quick taps (or two team members) share one charge.
    const { payment, reused } = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(727001, ${profile.id})`);
      const open = await findOpenFee(tx);
      if (open) return { payment: open, reused: true };
      const [created] = await tx
        .insert(payments)
        .values({
          businessProfileId: profile.id,
          userId: user.id,
          provider: PAYMENT_PROVIDER,
          method,
          amount,
          currency: "MWK",
          status: "pending",
          reference,
          metadata: { paymentType: "publishing-fee", collection: "platform" },
        })
        .returning();
      return { payment: created, reused: false };
    });
    if (reused) return NextResponse.json({ ...payment, flow: "mobile-money", reused: true });

    try {
      const r = await startPaychanguPayment({
        paymentId: payment.id,
        reference,
        method,
        phone,
        amount,
        title: "Event publishing fee",
        audience: "business",
        baseMetadata: { paymentType: "publishing-fee", collection: "platform" },
        description: narrative,
        email: user.email,
        name: user.name,
      });
      return NextResponse.json({ ...payment, flow: r.flow ?? "mobile-money" }, { status: 201 });
    } catch (err) {
      await db
        .update(payments)
        .set({ status: "failed", metadata: { paymentType: "publishing-fee", collection: "platform", initiationError: err instanceof PaychanguError ? err.body : String(err) }, updatedAt: new Date() })
        .where(eq(payments.id, payment.id));
      if (err instanceof PaychanguError) {
        // Safe setup hints (never the key itself) so a rejection is easy to diagnose in the Vercel logs.
        console.error("PayChangu rejected payment initiation:", err.status, err.body, {
          keyMode: paychanguConfigStatus().mode,
          keyPrefix: paychanguConfigStatus().keyPrefix,
          keyWasCleaned: paychanguConfigStatus().keyWasCleaned,
        });
        const hint = paychanguSetupHint(err.status, paychanguErrorDetail(err.body));
        return NextResponse.json(
          {
            // A key problem also says what the server actually loaded (start and length only),
            // so a partial copy is easy to spot.
            error: err.status === 401 || err.status === 403 ? `${hint} ${loadedKeyDescription()}` : hint,
            paymentId: payment.id,
            providerStatus: err.status,
          },
          { status: err.status >= 400 && err.status < 500 ? 400 : 502 },
        );
      }
      const missingEnv = err instanceof Error && err.message.startsWith("Missing env var");
      console.error("PayChangu initiation error:", err);
      return NextResponse.json(
        {
          error: missingEnv
            ? `${err instanceof Error ? err.message : "Missing setting"}. Add it to the API .env and restart the API.`
            : "Could not start the payment. Please try again.",
          paymentId: payment.id,
        },
        { status: 502 },
      );
    }
  } catch (error) {
    console.error("Create payment error:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

// GET /api/payments/paychangu?businessProfileId=  (list)  or  &paymentId= (poll one)
export async function GET(req: NextRequest) {
  try {
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const params = new URL(req.url).searchParams;
    const businessProfileId = Number(params.get("businessProfileId"));
    if (!businessProfileId) return NextResponse.json({ error: "businessProfileId is required" }, { status: 400 });

    const profile = await getManagedProfile(businessProfileId, user.ownerId);
    if (!profile) return NextResponse.json({ error: "You need to be the owner or an admin of this business to view its payments." }, { status: 403 });

    const paymentId = Number(params.get("paymentId"));
    if (paymentId) {
      let [one] = await db
        .select()
        .from(payments)
        .where(and(eq(payments.id, paymentId), eq(payments.businessProfileId, businessProfileId)))
        .limit(1);
      // Ask PayChangu itself so a missed webhook can't leave the payer stuck on "pending".
      if (one && one.provider === PAYMENT_PROVIDER && one.status === "pending") {
        await settlePaychanguPayment(one.id);
        [one] = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
      }
      return one ? NextResponse.json(one) : NextResponse.json({ error: "Payment not found" }, { status: 404 });
    }
    const [paymentRows, publishedEvents] = await Promise.all([
      db.select().from(payments).where(eq(payments.businessProfileId, businessProfileId)),
      db.select({ paymentId: events.paymentId }).from(events).where(eq(events.businessProfileId, businessProfileId)),
    ]);
    // Classify payments at the API boundary. Ticket purchases carry a purchase intent;
    // publishing fees are explicitly tagged, while older fee payments are identified
    // by the event they paid to publish. This keeps legacy records out of ticket sales.
    const publishingPaymentIds = new Set(
      publishedEvents.map((event) => event.paymentId).filter((id): id is number => id !== null),
    );
    return NextResponse.json(paymentRows.map((payment) => {
      const metadata = (payment.metadata ?? {}) as Record<string, unknown>;
      const intent = metadata.intent && typeof metadata.intent === "object"
        ? metadata.intent as Record<string, unknown>
        : null;
      const paymentType =
        intent?.kind === "ticket-purchase" || metadata.paymentType === "ticket-purchase"
          ? "ticket-purchase"
          : metadata.paymentType === "parcel-shipment" || intent?.kind === "parcel-shipment"
            ? "parcel-shipment"
            : metadata.paymentType === "publishing-fee" || publishingPaymentIds.has(payment.id) ||
                (!intent && payment.amount >= publishingFeeMwk())
              ? "publishing-fee"
              : "other";
      return { ...payment, paymentType };
    }));
  } catch (error) {
    console.error("List payments error:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
