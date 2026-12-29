import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { validateSessionToken } from "@/lib/auth";
import { getMemberAccess, memberMay } from "@/lib/team-access";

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

/** Refuses team members anything outside their tabs and level, before any route runs. */
async function teamRefusal(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return null;
  const session = await validateSessionToken(token).catch(() => null);
  if (!session) return null; // the route answers 401
  const access = await getMemberAccess(session.userId);
  if (!access || memberMay(access, req.method, req.nextUrl.pathname)) return null;
  return access.level === "viewer" && req.method !== "GET"
    ? "Your access is view only. Ask the business owner to change it."
    : "You don't have permission for this. Ask the business owner for access.";
}

export async function proxy(req: NextRequest) {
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
  let refusal: string | null = null;
  if (req.headers.get("authorization")) {
    refusal = await teamRefusal(req);
  }
  const res = refusal ? NextResponse.json({ error: refusal }, { status: 403 }) : NextResponse.next();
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
