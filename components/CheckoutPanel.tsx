"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, Minus, Plus } from "lucide-react";
import PaidTicket, { type VerifyState } from "@/components/PaidTicket";
import SeatPicker, { type SeatChoice } from "@/components/SeatPicker";
import {
  ApiError,
  clearConfirmedEmail,
  confirmEmailCode,
  formatMoney,
  getCheckoutConfig,
  loadConfirmedEmail,
  saveConfirmedEmail,
  sendEmailCode,
  startBusCheckout,
  startTicketCheckout,
  waitForTicket,
  type ConfirmedEmail,
  type EmailChallenge,
  type Listing,
  type PayMethod,
} from "@/lib/api";

interface Receipt {
  reference: string;
  emailed: boolean;
  email: string;
  total: string;
  unitTotal: string;
  when: string;
  quantity: number;
  seats?: string[];
  tickets?: { reference: string; seat?: string }[];
}

const MAX_QTY_CAP = 10;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function formatWhen(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: iso.length > 10 ? "short" : undefined });
}

/**
 * Buying a ticket needs no account or password, only a confirmed email: the buyer types it, we email a code,
 * they enter it, and only then can they pay. That way a ticket can't be sent to (or bought for) the wrong person.
 */
export default function CheckoutPanel({ item, initialBusChoice = null, onDone }: { item: Listing; initialBusChoice?: SeatChoice | null; onDone?: () => void }) {
  const MAX_QTY = Math.min(MAX_QTY_CAP, item.maxPerUser ?? MAX_QTY_CAP);
  const [email, setEmail] = useState("");
  // Email confirmation: typed -> code sent (challenge) -> confirmed (can pay).
  const [confirmed, setConfirmed] = useState<ConfirmedEmail | null>(null);
  const [challenge, setChallenge] = useState<EmailChallenge | null>(null);
  const [code, setCode] = useState("");
  const [resendIn, setResendIn] = useState(0);
  const [qty, setQty] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [verify, setVerify] = useState<VerifyState>("checking");
  const [bookingStatus, setBookingStatus] = useState<string | undefined>();
  const [tierIdx, setTierIdx] = useState(0);
  // Bus routes: the departure + seats the customer picked before paying.
  const isBus = item.routeId !== undefined;
  const [busChoice, setBusChoice] = useState<SeatChoice | null>(initialBusChoice);
  const [seatStepError, setSeatStepError] = useState("");
  const [method, setMethod] = useState<PayMethod>("tnm");
  const [payPhone, setPayPhone] = useState("");
  const [payNote, setPayNote] = useState("");
  const [cardUrl, setCardUrl] = useState("");
  // Hosted: PayChangu's secure page handles mobile money and cards, so we don't ask for a method or number.
  const [hosted, setHosted] = useState(false);

  const tier = item.tiers?.[tierIdx];
  const unitPrice = isBus ? (busChoice?.departure.price ?? item.fromPrice) : (tier?.price ?? item.fromPrice);
  const qtyEff = isBus ? (busChoice?.seats.length ?? 0) : qty;
  const total = unitPrice * qtyEff;
  const soldOut = item.status === "sold-out";
  const notBuyable = isBus ? !(item.fromPrice > 0) : !item.tiers?.length;
  const pickingSeats = isBus && !busChoice;

  // Reuse an email already confirmed in this tab (still valid for a while).
  useEffect(() => {
    setConfirmed(loadConfirmedEmail());
  }, []);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  useEffect(() => {
    let alive = true;
    void getCheckoutConfig().then((c) => alive && setHosted(c.hosted));
    return () => {
      alive = false;
    };
  }, []);

  async function completeBooking(buyer: ConfirmedEmail) {
    if (isBus ? !busChoice : !tier) {
      throw new ApiError(400, "This listing can't be bought online yet. Please try another one.");
    }
    const viaPage = hosted || method === "card"; // finish on PayChangu's secure page
    const phoneDigits = payPhone.replace(/[\s-]/g, "");
    if (!viaPage && !/^(?:\+?265|0)?[89]\d{8}$/.test(phoneDigits)) {
      throw new ApiError(400, "Enter a valid TNM or Airtel mobile money number, e.g. 0999 123 456.");
    }

    // 1. Start the PayChangu payment. The API prices the order itself from the ticket type.
    setPayNote(viaPage ? "Opening PayChangu's secure payment page…" : "Check your phone and approve the payment prompt…");
    const payment = viaPage ? {} : { method, phone: phoneDigits };
    const started = busChoice
      ? await startBusCheckout({ emailToken: buyer.emailToken, scheduleId: busChoice.departure.id, seats: busChoice.seats, ...payment })
      : await startTicketCheckout({ emailToken: buyer.emailToken, ticketTypeId: tier!.id, quantity: qty, ...payment });
    if (started.checkoutUrl) {
      // A popup opened after an await can be blocked, so the link is also shown below.
      setCardUrl(started.checkoutUrl);
      window.open(started.checkoutUrl, "_blank", "noopener");
      setPayNote("Complete the payment in the new tab. We'll confirm it here automatically.");
    } else if (viaPage) {
      throw new ApiError(502, "PayChangu did not return a payment page. Please try again.");
    }

    // 2. Wait for confirmation; the API verifies with PayChangu, issues the booking and emails the ticket.
    const result = await waitForTicket(started.paymentId, started.accessToken);
    if (result.outcome === "failed") {
      throw new ApiError(402, "The payment was declined or cancelled, so no ticket was issued.");
    }
    if (result.outcome === "sold-out") {
      throw new ApiError(409, `${isBus ? "Your seats were taken" : "The last tickets sold out"} as you paid. Your payment (#${started.paymentId}) has been flagged for a refund.`);
    }
    if (result.outcome === "timeout") {
      throw new ApiError(408, `We haven't received payment confirmation yet. If money left your account, quote payment #${started.paymentId} to support.`);
    }
    if (result.outcome !== "issued") {
      throw new ApiError(500, "Unexpected payment result. Please contact support.");
    }
    const { booking, emailed } = result;
    setPayNote("");

    setReceipt({
      reference: booking.reference,
      emailed,
      email: buyer.email,
      total: formatMoney(total, item.currency),
      unitTotal: formatMoney(unitPrice, item.currency),
      when: formatWhen(busChoice?.departure.departureAt ?? item.startsAt ?? booking.scheduledFor ?? ""),
      quantity: qtyEff,
      seats: busChoice?.seats,
      tickets: result.booking.tickets,
    });
    setVerify("ok"); // the reference comes straight from the API's booking record
    setBookingStatus(booking.status);
  }

  function fail(err: unknown) {
    setPayNote("");
    setCardUrl("");
    if (err instanceof ApiError) {
      if (err.code === "email-not-confirmed") {
        // The confirmation timed out: ask for a fresh one.
        clearConfirmedEmail();
        setConfirmed(null);
        setChallenge(null);
        setCode("");
        setError("Your email confirmation expired. Please confirm your email again.");
        return;
      }
      if (isBus && err.status === 409) {
        // Someone else got the seat first: back to the seat map, which reloads what is free.
        setBusChoice(null);
        setSeatStepError(err.message);
        setError("");
        return;
      }
      setError(err.message);
    } else {
      setError("Something went wrong. Check your connection and try again.");
    }
  }

  async function sendCode(addr: string) {
    const c = await sendEmailCode(addr);
    setChallenge(c);
    setCode("");
    setResendIn(30);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (confirmed) {
        await completeBooking(confirmed);
      } else if (challenge) {
        // Step 2: the code from their inbox.
        if (!/^\d{6}$/.test(code.trim())) {
          setError("Enter the 6-digit code we emailed you.");
          return;
        }
        const c = await confirmEmailCode(challenge.challengeToken, code.trim());
        saveConfirmedEmail({ email: c.email, emailToken: c.emailToken }, c.expiresIn);
        setConfirmed({ email: c.email, emailToken: c.emailToken });
        setChallenge(null);
        setCode("");
      } else {
        // Step 1: the email address.
        const buyerEmail = email.trim();
        if (!EMAIL_RE.test(buyerEmail)) {
          setError("Enter a valid email address. We send your ticket there.");
          return;
        }
        await sendCode(buyerEmail);
      }
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function resendCode() {
    setError("");
    setBusy(true);
    try {
      await sendCode(email.trim());
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  function changeEmail() {
    clearConfirmedEmail();
    setConfirmed(null);
    setChallenge(null);
    setCode("");
    setError("");
  }

  return (
    <div className={`lum-checkout-card${receipt || pickingSeats ? " is-wide" : ""}`}>
      {receipt ? (
        <>
          <PaidTicket
            item={item}
            paid={{
              reference: receipt.reference,
              quantity: receipt.quantity,
              total: receipt.unitTotal,
              when: receipt.when,
              seats: receipt.seats,
            }}
            individualTickets={receipt.tickets}
            email={receipt.email}
            emailed={receipt.emailed}
            verify={verify}
            status={bookingStatus}
          />
          {onDone ? (
            <button type="button" className="lum-button-gold lum-submit lum-paid-done" onClick={onDone}>
              <span>Done</span>
            </button>
          ) : (
            <Link href="/tickets" className="lum-button-gold lum-submit lum-paid-done">
              <span>Done</span>
            </Link>
          )}
        </>
      ) : (
        <>
          <header className="lum-modal-head">
            <h3>{item.title}</h3>
            <p>
              {[item.operator ?? item.subtitle, item.place, item.startsAt && formatWhen(item.startsAt)]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </header>

          {soldOut ? (
            <p className="lum-form-error">This one is sold out.</p>
          ) : notBuyable ? (
            <p className="lum-form-error">Online booking for this listing isn&apos;t available yet.</p>
          ) : pickingSeats ? (
            <SeatPicker
              routeId={item.routeId!}
              error={seatStepError}
              onConfirm={(choice) => {
                setSeatStepError("");
                setBusChoice(choice);
              }}
            />
          ) : (
            <form onSubmit={handleSubmit} className="lum-form">
              {busChoice ? (
                <div className="lum-seat-chosen">
                  <div>
                    <small>
                      {new Date(busChoice.departure.departureAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}
                    </small>
                    <strong>
                      Seat{busChoice.seats.length > 1 ? "s" : ""} {busChoice.seats.join(", ")}
                    </strong>
                    <small>{formatMoney(unitPrice, item.currency)} per seat</small>
                  </div>
                  <button type="button" className="lum-link-button" onClick={() => setBusChoice(null)} disabled={busy}>
                    Change seats
                  </button>
                </div>
              ) : (
                <div className="lum-qty-row">
                  <div>
                    <strong>Tickets</strong>
                    <small>{formatMoney(unitPrice, item.currency)} each</small>
                  </div>
                  <div className="lum-stepper">
                    <button
                      type="button"
                      aria-label="Fewer tickets"
                      onClick={() => setQty((q) => Math.max(1, q - 1))}
                      disabled={qty <= 1 || busy}
                    >
                      <Minus size={15} />
                    </button>
                    <span aria-live="polite">{qty}</span>
                    <button
                      type="button"
                      aria-label="More tickets"
                      onClick={() => setQty((q) => Math.min(MAX_QTY, q + 1))}
                      disabled={qty >= MAX_QTY || busy}
                    >
                      <Plus size={15} />
                    </button>
                  </div>
                </div>
              )}

              {!isBus && item.tiers && item.tiers.length > 0 && (
                <label className="lum-field">
                  <span>Ticket type</span>
                  <select value={tierIdx} onChange={(e) => setTierIdx(Number(e.target.value))} disabled={busy}>
                    {item.tiers.map((t, i) => (
                      <option key={t.name} value={i}>
                        {t.name} — {formatMoney(t.price, t.currency)}
                        {t.remaining !== undefined ? ` (${t.remaining} left)` : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {confirmed ? (
                <div className="lum-email-confirmed">
                  <div>
                    <small>Ticket will be sent to</small>
                    <strong>{confirmed.email} ✓</strong>
                  </div>
                  <button type="button" className="lum-link-button" onClick={changeEmail} disabled={busy}>
                    Change
                  </button>
                </div>
              ) : challenge ? (
                <>
                  <p className="lum-form-hint">
                    We emailed a 6-digit code to {challenge.maskedEmail}. Enter it to confirm this is your email.
                  </p>
                  <label className="lum-field">
                    <span>Confirmation code</span>
                    <input
                      className="lum-code-input"
                      type="text"
                      required
                      autoFocus
                      autoComplete="one-time-code"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                      placeholder="123456"
                      disabled={busy}
                    />
                  </label>
                  <div className="lum-email-actions">
                    <button type="button" className="lum-link-button" onClick={resendCode} disabled={busy || resendIn > 0}>
                      {resendIn > 0 ? `Resend code in ${resendIn}s` : "Resend code"}
                    </button>
                    <button type="button" className="lum-link-button" onClick={changeEmail} disabled={busy}>
                      Use a different email
                    </button>
                  </div>
                </>
              ) : (
                <label className="lum-field">
                  <span>
                    Email <em>— we&apos;ll send a code to confirm it, then your ticket</em>
                  </span>
                  <input
                    type="email"
                    required
                    autoComplete="email"
                    inputMode="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    disabled={busy}
                  />
                </label>
              )}

              {confirmed && (hosted ? (
                <p className="lum-form-hint">
                  You&apos;ll continue to PayChangu&apos;s secure page to pay with TNM Mpamba, Airtel Money or a bank card.
                </p>
              ) : (
                <label className="lum-field">
                  <span>Pay with</span>
                  <select value={method} onChange={(e) => setMethod(e.target.value as PayMethod)} disabled={busy}>
                    <option value="tnm">TNM Mpamba</option>
                    <option value="airtel">Airtel Money</option>
                    <option value="card">Bank card</option>
                  </select>
                </label>
              ))}
              {confirmed && !hosted && method !== "card" && (
                <label className="lum-field">
                  <span>Mobile money number <em>— you&apos;ll get a PIN prompt</em></span>
                  <input
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel"
                    required
                    value={payPhone}
                    onChange={(e) => setPayPhone(e.target.value)}
                    placeholder="0999 000 000"
                    disabled={busy}
                  />
                </label>
              )}

              {error && <p className="lum-form-error" role="alert">{error}</p>}
              {payNote && <p className="lum-form-notice" role="status">{payNote}</p>}
              {cardUrl && busy && (
                <a className="lum-link-button" href={cardUrl} target="_blank" rel="noopener noreferrer">
                  Payment page didn&apos;t open? Click here
                </a>
              )}

              <button className="lum-button-gold lum-submit" disabled={busy}>
                {busy ? <Loader2 className="lum-spin" size={16} /> : null}
                <span>
                  {busy
                    ? "Processing…"
                    : confirmed
                      ? `Pay ${formatMoney(total, item.currency)}`
                      : challenge
                        ? "Confirm email"
                        : "Send confirmation code"}
                </span>
              </button>
              <p className="lum-form-fineprint">
                No account or password needed. We confirm your email so your ticket reaches the right person, then email it as soon as your payment is confirmed.
              </p>
            </form>
          )}
        </>
      )}
    </div>
  );
}
