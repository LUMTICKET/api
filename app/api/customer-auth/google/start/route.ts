import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";

const webUrl = () => (process.env.CUSTOMER_WEB_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const apiUrl = () => (process.env.API_PUBLIC_URL ?? "https://api.lumticket.com").replace(/\/+$/, "");

/**
 * GET /api/customer-auth/google/start (public)
 * Starts the Google OAuth redirect flow for customer sign-in / sign-up.
 * Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, API_PUBLIC_URL and CUSTOMER_WEB_URL.
 */
export async function GET(req: NextRequest) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId || !process.env.GOOGLE_CLIENT_SECRET) {
    const target = new URL("/signin", webUrl());
    target.searchParams.set("error", "google-not-configured");
    return NextResponse.redirect(target);
  }

  const redirectUri = process.env.GOOGLE_REDIRECT_URI ?? `${apiUrl()}/api/customer-auth/google/callback`;
  const state = crypto.randomBytes(24).toString("hex");
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid email profile");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("prompt", "select_account");

  const response = NextResponse.redirect(authUrl);
  response.cookies.set("lum_google_state", state, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 10 * 60,
  });
  // Keeps `req` used on Next versions that type route handlers strictly.
  void req;
  return response;
}
