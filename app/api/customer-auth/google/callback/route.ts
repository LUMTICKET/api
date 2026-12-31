import { NextRequest, NextResponse } from "next/server";
import { isValidEmail, normalizeEmail } from "@/lib/auth";
import {
  signInCustomerByGoogle,
  startCustomerSession,
  touchCustomerRecord,
} from "@/lib/customer-auth";

const webUrl = () => (process.env.CUSTOMER_WEB_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const apiUrl = () => (process.env.API_PUBLIC_URL ?? "https://api.lumticket.com").replace(/\/+$/, "");

function back(hash: Record<string, string>) {
  const target = new URL("/auth/callback", webUrl());
  const params = new URLSearchParams(hash);
  target.hash = params.toString();
  return NextResponse.redirect(target);
}

interface GoogleTokenPayload {
  aud?: string;
  iss?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  picture?: string;
}

/**
 * GET /api/customer-auth/google/callback (public)
 * Google sends the customer back here. We exchange the code, create or find the
 * customer, then redirect to the website's /auth/callback with the session in
 * the URL fragment (fragments are not sent to servers or logged).
 */
export async function GET(req: NextRequest) {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) return back({ error: "Google sign-in is not configured." });

    const params = req.nextUrl.searchParams;
    if (params.get("error")) return back({ error: "Google sign-in was cancelled." });

    const state = params.get("state") ?? "";
    const expectedState = req.cookies.get("lum_google_state")?.value ?? "";
    if (!state || !expectedState || state !== expectedState) {
      return back({ error: "Google sign-in expired. Please try again." });
    }
    const code = params.get("code") ?? "";
    if (!code) return back({ error: "Google did not return a sign-in code." });

    const redirectUri = process.env.GOOGLE_REDIRECT_URI ?? `${apiUrl()}/api/customer-auth/google/callback`;
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      cache: "no-store",
    });
    if (!tokenResponse.ok) return back({ error: "Google sign-in could not be completed." });
    const tokens = (await tokenResponse.json()) as { id_token?: string };
    if (!tokens.id_token) return back({ error: "Google did not return an identity token." });

    const [, payloadPart] = tokens.id_token.split(".");
    if (!payloadPart) return back({ error: "Google returned an invalid identity token." });
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as GoogleTokenPayload;
    if (payload.aud !== clientId) return back({ error: "Google sign-in audience does not match this app." });
    if (!payload.sub || !isValidEmail(payload.email) || payload.email_verified === false || payload.email_verified === "false") {
      return back({ error: "Google did not provide a verified email address." });
    }

    const { customer } = await signInCustomerByGoogle({
      googleId: payload.sub,
      email: normalizeEmail(payload.email),
      name: payload.name ?? null,
      avatar: payload.picture ?? null,
    });
    if (customer.status === "suspended") return back({ error: "This account is suspended. Contact support." });

    await touchCustomerRecord(customer);
    const session = startCustomerSession(customer);
    return back({
      token: session.token,
      refreshToken: session.refreshToken,
      expiresIn: String(session.expiresIn),
    });
  } catch (err) {
    console.error("Customer Google callback error:", err);
    return back({ error: "Google sign-in failed. Please try again." });
  }
}
