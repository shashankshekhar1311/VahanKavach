"use client";

import { useState } from "react";
import { CreditCard, X } from "lucide-react";
import { useAuth } from "@/components/auth/AuthProvider";
import { Spinner } from "@/components/ui/Spinner";
import {
  PURPOSE_BILLING,
  buildBillingConsentLabel,
  grantMyConsentPurpose,
} from "@/lib/consent";
import {
  ANNUAL_PREPAID_RUPEES_PER_VEHICLE,
  prorateExpandSeatRupees,
} from "@/lib/pricing";
import { loadRazorpayCheckout } from "@/lib/razorpay";
import { supabase } from "@/lib/supabase";

interface AddProSeatBannerProps {
  /** Seats already on the Pro plan. */
  coveredSeats: number;
  /** Total seats required after this add (usually garage + 1). */
  seatsNeeded: number;
  /** Shared Pro period end — late seats cover only until this date. */
  periodEnd?: string | null;
  onDismiss: () => void;
  /** Called after seats are expanded (mock or paid). */
  onActivated: () => void | Promise<void>;
  onSeeOtherPlans?: () => void;
}

/**
 * Mid-cycle Pro expand: charge rounded ₹ for remaining days only;
 * new seats share the same renewal date (no fresh full year).
 */
export function AddProSeatBanner({
  coveredSeats,
  seatsNeeded,
  periodEnd,
  onDismiss,
  onActivated,
  onSeeOtherPlans,
}: AddProSeatBannerProps) {
  const { user, profile } = useAuth();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [billingConsent, setBillingConsent] = useState(false);

  const needed = Math.max(seatsNeeded, coveredSeats + 1, 1);
  const extra = Math.max(1, needed - Math.max(coveredSeats, 0));
  const quote = prorateExpandSeatRupees(extra, periodEnd);
  const coveredLabel = periodEnd
    ? new Date(periodEnd).toLocaleDateString("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
      })
    : null;

  async function handleAddSeats() {
    if (!user) return;
    if (!billingConsent) {
      setMessage("Accept billing consent to continue.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await grantMyConsentPurpose(PURPOSE_BILLING);
      const { data, error } = await supabase.functions.invoke(
        "create-billing-checkout",
        {
          body: {
            vehicleQty: needed,
            mode: "expand_seats",
          },
        },
      );
      const payload = data as {
        success?: boolean;
        error?: string;
        data?: {
          mock?: boolean;
          orderId?: string;
          amountPaise?: number;
          keyId?: string;
          description?: string;
          message?: string;
          mode?: string;
          extraSeats?: number;
          vehicleQty?: number;
          amountRupees?: number;
          daysRemaining?: number;
        };
      } | null;

      if (error) throw new Error(payload?.error || error.message);
      if (!payload?.success || !payload.data) {
        throw new Error(payload?.error ?? "Checkout failed");
      }

      const charged = payload.data.amountRupees ?? quote.rupees;

      if (payload.data.mock) {
        setMessage(
          payload.data.message ??
            `Added ${extra} seat(s) for ₹${charged} — continuing Protect…`,
        );
        await onActivated();
        return;
      }

      await loadRazorpayCheckout();
      if (!window.Razorpay) throw new Error("Razorpay unavailable");

      const rzp = new window.Razorpay({
        key: payload.data.keyId,
        amount: payload.data.amountPaise,
        currency: "INR",
        name: "VahanKavach",
        description:
          payload.data.description ??
          `Add ${extra} Pro seat(s) · ₹${charged}`,
        order_id: payload.data.orderId,
        prefill: {
          email: user.email ?? undefined,
          contact: profile?.phone_number ?? undefined,
        },
        handler: () => {
          setMessage("Payment received — updating seats…");
          window.setTimeout(() => {
            void onActivated();
          }, 2500);
        },
        modal: {
          ondismiss: () => setBusy(false),
        },
      });
      rzp.open();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Checkout failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-3"
      role="status"
      aria-label="Add Pro seats"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-zinc-100">
            Add {extra} Pro seat{extra > 1 ? "s" : ""} · ₹{quote.rupees}
          </p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-400">
            {quote.daysRemaining > 0 && coveredLabel ? (
              <>
                Rounded for {quote.daysRemaining} day
                {quote.daysRemaining > 1 ? "s" : ""} left until {coveredLabel}{" "}
                (₹{ANNUAL_PREPAID_RUPEES_PER_VEHICLE}/yr × {extra} ×{" "}
                {quote.daysRemaining}/{quote.periodDays}). Same renewal as your
                plan — not a new full year.
              </>
            ) : (
              <>
                Expand to {needed} seats at ₹
                {ANNUAL_PREPAID_RUPEES_PER_VEHICLE}/vehicle/year.
              </>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded-lg p-1 text-zinc-500 transition hover:bg-zinc-900 hover:text-zinc-200"
          aria-label="Dismiss"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <label
        htmlFor="billing-consent-add-seat"
        className="mt-2.5 flex cursor-pointer items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-2"
      >
        <input
          id="billing-consent-add-seat"
          type="checkbox"
          checked={billingConsent}
          disabled={busy || !user}
          onChange={(e) => {
            setMessage(null);
            setBillingConsent(e.target.checked);
          }}
          className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-zinc-600 bg-zinc-900 text-safety focus:ring-safety"
        />
        <span className="text-[11px] leading-snug text-zinc-400">
          {buildBillingConsentLabel()}
        </span>
      </label>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy || !user || !billingConsent}
          onClick={() => void handleAddSeats()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-safety px-3 py-1.5 text-[11px] font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
        >
          {busy ? (
            <Spinner className="h-3.5 w-3.5" />
          ) : (
            <CreditCard className="h-3.5 w-3.5" />
          )}
          {busy ? "Opening checkout…" : `Pay ₹${quote.rupees} · add seat`}
        </button>
        {onSeeOtherPlans ? (
          <button
            type="button"
            disabled={busy}
            onClick={onSeeOtherPlans}
            className="rounded-lg px-2 py-1.5 text-[11px] font-medium text-zinc-400 transition hover:text-zinc-200 disabled:opacity-50"
          >
            Other plans
          </button>
        ) : null}
      </div>

      {message ? (
        <p className="mt-2 text-[11px] text-zinc-400">{message}</p>
      ) : null}
    </section>
  );
}
