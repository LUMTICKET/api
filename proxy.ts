import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const allowedOrigins = [
  "https://business.lumticket.com",
  "http://localhost:8081",
  "http://localhost:19006",
  "https://lumiticketui.vercel.app",
  "https://luticketnewui.vercel.app",
  "https://lumticket.com",
  "https://www.lumticket.com",
  "https://lumticket.vercel.app",
  // Extra origins without a redeploy of code: ALLOWED_ORIGINS=https://a.com,https://b.vercel.app
  ...(process.env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean),
];

export function proxy(req: NextRequest) {
  const origin = req.headers.get("origin") ?? "";
  const isAllowed =
    allowedOrigins.includes(origin) || origin.startsWith("https://localhost");

  // Preflight
  if (req.method === "OPTIONS") {
    const res = new NextResponse(null, { status: 204 });
    res.headers.set("Access-Control-Allow-Origin", isAllowed ? origin : "*");
    res.headers.set(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, PATCH, OPTIONS"
    );
    res.headers.set(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-Requested-With"
    );
    res.headers.set("Access-Control-Max-Age", "86400");
    res.headers.set("Vary", "Origin");
    return res;
  }

  // Actual request. The header must be on every answer: a preflight that passes
  // and a real request that then fails looks like "Failed to fetch" in the app.
  // Sessions use bearer tokens, not cookies, so "*" is safe for other origins.
  const res = NextResponse.next();
  res.headers.set("Access-Control-Allow-Origin", isAllowed ? origin : "*");
  res.headers.set("Vary", "Origin");
  res.headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Requested-With"
  );
  if (isAllowed) {
    res.headers.set("Access-Control-Allow-Credentials", "true");
  }
  return res;
}

export const config = {
  matcher: "/api/:path*",
};
