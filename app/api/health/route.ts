import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

/**
 * GET /api/health
 *
 * Tells you whether the API can reach its database and whether the tables that
 * sign-in needs exist. A failure here explains "Server error" on login.
 */
const REQUIRED_TABLES = ["users", "business_types", "business_profiles", "payments"];

/** postgres.js returns an array; other drivers return { rows }. Accept both. */
function firstRow(result: unknown): Record<string, unknown> | null {
  const value = result as { rows?: unknown[] } | unknown[] | null;
  const rows = Array.isArray(value) ? value : value?.rows ?? [];
  return (rows[0] as Record<string, unknown> | undefined) ?? null;
}

export async function GET() {
  if (!process.env.DATABASE_URL) {
    return NextResponse.json(
      { ok: false, database: "not-configured", error: "DATABASE_URL is not set" },
      { status: 503 }
    );
  }

  try {
    await db.execute(sql`SELECT 1`);
  } catch (err) {
    console.error("Health check error:", err);
    return NextResponse.json(
      {
        ok: false,
        database: "unreachable",
        error: err instanceof Error ? err.message : "Database query failed",
      },
      { status: 503 }
    );
  }

  const present: Record<string, boolean> = {};
  const missing: string[] = [];
  for (const table of REQUIRED_TABLES) {
    const row = firstRow(
      await db.execute<{ present: string | null }>(
        sql`SELECT to_regclass(${`public.${table}`})::text AS present`
      )
    );
    const exists = Boolean(row?.present);
    present[table] = exists;
    if (!exists) missing.push(table);
  }

  return NextResponse.json({
    ok: missing.length === 0,
    database: "reachable",
    tables: present,
    ...(missing.length > 0
      ? {
          missingTables: missing,
          hint: "Create the tables on this database: npx drizzle-kit push (or apply drizzle/migrations/*.sql).",
        }
      : {}),
  });
}
