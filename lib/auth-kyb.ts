import { NextRequest } from "next/server";
import { validateSessionToken } from "./auth";
import { db } from "./db";
import { users } from "@/drizzle/schema";
import { eq } from "drizzle-orm";
import { getMemberAccess, memberMay } from "./team-access";
import { ensureOperationalSchema } from "./ensure-schema";

export async function getCurrentUser(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  const token = authHeader?.replace("Bearer ", "");
  if (!token) return null;

  // Every signed-in route passes through here, so new columns/tables (e.g. the payout account) exist before any query selects them.
  await ensureOperationalSchema().catch((err) => console.error("ensureOperationalSchema failed:", err));

  try {
    const decoded = await validateSessionToken(token);
    if (!decoded) return null;

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, decoded.userId))
      .limit(1);
    if (!user) return null;
    // ownerId is whose business data this request works on. user.id stays the person acting.
    const access = await getMemberAccess(user.id);
    const allowed = access && memberMay(access, req.method, req.nextUrl.pathname);
    return { ...user, ownerId: allowed ? access.ownerId : user.id };
  } catch {
    return null;
  }
}