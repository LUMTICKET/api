import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth-kyb";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { getProfileByUserId } from "@/lib/ownership";
import { checkSecretKey, normalizeMsisdn } from "@/lib/paychangu";
import {
  clearMerchantSecretKey,
  merchantSettingsView,
  platformAccountName,
  saveMerchantSettings,
} from "@/lib/merchant";
import { commissionSummary } from "@/lib/commission";
import { publishingFeeMwk } from "@/lib/fees";

/**
 * The business's merchant account settings.
 *
 *   GET    /api/business/payment-settings  — what is set up (never the secret key itself)
 *   PUT    /api/business/payment-settings  — save the business's own PayChangu account
 *   DELETE /api/business/payment-settings  — disconnect it (sales go back through the platform)
 *
 * PUT body: { secretKey?, webhookSecret?, accountName?, mobileMoneyName?, mobileMoneyNumber?,
 *             mobileMoneyOperator?: "tnm" | "airtel" }
 * The secret key is checked with PayChangu before it is kept, then encrypted at rest.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const [settings, commission] = await Promise.all([
      merchantSettingsView(profile.id),
      commissionSummary(profile.id),
    ]);
    return NextResponse.json({
      ...settings,
      commission: {
        ...commission,
        howItWorks: "You collect every ticket sale in your own account. Lumticket invoices its commission, and you settle the invoice by mobile money.",
      },
      publishingFee: { amount: publishingFeeMwk(), currency: "MWK", paidTo: platformAccountName() },
      platformAccount: { name: platformAccountName(), role: "publishing fee and commission invoices" },
      businessName: profile.businessName,
    });
  } catch (err) {
    console.error("Get payment settings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });

    const body = await req.json().catch(() => null);
    const secretKey = typeof body?.secretKey === "string" ? body.secretKey.trim() : undefined;
    const webhookSecret = typeof body?.webhookSecret === "string" ? body.webhookSecret.trim() : undefined;
    const accountName = typeof body?.accountName === "string" ? body.accountName.trim().slice(0, 255) : undefined;
    const rawNumber = typeof body?.mobileMoneyNumber === "string" ? body.mobileMoneyNumber.trim() : undefined;
    const operator = body?.mobileMoneyOperator;
    const mobileMoneyNumber = rawNumber ? normalizeMsisdn(rawNumber) : rawNumber === "" ? null : undefined;

    if (rawNumber && !mobileMoneyNumber) {
      return NextResponse.json({ error: "Enter a valid Malawian mobile money number, e.g. 0999 123 456" }, { status: 400 });
    }
    if (operator !== undefined && operator !== null && operator !== "tnm" && operator !== "airtel") {
      return NextResponse.json({ error: "mobileMoneyOperator must be tnm or airtel" }, { status: 400 });
    }
    if (secretKey !== undefined && secretKey !== "" && !/^sec-(test|live)-/i.test(secretKey)) {
      return NextResponse.json(
        { error: "A PayChangu secret key starts with sec-test- or sec-live-. Copy the whole key as PayChangu shows it (capitals are fine)." },
        { status: 400 },
      );
    }

    // Only keep a key that PayChangu accepts, so a typo cannot break ticket sales.
    if (secretKey) {
      try {
        await checkSecretKey(secretKey);
      } catch (err) {
        const message = err instanceof Error ? err.message : "PayChangu did not accept this key.";
        await saveMerchantSettings(profile.id, {
          secretKey: undefined,
          webhookSecret: webhookSecret || undefined,
          accountName: accountName || profile.businessName,
          mobileMoneyNumber: mobileMoneyNumber ?? undefined,
          mobileMoneyOperator: operator ?? undefined,
          status: "invalid",
          lastError: message.slice(0, 500),
          verifiedAt: null,
        });
        return NextResponse.json({ error: `PayChangu did not accept this secret key. ${message}` }, { status: 400 });
      }
    }

    const saved = await saveMerchantSettings(profile.id, {
      ...(secretKey !== undefined ? { secretKey: secretKey || null } : {}),
      ...(webhookSecret !== undefined ? { webhookSecret: webhookSecret || null } : {}),
      ...(accountName !== undefined ? { accountName: accountName || null } : {}),
      ...(mobileMoneyNumber !== undefined ? { mobileMoneyNumber } : {}),
      ...(operator !== undefined ? { mobileMoneyOperator: operator } : {}),
      ...(secretKey
        ? { status: "active" as const, lastError: null, verifiedAt: new Date() }
        : secretKey === ""
          ? { status: "pending" as const, lastError: null, verifiedAt: null }
          : {}),
    });

    const view = await merchantSettingsView(profile.id);
    return NextResponse.json({ ...view, savedAt: saved?.updatedAt ?? new Date() });
  } catch (err) {
    console.error("Save payment settings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = await getCurrentUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const profile = await getProfileByUserId(user.ownerId);
    if (!profile) return NextResponse.json({ error: "Business profile not found" }, { status: 404 });
    await clearMerchantSecretKey(profile.id);
    return NextResponse.json(await merchantSettingsView(profile.id));
  } catch (err) {
    console.error("Disconnect merchant account error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
