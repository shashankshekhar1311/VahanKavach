"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { useAuth } from "@/components/auth/AuthProvider";
import { MobileShell } from "@/components/ui/MobileShell";
import { Spinner } from "@/components/ui/Spinner";
import { DashboardHeader } from "./DashboardHeader";
import {
  PricingModal,
  type CheckoutTier,
} from "@/components/PricingModal";
import {
  BillingPanel,
  type BillingSnapshot,
} from "./BillingPanel";
import { AddProSeatBanner } from "./AddProSeatBanner";
import { InstallAppBanner } from "./InstallAppBanner";
import { NotificationPreferences } from "./NotificationPreferences";
import { PlansStrip } from "./PlansStrip";
import { QuickAddVehicle } from "./QuickAddVehicle";
import { VehicleCard } from "./VehicleCard";
import { ChallanDrawer } from "./ChallanDrawer";

import { CONSENT_TEXT_VERSION } from "@/lib/consent";
import { toStoredRegNumber } from "@/lib/registration";
import { recordSecurityEvent } from "@/lib/security-events";
import { supabase } from "@/lib/supabase";
import type {
  Challan,
  SyncVehicleApiResponse,
  Vehicle,
  VehicleWithChallans,
} from "@/lib/types";

export function GarageDashboard() {
  const { profile, refreshProfile, signOut, user } = useAuth();
  const router = useRouter();
  const [vehicles, setVehicles] = useState<VehicleWithChallans[]>([]);
  const [loading, setLoading] = useState(true);
  const [protecting, setProtecting] = useState(false);
  const [refreshingReg, setRefreshingReg] = useState<string | null>(null);
  const [releasingId, setReleasingId] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [drawerVehicle, setDrawerVehicle] = useState<Vehicle | null>(null);
  const [billingQtyHint, setBillingQtyHint] = useState<number | undefined>();
  const [pricingOpen, setPricingOpen] = useState(false);
  const [pricingTier, setPricingTier] = useState<CheckoutTier>("pro_annual");
  const [showPlans, setShowPlans] = useState(false);
  const [showAddSeat, setShowAddSeat] = useState(false);
  const [pendingProtect, setPendingProtect] = useState<{
    regNumber: string;
    chassisLast5: string;
  } | null>(null);
  const [billing, setBilling] = useState<BillingSnapshot | null>(null);

  const isSubscribed = Boolean(profile?.is_pro || billing?.isActive);
  const hasVehicles = vehicles.length > 0;

  function openPlans(tier: CheckoutTier = "pro_annual") {
    setPricingTier(tier);
    setPricingOpen(true);
  }

  function isEntitlementBanner(message: string): boolean {
    return /live vahan|scan credit|paid plan|adhoc|fleet pass|kavach pro|payment required/i.test(
      message,
    );
  }

  /** Active Pro/trial with seat inventory — expand same plan, don't re-pick tiers. */
  function hasProSeatPlan(): boolean {
    return Boolean(
      profile?.is_pro ||
        (billing?.isActive && (billing.vehicleQty > 0 || billing.status === "trial")),
    );
  }

  const onBillingSnapshot = useCallback((snap: BillingSnapshot) => {
    setBilling(snap);
  }, []);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    void (async () => {
      const [{ data: subRow }, { data: ents }] = await Promise.all([
        supabase
          .from("subscriptions")
          .select("status, vehicle_qty, trial_ends_at, current_period_end")
          .eq("user_id", user.id)
          .maybeSingle(),
        supabase
          .from("vehicle_entitlements")
          .select("vehicle_id, active_until")
          .eq("user_id", user.id),
      ]);
      if (cancelled) return;
      const now = Date.now();
      const periodEnd =
        (subRow as { current_period_end?: string | null; trial_ends_at?: string | null } | null)
          ?.current_period_end ??
        (subRow as { trial_ends_at?: string | null } | null)?.trial_ends_at ??
        null;
      const periodOk =
        Boolean(periodEnd) && new Date(periodEnd!).getTime() > now;
      const status =
        (subRow as { status?: string } | null)?.status ?? null;
      const isActive =
        Boolean(profile?.is_pro) ||
        (periodOk &&
          (status === "active" || status === "trial" || status === "past_due"));
      const entitled = (
        (ents ?? []) as Array<{ active_until: string }>
      ).filter((e) => new Date(e.active_until).getTime() > now).length;
      setBilling({
        isActive,
        status,
        vehicleQty:
          (subRow as { vehicle_qty?: number } | null)?.vehicle_qty ?? 0,
        entitled,
        periodEnd,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [user, profile?.is_pro, vehicles.length]);

  const loadGarage = useCallback(async () => {
    if (!user) return;

    const { data: vehicleRows, error: vehicleError } = await supabase
      .from("vehicles")
      .select(
        "id, user_id, reg_number, maker_model, fuel_type, puc_expiry_date, insurance_expiry_date, fitness_expiry_date, registration_date, insurance_company, insurance_policy_number, puc_number, vehicle_class, rto, rc_status, fastag_status, fastag_bank, last_polled_at, cached_until, is_verified_owner, rc_mobile_linked, rc_aadhaar_linked, rc_contact_warning, created_at",
      )
      .eq("user_id", user.id)
      .order("created_at", { ascending: true });

    if (vehicleError) {
      setBanner(vehicleError.message);
      setLoading(false);
      return;
    }

    // Never select chassis/engine last-5 over PostgREST — keep client payloads redacted.
    const list: Vehicle[] = (vehicleRows ?? []).map((row) => ({
      ...(row as Omit<Vehicle, "chassis_last_5" | "engine_last_5">),
      chassis_last_5: null,
      engine_last_5: null,
    }));
    if (list.length === 0) {
      setVehicles([]);
      setLoading(false);
      return;
    }

    const ids = list.map((v) => v.id);
    const { data: challanRows, error: challanError } = await supabase
      .from("challans")
      .select("*")
      .in("vehicle_id", ids);

    if (challanError) {
      setBanner(challanError.message);
    }

    const challans = (challanRows ?? []) as Challan[];
    setVehicles(
      list.map((v) => ({
        ...v,
        challans: challans.filter((c) => c.vehicle_id === v.id),
      })),
    );
    setLoading(false);
  }, [user]);

  useEffect(() => {
    void loadGarage();
  }, [loadGarage]);

  async function invokeSync(
    regInput: string,
    options: {
      forceRefresh?: boolean;
      mode?: "claim" | "refresh" | "challan_refresh";
      challanRefresh?: boolean;
      chassisLast5?: string;
      /** Must be true only after UI checkbox — never inferred from mode alone. */
      consentAccepted?: boolean;
    } = {},
  ) {
    const regNumber = toStoredRegNumber(regInput) ?? regInput;
    const isClaim =
      options.mode === "claim" || Boolean(options.chassisLast5);
    const { data, error } = await supabase.functions.invoke("sync-vehicle", {
      body: {
        regNumber,
        forceRefresh: options.forceRefresh ?? false,
        mode: options.mode,
        challanRefresh: options.challanRefresh ?? options.mode === "challan_refresh",
        chassisLast5: options.chassisLast5,
        ...(isClaim
          ? {
              consentAccepted: options.consentAccepted === true,
              consentRcLookup: options.consentAccepted === true,
              consentTextVersion: CONSENT_TEXT_VERSION,
            }
          : {}),
      },
    });

    let payload = data as SyncVehicleApiResponse | null;

    if (error) {
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === "function") {
        try {
          payload = (await ctx.json()) as SyncVehicleApiResponse;
        } catch {
          /* keep payload as-is */
        }
      }
      throw new Error(
        payload?.error || error.message || "sync-vehicle failed",
      );
    }

    if (!payload?.success) {
      throw new Error(payload?.error ?? "Could not sync vehicle");
    }

    return payload;
  }

  async function handleProtect(
    regNumber: string,
    chassisLast5: string,
    opts?: { isRetry?: boolean },
  ) {
    setProtecting(true);
    setBanner(null);
    try {
      // Option C: RC consent only on Protect; alerts/billing asked just-in-time elsewhere.
      await invokeSync(regNumber, {
        mode: "claim",
        chassisLast5,
        forceRefresh: false,
        consentAccepted: true,
      });
      setPendingProtect(null);
      setShowAddSeat(false);
      setBanner(
        opts?.isRetry
          ? "Seat added — vehicle claimed and protected."
          : "Vehicle claimed and protected — compliance synced.",
      );
      await loadGarage();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Protect failed";
      const qtyMatch = message.match(/vehicle #(\d+)/i);
      const seatsNeeded = qtyMatch
        ? Number(qtyMatch[1])
        : vehicles.length + 1;
      setBillingQtyHint(seatsNeeded);

      if (isEntitlementBanner(message)) {
        setBanner(null);
        setPendingProtect({ regNumber, chassisLast5 });
        if (hasProSeatPlan()) {
          setShowAddSeat(true);
          setShowPlans(false);
        } else {
          setShowPlans(true);
          setShowAddSeat(false);
        }
      } else {
        setBanner(message);
        if (!opts?.isRetry) setPendingProtect(null);
      }
      if (!opts?.isRetry) throw err;
    } finally {
      setProtecting(false);
    }
  }

  async function retryPendingProtectAfterSeats() {
    setShowAddSeat(false);
    await refreshProfile();
    const pending = pendingProtect;
    if (!pending) {
      setBanner("Pro seats updated — try Protect again on the new vehicle.");
      return;
    }
    setBanner("Seats updated — finishing Protect…");
    await handleProtect(pending.regNumber, pending.chassisLast5, {
      isRetry: true,
    });
  }

  async function handleRefresh(regNumber: string) {
    setRefreshingReg(regNumber);
    setBanner(null);
    try {
      await invokeSync(regNumber, { mode: "refresh", forceRefresh: true });
      await invokeSync(regNumber, {
        mode: "challan_refresh",
        challanRefresh: true,
        forceRefresh: false,
      });
      setBanner("Compliance refreshed from upstream.");
      await loadGarage();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Refresh failed");
    } finally {
      setRefreshingReg(null);
    }
  }

  async function handleRelease(vehicle: Vehicle) {
    setReleasingId(vehicle.id);
    setBanner(null);
    try {
      const { error } = await supabase.rpc("release_owned_vehicle", {
        p_vehicle_id: vehicle.id,
      });
      if (error) throw error;
      setBanner(
        `${vehicle.reg_number} released. A new owner can now claim it with chassis proof.`,
      );
      await loadGarage();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Release failed");
    } finally {
      setReleasingId(null);
    }
  }

  async function handleRefreshAll() {
    setLoading(true);
    setBanner(null);
    try {
      for (const v of vehicles) {
        await invokeSync(v.reg_number, { mode: "refresh", forceRefresh: true });
        await invokeSync(v.reg_number, {
          mode: "challan_refresh",
          challanRefresh: true,
          forceRefresh: false,
        });
      }
      await loadGarage();
      setBanner(
        vehicles.length > 0
          ? "All vehicles force-synced."
          : "Garage is empty — add a registration.",
      );
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Sync failed");
      setLoading(false);
    }
  }

  async function handleSignOut() {
    await signOut();
    router.replace("/login");
  }

  const drawerChallans =
    vehicles.find((v) => v.id === drawerVehicle?.id)?.challans ?? [];

  const vehicleList = loading ? (
    <div className="flex justify-center py-16">
      <Spinner className="h-8 w-8 text-safety" />
    </div>
  ) : vehicles.length === 0 ? (
    <div className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 px-4 py-12 text-center">
      <p className="text-sm font-medium text-zinc-300">No vehicles yet</p>
      <p className="mx-auto mt-1.5 max-w-[16rem] text-xs leading-relaxed text-zinc-500">
        {isSubscribed
          ? "Add a registration to start monitoring."
          : "Protect a plate above — free tier tracks dates; live sync needs a plan."}
      </p>
    </div>
  ) : (
    <div className="flex flex-col gap-4">
      {vehicles.map((vehicle) => (
        <VehicleCard
          key={vehicle.id}
          vehicle={vehicle}
          challans={vehicle.challans}
          refreshing={refreshingReg === vehicle.reg_number}
          releasing={releasingId === vehicle.id}
          onRefresh={(reg) => void handleRefresh(reg)}
          onRelease={(v) => void handleRelease(v)}
          onViewChallans={setDrawerVehicle}
        />
      ))}
    </div>
  );

  return (
    <MobileShell>
      <DashboardHeader profile={profile} onSignOut={handleSignOut} />

      <div className="mt-5 flex flex-col gap-5">
        <InstallAppBanner />

        {banner && (
          <p
            className="rounded-xl border border-zinc-800 bg-zinc-900/80 px-3.5 py-2.5 text-xs leading-relaxed text-zinc-300"
            role="status"
          >
            {banner}
          </p>
        )}

        {profile && profile.age_attested_adult === false ? (
          <div
            className="rounded-xl border border-amber-warn/40 bg-amber-warn/10 px-3.5 py-3 text-xs leading-relaxed text-amber-100"
            role="status"
          >
            <p className="font-semibold">Confirm you are 18 or older</p>
            <p className="mt-1 text-amber-100/80">
              Required before Protecting a vehicle (DPDP minor protection).
            </p>
            <button
              type="button"
              className="mt-2 rounded-lg bg-amber-warn px-3 py-1.5 text-[11px] font-semibold text-zinc-950"
              onClick={() => {
                void (async () => {
                  const { error } = await supabase.rpc("attest_adult_age");
                  if (error) {
                    setBanner(error.message);
                    return;
                  }
                  await recordSecurityEvent({
                    eventType: "AGE_ATTEST",
                    channel: "unknown",
                  });
                  await refreshProfile();
                  setBanner("Age attestation recorded.");
                })();
              }}
            >
              I am 18 or older
            </button>
          </div>
        ) : null}

        {showAddSeat && isSubscribed ? (
          <AddProSeatBanner
            coveredSeats={billing?.vehicleQty ?? 0}
            seatsNeeded={
              billingQtyHint ?? Math.max(vehicles.length + 1, 1)
            }
            periodEnd={billing?.periodEnd}
            onDismiss={() => {
              setShowAddSeat(false);
              setPendingProtect(null);
            }}
            onActivated={() => retryPendingProtectAfterSeats()}
            onSeeOtherPlans={() => {
              setShowAddSeat(false);
              setShowPlans(true);
            }}
          />
        ) : null}

        {(showPlans || !isSubscribed) && !showAddSeat ? (
          <PlansStrip
            title={showPlans ? "Live sync needs a plan" : "Plans"}
            subtitle={
              showPlans
                ? "Free tracking stays on. Pick a credit or pass for live VAHAN sync."
                : "₹19/credit · ₹99/vehicle/7d · ₹399/vehicle/yr — challan every 10 days, alert if found."
            }
            busy={protecting}
            onSelect={(tier) => openPlans(tier)}
          />
        ) : null}

        {isSubscribed ? (
          <>
            <BillingPanel
              vehicleCount={vehicles.length}
              suggestedQty={billingQtyHint}
              mode="manage"
              onSnapshot={onBillingSnapshot}
            />

            <QuickAddVehicle
              onProtect={handleProtect}
              busy={protecting}
              collapsed={hasVehicles}
              defaultOpen={!hasVehicles}
            />

            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-zinc-200">
                  Your vehicles
                  {hasVehicles ? (
                    <span className="ml-1.5 font-normal text-zinc-500">
                      ({vehicles.length})
                    </span>
                  ) : null}
                </h2>
                {hasVehicles ? (
                  <button
                    type="button"
                    onClick={() => void handleRefreshAll()}
                    disabled={loading || protecting}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-zinc-400 transition hover:bg-zinc-800 hover:text-safety disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
                    />
                    Refresh all
                  </button>
                ) : null}
              </div>
              {vehicleList}
            </section>

            <NotificationPreferences profile={profile} />
          </>
        ) : (
          <>
            <QuickAddVehicle
              onProtect={handleProtect}
              busy={protecting}
              collapsed={false}
              defaultOpen
            />

            <NotificationPreferences profile={profile} />

            <section className="space-y-3">
              <div className="flex items-center justify-between pt-0.5">
                <h2 className="text-sm font-semibold text-zinc-300">
                  Your vehicles
                </h2>
                {hasVehicles ? (
                  <button
                    type="button"
                    onClick={() => void handleRefreshAll()}
                    disabled={loading || protecting}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-zinc-400 transition hover:bg-zinc-800 hover:text-safety disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
                    />
                    Refresh all
                  </button>
                ) : null}
              </div>
              {vehicleList}
            </section>
          </>
        )}
      </div>

      <ChallanDrawer
        open={drawerVehicle !== null}
        onClose={() => setDrawerVehicle(null)}
        vehicle={drawerVehicle}
        challans={drawerChallans}
        onPaidExternally={() => void loadGarage()}
      />

      <PricingModal
        open={pricingOpen}
        onClose={() => setPricingOpen(false)}
        initialTier={pricingTier}
        vehicleQty={Math.max(vehicles.length, billingQtyHint ?? 1, 1)}
        onActivated={(tier) => {
          void refreshProfile();
          setPricingOpen(false);
          setShowPlans(false);
          setShowAddSeat(false);
          setBanner(
            tier === "pro_annual"
              ? "Kavach Pro activated — annual cover is on."
              : tier === "fleet_pass"
                ? "Fleet Pass activated — 7-day live sync window started."
                : "Ad-hoc credit added — try Protect again.",
          );
        }}
      />
    </MobileShell>
  );
}
