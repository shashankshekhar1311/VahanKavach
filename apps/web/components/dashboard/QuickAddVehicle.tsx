"use client";

import { useEffect, useState, type FormEvent } from "react";
import { ChevronDown, FlaskConical, Plus, ShieldPlus, X } from "lucide-react";
import { buildVehicleConsentLabel } from "@/lib/consent";
import {
  formatRegDisplay,
  isValidChassisLast5,
  isValidRegNumber,
} from "@/lib/registration";
import { Spinner } from "@/components/ui/Spinner";

/** Sandbox mock fixtures — chassis last-5 must match MockVehicleProvider. */
export const SANDBOX_TEST_VEHICLES = [
  {
    regNumber: "KA01AB1234",
    chassisLast5: "A1B2C",
    label: "Clean — valid PUC (180d)",
  },
  {
    regNumber: "KA02CD5678",
    chassisLast5: "C3D4E",
    label: "Urgent — expired PUC + 2 ANPR + RC unlinked",
  },
  {
    regNumber: "DL01EF9012",
    chassisLast5: "E5F6G",
    label: "Warning — PUC in 3 days + parking",
  },
  {
    regNumber: "BR06XY9999",
    chassisLast5: "B1H2R",
    label: "Bihar — RC mobile/Aadhaar not seeded",
  },
] as const;

interface QuickAddVehicleProps {
  onProtect: (regNumber: string, chassisLast5: string) => Promise<void>;
  busy?: boolean;
  /** When true, show only a compact "Add vehicle" control until opened. */
  collapsed?: boolean;
  defaultOpen?: boolean;
}

function normalizeChassisInput(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
}

export function QuickAddVehicle({
  onProtect,
  busy = false,
  collapsed = false,
  defaultOpen = true,
}: QuickAddVehicleProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [value, setValue] = useState("");
  const [chassis, setChassis] = useState("");
  const [consentRc, setConsentRc] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testMenuOpen, setTestMenuOpen] = useState(false);
  const showSandboxTools =
    process.env.NEXT_PUBLIC_ENVIRONMENT === "staging" ||
    process.env.NEXT_PUBLIC_ENABLE_SANDBOX_FIXTURES === "true";

  useEffect(() => {
    if (collapsed) setOpen(false);
  }, [collapsed]);

  const regDisplay = formatRegDisplay(value) || "[REG_NO]";
  const consentLabel = buildVehicleConsentLabel(regDisplay);
  const canSubmit =
    !busy &&
    value.trim().length > 0 &&
    chassis.length === 5 &&
    consentRc;

  function loadTestVehicle(fixture: (typeof SANDBOX_TEST_VEHICLES)[number]) {
    setError(null);
    setValue(fixture.regNumber);
    setChassis(fixture.chassisLast5);
    setConsentRc(true);
    setTestMenuOpen(false);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (!consentRc) {
      setError("Consent is required before Protect.");
      return;
    }

    if (!isValidRegNumber(value)) {
      setError("Enter a valid plate like KA 01 AB 1234 or 22 BH 1234 AA");
      return;
    }

    const chassisLast5 = normalizeChassisInput(chassis);
    if (!isValidChassisLast5(chassisLast5)) {
      setError("Enter the last 5 characters of the chassis number from your RC.");
      return;
    }

    try {
      await onProtect(value, chassisLast5);
      setValue("");
      setChassis("");
      setConsentRc(false);
      setError(null);
      if (collapsed) setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Protect failed");
    }
  }

  if (collapsed && !open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-zinc-700 bg-zinc-900/40 px-3 py-2.5 text-sm font-medium text-zinc-300 transition hover:border-safety/40 hover:bg-zinc-900 hover:text-safety"
      >
        <Plus className="h-4 w-4" />
        Add vehicle
      </button>
    );
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-3.5 shadow-sm shadow-black/20"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-zinc-500">
            {collapsed ? "Add vehicle" : "Protect a vehicle"}
          </p>
          <p className="mt-0.5 text-[11px] text-zinc-600">
            Plate + chassis last 5 from your RC
          </p>
        </div>
        <div className="flex items-center gap-1">
          {showSandboxTools ? (
            <div className="relative">
              <button
                type="button"
                disabled={busy}
                onClick={() => setTestMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-zinc-400 transition hover:border-safety/40 hover:text-safety disabled:opacity-50"
              >
                <FlaskConical className="h-3 w-3" />
                Test
                <ChevronDown className="h-3 w-3" />
              </button>
              {testMenuOpen ? (
                <div className="absolute right-0 z-20 mt-1 w-64 overflow-hidden rounded-xl border border-zinc-700 bg-zinc-950 shadow-xl">
                  {SANDBOX_TEST_VEHICLES.map((f) => (
                    <button
                      key={f.regNumber}
                      type="button"
                      role="option"
                      aria-selected={false}
                      className="block w-full px-3 py-2 text-left text-[11px] text-zinc-300 hover:bg-zinc-900"
                      onClick={() => loadTestVehicle(f)}
                    >
                      <span className="font-mono text-safety">{f.regNumber}</span>
                      <span className="mt-0.5 block text-zinc-500">{f.label}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {collapsed ? (
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              aria-label="Close"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="space-y-2.5">
        <div>
          <label
            htmlFor="protect-reg"
            className="mb-1 block text-[10px] font-medium uppercase tracking-wide text-zinc-500"
          >
            Registration
          </label>
          <input
            id="protect-reg"
            type="text"
            inputMode="text"
            autoCapitalize="characters"
            autoComplete="off"
            placeholder="KA 01 AB 1234"
            value={formatRegDisplay(value) || value}
            disabled={busy}
            onChange={(e) => {
              setError(null);
              setValue(e.target.value.toUpperCase());
            }}
            className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3.5 py-3 font-mono text-base tracking-wide text-zinc-100 placeholder:font-sans placeholder:tracking-normal placeholder:text-zinc-600 focus:border-safety focus:outline-none focus:ring-1 focus:ring-safety disabled:opacity-60"
          />
        </div>
        <div>
          <label
            htmlFor="protect-chassis"
            className="mb-1 block text-[10px] font-medium uppercase tracking-wide text-zinc-500"
          >
            Chassis last 5
          </label>
          <input
            id="protect-chassis"
            type="text"
            inputMode="text"
            autoCapitalize="characters"
            autoComplete="off"
            placeholder="e.g. A1B2C"
            value={chassis}
            disabled={busy}
            maxLength={5}
            onChange={(e) => {
              setError(null);
              setChassis(normalizeChassisInput(e.target.value));
            }}
            className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3.5 py-3 font-mono text-base tracking-[0.2em] text-zinc-100 placeholder:font-sans placeholder:tracking-normal placeholder:text-zinc-600 focus:border-safety focus:outline-none focus:ring-1 focus:ring-safety disabled:opacity-60"
          />
        </div>

        <label
          htmlFor="dpdp-consent-rc"
          className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/80 px-3 py-2.5"
        >
          <input
            id="dpdp-consent-rc"
            type="checkbox"
            checked={consentRc}
            disabled={busy}
            onChange={(e) => {
              setError(null);
              setConsentRc(e.target.checked);
            }}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-zinc-600 bg-zinc-900 text-safety focus:ring-safety"
          />
          <span className="text-[11px] leading-snug text-zinc-400">
            {consentLabel}
          </span>
        </label>

        <button
          type="submit"
          disabled={!canSubmit}
          className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-safety px-3 py-3.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50 active:scale-[0.98]"
        >
          {busy ? (
            <Spinner className="h-4 w-4" />
          ) : (
            <ShieldPlus className="h-4 w-4" />
          )}
          Protect vehicle
        </button>
      </div>

      <p className="mt-2 px-0.5 text-[10px] leading-relaxed text-zinc-600">
        We only store the last 5 chassis characters — never full VIN, engine, or
        address. Alerts and billing consents are asked when you connect Telegram
        or pay.
        {showSandboxTools ? " Use Test for sandbox fixtures." : ""}
      </p>

      {error && (
        <p className="mt-1 px-0.5 text-xs text-emergency" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
