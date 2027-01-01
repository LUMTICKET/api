import nodemailer from "nodemailer";

let transport: nodemailer.Transporter | null = null;

function getTransport() {
  if (transport) return transport;

  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const password = process.env.SMTP_PASSWORD;

  if (!host || !user || !password) {
    throw new Error("SMTP_HOST, SMTP_USER and SMTP_PASSWORD must be configured");
  }

  const port = Number(process.env.SMTP_PORT || 587);
  transport = nodemailer.createTransport({
    host,
    port,
    secure: process.env.SMTP_SECURE === "true" || port === 465,
    auth: { user, pass: password },
  });

  return transport;
}

interface TwoFactorEmailParams {
  to: string;
  name?: string | null;
  code: string;
  expiresInMinutes?: number;
}

/** Sends the 6-digit two-factor login code to the account email. */
export async function sendTwoFactorEmail({
  to,
  name,
  code,
  expiresInMinutes = 10,
}: TwoFactorEmailParams) {
  try {
    const result = await getTransport().sendMail({
      from: process.env.FROM_EMAIL || "Lum <security@yourdomain.com>",
      to,
      subject: `${code} is your Lum login code`,
      html: `
        <!DOCTYPE html>
        <html>
          <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <title>Login verification code</title>
          </head>
          <body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
            <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:40px 20px;">
              <tr>
                <td align="center">
                  <table width="480" cellpadding="0" cellspacing="0" style="background:#141414;border-radius:16px;overflow:hidden;border:1px solid #262626;">
                    <tr>
                      <td style="padding:40px 32px 24px;">
                        <div style="width:48px;height:48px;background:linear-gradient(135deg,#f59e0b,#d97706);border-radius:12px;margin-bottom:24px;"></div>
                        <h1 style="color:#fafafa;font-size:22px;font-weight:700;margin:0 0 8px;line-height:1.3;">
                          Two-factor verification
                        </h1>
                        <p style="color:#a3a3a3;font-size:15px;margin:0 0 24px;line-height:1.6;">
                          Hi${name ? ` <strong style="color:#fafafa;">${name}</strong>` : ""}, use this code to finish signing in to Lum:
                        </p>
                        <p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:34px;letter-spacing:10px;font-weight:700;color:#f59e0b;background:#0a0a0a;border:1px solid #262626;border-radius:12px;padding:18px 12px;text-align:center;margin:0 0 24px;">
                          ${code}
                        </p>
                        <p style="color:#525252;font-size:13px;margin:0;line-height:1.5;">
                          This code expires in ${expiresInMinutes} minutes. If you didn't try to sign in, you can safely ignore this email.
                        </p>
                      </td>
                    </tr>
                  </table>
                  <p style="color:#404040;font-size:12px;margin-top:20px;">
                    Sent by Lum
                  </p>
                </td>
              </tr>
            </table>
          </body>
        </html>
      `,
    });

    return result;
  } catch (err) {
    console.error("Failed to send two-factor email:", err);
    throw err;
  }
}

interface InvitationEmailParams {
  to: string;
  name: string;
  inviterName: string;
  businessName: string;
  acceptLink: string;
  role: string;
}

export async function sendInvitationEmail({
  to,
  name,
  inviterName,
  businessName,
  acceptLink,
  role,
}: InvitationEmailParams) {
  try {
    const result = await getTransport().sendMail({
      from: process.env.FROM_EMAIL || "Team <team@yourdomain.com>",
      to,
      subject: `${inviterName} invited you to join ${businessName} on Lum`,
      html: `
        <!DOCTYPE html>
        <html>
          <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <title>Team Invitation</title>
          </head>
          <body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
            <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:40px 20px;">
              <tr>
                <td align="center">
                  <table width="480" cellpadding="0" cellspacing="0" style="background:#141414;border-radius:16px;overflow:hidden;border:1px solid #262626;">
                    <tr>
                      <td style="padding:40px 32px 24px;">
                        <div style="width:48px;height:48px;background:linear-gradient(135deg,#f59e0b,#d97706);border-radius:12px;margin-bottom:24px;"></div>
                        <h1 style="color:#fafafa;font-size:22px;font-weight:700;margin:0 0 8px;line-height:1.3;">
                          You've been invited
                        </h1>
                        <p style="color:#a3a3a3;font-size:15px;margin:0 0 24px;line-height:1.6;">
                          Hi <strong style="color:#fafafa;">${name}</strong>,<br />
                          <strong style="color:#fafafa;">${inviterName}</strong> invited you to join 
                          <strong style="color:#fafafa;">${businessName}</strong> as a 
                          <strong style="color:#f59e0b;">${role}</strong>.
                        </p>
                        
                        <a href="${acceptLink}" 
                           style="display:inline-block;background:linear-gradient(135deg,#f59e0b,#d97706);color:#000000;text-decoration:none;padding:14px 28px;border-radius:10px;font-size:15px;font-weight:600;margin-bottom:24px;">
                          Accept Invitation
                        </a>
                        
                        <p style="color:#525252;font-size:13px;margin:0 0 8px;line-height:1.5;">
                          Or copy and paste this link:
                        </p>
                        <p style="color:#737373;font-size:12px;margin:0;word-break:break-all;background:#0a0a0a;padding:10px 12px;border-radius:8px;border:1px solid #262626;">
                          ${acceptLink}
                        </p>
                      </td>
                    </tr>
                    <tr>
                      <td style="padding:20px 32px 32px;border-top:1px solid #262626;">
                        <p style="color:#525252;font-size:12px;margin:0;line-height:1.5;">
                          This invitation expires in 7 days. If you didn't expect this invitation, you can safely ignore this email.
                        </p>
                      </td>
                    </tr>
                  </table>
                  <p style="color:#404040;font-size:12px;margin-top:20px;">
                    Sent by Lum
                  </p>
                </td>
              </tr>
            </table>
          </body>
        </html>
      `,
    });

    return result;
  } catch (err) {
    console.error("Failed to send invitation email:", err);
    throw err;
  }
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const mwk = (n: number) => `MWK ${n.toLocaleString("en-US")}`;

function simpleEmail(title: string, intro: string, rows: [string, string][], footer: string) {
  const table = rows
    .map(([k, v], i) => {
      const last = i === rows.length - 1;
      return `<tr><td style="padding:10px 0;color:#a3a3a3;font-size:14px;${last ? "" : "border-bottom:1px solid #262626;"}">${esc(k)}</td><td style="padding:10px 0;color:#fafafa;font-size:14px;text-align:right;${last ? "font-weight:700;" : "border-bottom:1px solid #262626;"}">${esc(v)}</td></tr>`;
    })
    .join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:40px 20px;"><tr><td align="center">
<table width="480" cellpadding="0" cellspacing="0" style="max-width:100%;background:#141414;border-radius:16px;border:1px solid #262626;"><tr><td style="padding:36px 32px;">
<h1 style="color:#fafafa;font-size:22px;margin:0 0 12px;">${esc(title)}</h1>
<p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 20px;">${intro}</p>
${rows.length ? `<table width="100%" cellpadding="0" cellspacing="0">${table}</table>` : ""}
<p style="color:#737373;font-size:13px;line-height:1.5;margin:24px 0 0;">${footer}</p>
</td></tr></table><p style="color:#404040;font-size:12px;margin-top:20px;">Sent by Lumticket</p></td></tr></table></body></html>`;
}

/** Tells an organiser that the money from a ticket sale has been sent to their payout account. */
export async function sendPayoutSentEmail(p: {
  to: string;
  businessName: string;
  eventTitle: string;
  ticketSummary: string;
  gross: number;
  commissionRate: number;
  commission: number;
  net: number;
  destination: string;
  reference: string;
}) {
  const html = simpleEmail(
    "You've been paid",
    `Hi <strong style="color:#fafafa;">${esc(p.businessName)}</strong>, a ticket sale for <strong style="color:#fafafa;">${esc(p.eventTitle)}</strong> has been paid out to your account.`,
    [
      ["Sale", p.ticketSummary],
      ["Ticket sales", mwk(p.gross)],
      [`Lumticket commission (${p.commissionRate}%)`, `- ${mwk(p.commission)}`],
      ["Sent to " + p.destination, mwk(p.net)],
    ],
    `Reference ${esc(p.reference)}. Mobile money and bank transfers can take a few minutes to show on your side. If you don't see it, reply to this email with the reference.`,
  );
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <payments@lumticket.com>",
    to: p.to,
    subject: `You've been paid ${mwk(p.net)} for ${p.eventTitle}`,
    html,
  });
}

/** Tells an organiser that a sale could not be paid out yet because they have no payout account. */
export async function sendPayoutDetailsNeededEmail(p: { to: string; businessName: string; eventTitle: string; net: number }) {
  const html = simpleEmail(
    "Add your payout account to get paid",
    `Hi <strong style="color:#fafafa;">${esc(p.businessName)}</strong>, you just sold tickets for <strong style="color:#fafafa;">${esc(p.eventTitle)}</strong>, but we don't have a payout account for you yet. Your share of this sale is <strong style="color:#fafafa;">${esc(mwk(p.net))}</strong>.`,
    [],
    "Sign in to your Lumticket business dashboard, open Business profile and add a mobile money or bank account under Payout account. Everything waiting for you is sent automatically as soon as you save it.",
  );
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <payments@lumticket.com>",
    to: p.to,
    subject: "Add your payout account to receive your ticket money",
    html,
  });
}

/**
 * Emails a buyer their ticket. The ticket itself is the image (same design as on the website), shown
 * inline and attached as a PNG. If the image couldn't be drawn, the details and reference are still there.
 */
export async function sendTicketEmail(p: {
  to: string;
  reference: string;
  title: string;
  when: string;
  place: string;
  admits: string;
  total: string;
  inlinePng?: Buffer;
  attachmentPng?: Buffer;
  tickets?: { reference: string; inlinePng?: Buffer; attachmentPng?: Buffer }[];
}) {
  const tickets = p.tickets?.length ? p.tickets : [{ reference: p.reference, inlinePng: p.inlinePng, attachmentPng: p.attachmentPng }];
  const rows: [string, string][] = [
    ["Ticket", p.title], ["When", p.when], ["Where", p.place], ["Admits", p.admits],
    ["Total paid", p.total], ["Individual references", tickets.map((t) => t.reference).join(", ")],
  ];
  const table = rows.map(([k, v], i) =>
    `<tr><td style="padding:9px 0;color:#788394;font-size:13px;${i < rows.length - 1 ? "border-bottom:1px solid #eee8d6;" : ""}">${esc(k)}</td><td style="padding:9px 0;color:#042045;font-size:14px;font-weight:600;text-align:right;${i < rows.length - 1 ? "border-bottom:1px solid #eee8d6;" : ""}">${esc(v)}</td></tr>`
  ).join("");
  const ticketImages = tickets.map((t, i) => t.inlinePng
    ? `<div style="margin:0 0 24px;"><p style="font-size:13px;font-weight:700;color:#042045;margin:0 0 8px;">Ticket ${i + 1} of ${tickets.length} · ${esc(t.reference)}</p><img src="cid:lumticket-ticket-${i}" width="396" alt="Ticket ${esc(t.reference)}" style="display:block;width:100%;max-width:396px;height:auto;margin:0 auto;border:0;" /></div>`
    : "").join("");
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>Your Lumticket tickets</title></head>
<body style="margin:0;padding:0;background:#f4f1e8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f1e8;padding:28px 12px;"><tr><td align="center">
<table width="440" cellpadding="0" cellspacing="0" style="max-width:100%;background:#fffdf7;border-radius:18px;border:1px solid #e6e1d3;"><tr><td style="padding:28px 22px;">
<h1 style="color:#042045;font-size:21px;margin:0 0 6px;">${tickets.length} ticket${tickets.length === 1 ? "" : "s"} confirmed ✓</h1>
<p style="color:#788394;font-size:14px;line-height:1.55;margin:0 0 20px;">Payment received. Every ticket below has its own QR code and can be scanned independently. Save or share each ticket with its holder.</p>
${ticketImages}<table width="100%" cellpadding="0" cellspacing="0">${table}</table>
<p style="color:#788394;font-size:12px;line-height:1.55;margin:20px 0 0;">Each QR code is valid for one entry only. Keep each ticket's QR code private.</p>
</td></tr></table><p style="color:#9aa3b0;font-size:12px;margin:18px 0 0;">Lumticket — bus, parcels &amp; event tickets across SADC</p>
</td></tr></table></body></html>`;
  const text = `Your Lumticket tickets are confirmed.

${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}

Each ticket has its own QR code and unique reference. See the attached individual ticket images.`;
  const attachments = tickets.flatMap((t, i) => [
    ...(t.inlinePng ? [{ filename: `ticket-${i + 1}-${t.reference}.png`, content: t.inlinePng, cid: `lumticket-ticket-${i}`, contentType: "image/png", contentDisposition: "inline" as const }] : []),
    ...(t.attachmentPng ? [{ filename: `lumticket-${t.reference}.png`, content: t.attachmentPng, contentType: "image/png" }] : []),
  ]);
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <tickets@lumticket.com>",
    to: p.to,
    subject: `${tickets.length} Lumticket ticket${tickets.length === 1 ? "" : "s"} confirmed`,
    text, html, attachments,
  });
}

/**
 * The commission invoice: what the business collected in its own account, the platform's percentage,
 * the amount to settle and the due date. It is also shown in the app under Settings.
 */
export async function sendCommissionInvoiceEmail(p: {
  to: string;
  businessName: string;
  invoiceNumber: string;
  periodStart: string;
  periodEnd: string;
  rate: number;
  amount: number;
  grossSales: number;
  currency: string;
  sales: number;
  dueAt: string | null;
}) {
  const money = (n: number) => `${p.currency} ${n.toLocaleString("en-US")}`;
  const html = simpleEmail(
    `Commission invoice ${p.invoiceNumber}`,
    `Hi <strong style="color:#fafafa;">${esc(p.businessName)}</strong>, ticket buyers paid into your own merchant account. This is the Lumticket commission for those sales.`,
    [
      ["Invoice", p.invoiceNumber],
      ["Period", `${p.periodStart} to ${p.periodEnd}`],
      ["Sales invoiced", String(p.sales)],
      ["Ticket sales collected", money(p.grossSales)],
      [`Commission (${p.rate}%)`, money(p.amount)],
      ...(p.dueAt ? ([["Pay by", p.dueAt]] as [string, string][]) : []),
    ],
    `Pay this invoice in the app: Settings -> Merchant account -> Commission. Choose TNM Mpamba or Airtel Money and approve the push payment. The invoice is marked paid automatically when PayChangu confirms it.`,
  );
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <payments@lumticket.com>",
    to: p.to,
    subject: `Lumticket commission invoice ${p.invoiceNumber} — ${money(p.amount)}`,
    text: `Lumticket commission invoice ${p.invoiceNumber}\nPeriod: ${p.periodStart} to ${p.periodEnd}\nTicket sales collected: ${money(p.grossSales)}\nCommission (${p.rate}%): ${money(p.amount)}${p.dueAt ? `\nPay by: ${p.dueAt}` : ""}\n\nPay it in the app under Settings -> Merchant account.`,
    html,
  });
}

/**
 * Sent when someone types their email at checkout. They must enter this code before they can pay, so a
 * ticket can never be bought for (or sent to) an address its owner doesn't control.
 */
export async function sendBuyerConfirmEmail(p: {
  to: string;
  code: string;
  expiresInMinutes?: number;
  /** Temporary password for a new guest account; lets them sign in after checkout. */
  temporaryPassword?: string | null;
}) {
  const minutes = p.expiresInMinutes ?? 10;
  const passwordBlock = p.temporaryPassword
    ? `<p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 12px;">We also created a Lumticket account for you. Use this temporary password to sign in and see your bookings:</p>
<p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:24px;letter-spacing:2px;font-weight:700;color:#e5a100;background:#0a0a0a;border:1px solid #262626;border-radius:12px;padding:16px 12px;text-align:center;margin:0 0 12px;">${esc(p.temporaryPassword)}</p>
<p style="color:#737373;font-size:13px;line-height:1.5;margin:0 0 24px;">After you sign in, Lumticket will ask you to change this password. You can change it now or skip for later.</p>`
    : "";
  const passwordText = p.temporaryPassword
    ? `\n\nWe also created a Lumticket account for you. Your temporary password is ${p.temporaryPassword}. Use it to sign in and see your bookings. Lumticket will ask you to change it after you sign in; you can change it or skip for later.`
    : "";
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>Confirm your email</title></head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:40px 20px;"><tr><td align="center">
<table width="480" cellpadding="0" cellspacing="0" style="max-width:100%;background:#141414;border-radius:16px;border:1px solid #262626;"><tr><td style="padding:36px 32px;">
<h1 style="color:#fafafa;font-size:22px;margin:0 0 12px;">Confirm your email to buy your ticket</h1>
<p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 20px;">Enter this code on Lumticket to confirm this is your email address. Your ticket will be sent here once you've paid.</p>
<p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:34px;letter-spacing:10px;font-weight:700;color:#f59e0b;background:#0a0a0a;border:1px solid #262626;border-radius:12px;padding:18px 12px;text-align:center;margin:0 0 24px;">${esc(p.code)}</p>
${passwordBlock}
<p style="color:#737373;font-size:13px;line-height:1.5;margin:0;">This code expires in ${minutes} minutes. If you didn't try to buy a ticket, ignore this email: nothing will be bought and no ticket will be sent.</p>
</td></tr></table><p style="color:#404040;font-size:12px;margin-top:20px;">Sent by Lumticket</p></td></tr></table></body></html>`;
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <tickets@lumticket.com>",
    to: p.to,
    subject: p.temporaryPassword
      ? `${p.code} is your Lumticket confirmation code — and your temporary password`
      : `${p.code} is your Lumticket confirmation code`,
    text: `Your Lumticket confirmation code is ${p.code}. Enter it to confirm your email and buy your ticket. It expires in ${minutes} minutes. If you didn't try to buy a ticket, ignore this email.${passwordText}`,
    html,
  });
}

/**
 * Sent to someone who booked with an email address and did not sign in.
 * The system created a customer account with a temporary password so they can
 * log in later to see their bookings, history and parcel statuses.
 */
export async function sendGuestLoginPasswordEmail(p: {
  to: string;
  name?: string | null;
  password: string;
  signInUrl?: string;
}) {
  const baseUrl = (process.env.CUSTOMER_WEB_URL || "http://localhost:3000").replace(/\/$/, "");
  const signInUrl = p.signInUrl || `${baseUrl}/signin`;
  const html = simpleEmail(
    "Your booking is confirmed — your login is ready",
    `Hi${p.name ? ` <strong style="color:#fafafa;">${esc(p.name)}</strong>` : ""}, your booking is confirmed and paid. We created a Lumticket account for you so you can sign in to view your bookings, tickets, history and parcel statuses.</p>
<p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 12px;">Use this email address and temporary password to sign in:</p>
<p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:24px;letter-spacing:2px;font-weight:700;color:#e5a100;background:#0a0a0a;border:1px solid #262626;border-radius:12px;padding:16px 12px;text-align:center;margin:0 0 16px;">${esc(p.password)}</p>`,
    [["Email", p.to]],
    `Sign in at ${esc(signInUrl)} with this email and temporary password. After you sign in, Lumticket will ask you to change the password. You can change it now or skip for later.`,
  );
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <tickets@lumticket.com>",
    to: p.to,
    subject: "Your Lumticket booking is confirmed — temporary login password",
    text: `Hi${p.name ? ` ${p.name}` : ""},\n\nYour Lumticket booking is confirmed and paid. We created an account for you so you can sign in to view your bookings, tickets, history and parcel statuses.\n\nEmail: ${p.to}\nTemporary password: ${p.password}\nSign in: ${signInUrl}\n\nAfter you sign in, Lumticket will ask you to change this password. You can change it now or skip for later.`,
    html,
  });
}

/** The one-time code for a forgotten password, sent to the account's own email. */
export async function sendPasswordResetEmail(p: { to: string; name?: string | null; code: string; expiresInMinutes?: number }) {
  const minutes = p.expiresInMinutes ?? 10;
  const html = simpleEmail(
    "Reset your password",
    `Hi${p.name ? ` <strong style="color:#fafafa;">${esc(p.name)}</strong>` : ""}, use this code to reset your Lumticket password:</p><p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:34px;letter-spacing:10px;font-weight:700;color:#f59e0b;background:#0a0a0a;border:1px solid #262626;border-radius:12px;padding:18px 12px;text-align:center;margin:0 0 4px;">${esc(p.code)}`,
    [],
    `This code expires in ${minutes} minutes and works once. If you didn't ask to reset your password, ignore this email: your password stays the same. Never share this code with anyone.`,
  );
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <security@lumticket.com>",
    to: p.to,
    subject: `${p.code} is your Lumticket password reset code`,
    text: `Your Lumticket password reset code is ${p.code}. It expires in ${minutes} minutes. If you didn't ask for this, ignore this email.`,
    html,
  });
}

/** Tells the account owner their password was just changed (so a hijack gets noticed). */
export async function sendPasswordChangedEmail(p: { to: string; name?: string | null }) {
  const html = simpleEmail(
    "Your password was changed",
    `Hi${p.name ? ` <strong style="color:#fafafa;">${esc(p.name)}</strong>` : ""}, the password on your Lumticket account was just changed, and you've been signed out everywhere.`,
    [],
    "If this was you, no action is needed. If it wasn't, reset your password again straight away and contact support.",
  );
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <security@lumticket.com>",
    to: p.to,
    subject: "Your Lumticket password was changed",
    text: "The password on your Lumticket account was just changed and you've been signed out everywhere. If this wasn't you, reset your password again and contact support.",
    html,
  });
}

/** Asks a business owner to change or add documents before their account can be verified. */
export async function sendVerificationChangesEmail(p: {
  to: string;
  businessName: string;
  note?: string | null;
}) {
  const note = (p.note ?? "").trim();
  const rows: [string, string][] = note ? [["What to change", note]] : [];
  const html = simpleEmail(
    "Action needed on your verification",
    `Hi <strong style="color:#fafafa;">${esc(p.businessName)}</strong>, we reviewed your business profile and documents. More information or a change is needed before your account can be verified.`,
    rows,
    "Sign in to your Lumticket business dashboard, open Business profile -> Documents, upload the requested files or make the changes, then submit again. Reply to this email if you need help.",
  );
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <support@lumticket.com>",
    to: p.to,
    subject: "Action needed on your Lumticket verification",
    text: `Hello ${p.businessName},\n\nWe reviewed your business profile and documents. More information or a change is needed before your account can be verified.${note ? `\n\nWhat to change:\n${note}` : ""}\n\nSign in to your Lumticket business dashboard, open Business profile -> Documents, upload the requested files or make the changes, then submit again.`,
    html,
  });
}

/** Sends an agent their login email and the auto-created first password. */
export async function sendAgentCredentialsEmail(p: {
  to: string;
  name: string;
  password: string;
  channelName?: string | null;
  location?: string | null;
}) {
  const posUrl = `${(process.env.AGENT_POS_URL || "https://pos.lumticket.com").replace(/\/$/, "")}/login`;
  const rows: [string, string][] = [["Email", p.to]];
  if (p.channelName) rows.push(["POS counter", p.channelName]);
  if (p.location) rows.push(["Location", p.location]);
  rows.push(["Agent POS sign in", posUrl]);
  const html = simpleEmail(
    "Your agent account is ready",
    `Hi <strong style="color:#fafafa;">${esc(p.name)}</strong>, an agent account was created for you on Lumticket. Sign in with this email address and the password below:</p>
<p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:24px;letter-spacing:2px;font-weight:700;color:#e5a100;background:#0a0a0a;border:1px solid #262626;border-radius:12px;padding:16px 12px;text-align:center;margin:0 0 12px;">${esc(p.password)}</p>
<p style="color:#a3a3a3;font-size:15px;line-height:1.6;margin:0 0 12px;">Keep this password private. Change it after you sign in.`,
    rows,
    "If you did not expect this account, contact Lumticket support straight away.",
  );
  await getTransport().sendMail({
    from: process.env.FROM_EMAIL || "Lumticket <no-reply@lumticket.com>",
    to: p.to,
    subject: "Your Lumticket agent account and password",
    text: `Hi ${p.name},\n\nAn agent account was created for you on Lumticket.\n\nEmail: ${p.to}${p.channelName ? `\nPOS counter: ${p.channelName}` : ""}${p.location ? `\nLocation: ${p.location}` : ""}\nPassword: ${p.password}\n\nSign in to the Agent POS (${posUrl}) with this email and password. Keep it private and change it after you sign in.`,
    html,
  });
}
