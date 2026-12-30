import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { platformSettings, users, userPlatformRoles, platformRoles } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { hashPassword } from "@/lib/auth";

async function readSettings() {
  let [row] = await db.select().from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  if (!row) {
    [row] = await db.insert(platformSettings).values({ id: 1 }).returning();
  }
  return {
    platformName: row.platformName,
    supportPhone: row.supportPhone ?? "",
    supportEmail: row.supportEmail ?? "",
    defaultCommission: Number(row.defaultCommission),
    requireProviderVerification: row.requireProviderVerification,
    allowGuestCheckout: row.allowGuestCheckout,
    updatedAt: row.updatedAt,
  };
}

async function listAdmins() {
  const adminRows = await db.execute<{ id: number; email: string; name: string | null }>(sql`
    SELECT id, email, name FROM "admin_lumticket" ORDER BY id ASC
  `);
  return adminRows.map((r) => ({ id: r.id, email: r.email, name: r.name }));
}

async function deleteAdminById(targetId: number, actor: string) {
  await db.execute(sql`DELETE FROM "admin_lumticket" WHERE id = ${targetId}`);
  await createPlatformAudit(actor, "Deleted administrator", `platform/${targetId}`);
}

export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    return NextResponse.json({
      settings: await readSettings(),
      admins: await listAdmins(),
    });
  } catch (err) {
    console.error("Get platform settings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const patch: Partial<typeof platformSettings.$inferInsert> = { updatedAt: new Date() };

    if (body.platformName !== undefined) {
      const name = String(body.platformName).trim();
      if (!name) return NextResponse.json({ error: "platformName cannot be empty" }, { status: 400 });
      patch.platformName = name;
    }
    if (body.supportPhone !== undefined) patch.supportPhone = String(body.supportPhone).trim() || null;
    if (body.supportEmail !== undefined) patch.supportEmail = String(body.supportEmail).trim().toLowerCase() || null;
    if (body.defaultCommission !== undefined) {
      const rate = Number(body.defaultCommission);
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        return NextResponse.json({ error: "defaultCommission must be between 0 and 100" }, { status: 400 });
      }
      patch.defaultCommission = rate.toFixed(2);
    }
    if (body.requireProviderVerification !== undefined) {
      patch.requireProviderVerification = Boolean(body.requireProviderVerification);
    }
    if (body.allowGuestCheckout !== undefined) {
      patch.allowGuestCheckout = Boolean(body.allowGuestCheckout);
    }

    await readSettings();
    await db.update(platformSettings).set(patch).where(eq(platformSettings.id, 1));

    if (body.adminPassword !== undefined && body.adminPassword !== null && String(body.adminPassword).trim()) {
      const newPassword = String(body.adminPassword);
      if (newPassword.length < 8) {
        return NextResponse.json({ error: "adminPassword must be at least 8 characters" }, { status: 400 });
      }
      const hash = await hashPassword(newPassword);
      await db.execute(sql`UPDATE "admin_lumticket" SET password = ${hash}, updated_at = now() WHERE lower(email) = ${String(user.email ?? "").toLowerCase()}`);
      await createPlatformAudit(user.email ?? `user-${user.id}`, "Updated admin password", "settings");
    }

    if (body.newAdminEmail) {
      const email = String(body.newAdminEmail).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return NextResponse.json({ error: "newAdminEmail is invalid" }, { status: 400 });
      }
      const password = body.newAdminPassword ? String(body.newAdminPassword) : "precious@23";
      const hash = await hashPassword(password);
      const existingRows = await db.execute<{ id: number }>(sql`SELECT id FROM "admin_lumticket" WHERE lower(email) = ${email} LIMIT 1`);
      let adminId: number;
      if (existingRows.length === 0) {
        const inserted = await db.execute<{ id: number }>(sql`
          INSERT INTO "admin_lumticket" (email, password, name, two_factor_enabled)
          VALUES (${email}, ${hash}, ${body.newAdminName ? String(body.newAdminName) : "Admin"}, false)
          RETURNING id
        `);
        adminId = inserted[0].id;
      } else {
        adminId = existingRows[0].id;
        await db.execute(sql`UPDATE "admin_lumticket" SET password = ${hash} WHERE id = ${adminId}`);
      }
      let role: typeof platformRoles.$inferSelect | undefined;
      if (body.newAdminRoleId) {
        const [r] = await db.select().from(platformRoles).where(eq(platformRoles.id, Number(body.newAdminRoleId))).limit(1);
        role = r;
      } else if (body.newAdminRoleName) {
        const [r] = await db.select().from(platformRoles).where(eq(platformRoles.name, String(body.newAdminRoleName))).limit(1);
        role = r;
      }
      if (role) {
        await db.execute(sql`UPDATE "admin_lumticket" SET role_id = ${role.id} WHERE id = ${adminId}`);
      }
      await createPlatformAudit(user.email ?? `user-${user.id}`, "Added administrator", `platform/${email}`);
    }

    if (body.deleteAdminEmail || body.deleteAdminId) {
      let targetId: number | null = null;
      if (body.deleteAdminId) {
        targetId = Number(body.deleteAdminId);
      } else {
        const email = String(body.deleteAdminEmail).trim().toLowerCase();
        const foundRows = await db.execute<{ id: number }>(sql`SELECT id FROM "admin_lumticket" WHERE lower(email) = ${email} LIMIT 1`);
        targetId = foundRows[0]?.id ?? null;
      }
      if (targetId && Number.isFinite(targetId)) {
        if (targetId !== user.id) {
          await deleteAdminById(targetId, user.email ?? `user-${user.id}`);
        }
      }
    }

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Updated system settings", "settings");

    return NextResponse.json({ settings: await readSettings(), admins: await listAdmins() });
  } catch (err) {
    console.error("Update platform settings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const url = new URL(req.url);
    const idParam = url.searchParams.get("id") ?? url.searchParams.get("adminId");
    const emailParam = url.searchParams.get("email") ?? url.searchParams.get("adminEmail");

    let targetId: number | null = null;
    if (idParam) {
      targetId = Number(idParam);
    } else if (emailParam) {
      const foundRows = await db.execute<{ id: number }>(sql`SELECT id FROM "admin_lumticket" WHERE lower(email) = ${emailParam.trim().toLowerCase()} LIMIT 1`);
      targetId = foundRows[0]?.id ?? null;
    }

    if (!targetId || !Number.isFinite(targetId)) {
      return NextResponse.json({ error: "admin id or email is required" }, { status: 400 });
    }
    if (targetId === user.id) {
      return NextResponse.json({ error: "You cannot delete your own account" }, { status: 400 });
    }

    await deleteAdminById(targetId, user.email ?? `user-${user.id}`);
    return NextResponse.json({ ok: true, admins: await listAdmins() });
  } catch (err) {
    console.error("Delete administrator error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
