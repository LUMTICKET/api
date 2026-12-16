import { NextRequest, NextResponse } from "next/server";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { confirmEmailCode } from "@/lib/email-verify";
import { rateLimited } from "@/lib/rate-limit";

/**
 * POST /api/checkout/email/confirm (public) — step 2: the buyer types the code from their inbox.
 * Body: { challengeToken, code }
 * -> 200 { email, emailToken, expiresIn }   `emailToken` proves they control `email`; send it to
 *    POST /api/checkout/tickets or /api/checkout/bus. It lasts 30 minutes and can be reused for retries.
 * A code allows 5 wrong tries, then it is dead and the buyer must request a new one.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(`buyer-email-confirm:${ip}`, 30, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts. Please wait a few minutes and try again." }, { status: 429 });
    }
    await ensureOperationalSchema();
    const result = await confirmEmailCode(body?.challengeToken, body?.code);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ email: result.email, emailToken: result.emailToken, expiresIn: result.expiresIn });
  } catch (err) {
    console.error("Buyer email confirmation error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
