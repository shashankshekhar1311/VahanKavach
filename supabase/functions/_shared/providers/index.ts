/**
 * Vehicle data provider factory.
 *
 * Canonical switch (one secret):
 *   VEHICLE_PROVIDER=surepass | deepvue | apisathi | mock | setu
 *
 * Aliases accepted: SUREPASS_PROD, DEEPVUE_PROD, APISATHI_PROD, SETU_PROD, MOCK
 * Compat fallbacks (only if VEHICLE_PROVIDER is unset):
 *   RC_PROVIDER, then VEHICLE_PROVIDER_MODE
 * Deprecated: USE_MOCK_PROVIDER=true is treated as mock only when no switch is set.
 */

import type { IVehicleDataProvider } from '../types.ts';
import { ApisathiProvider } from './apisathi.provider.ts';
import { DeepvueProvider } from './deepvue.provider.ts';
import { MockVehicleProvider } from './mock.provider.ts';
import { SetuProvider } from './setu.provider.ts';
import { SurepassProvider } from './surepass.provider.ts';
import { safeLog } from './resilience.ts';

export type VehicleProviderMode =
  | 'mock'
  | 'surepass'
  | 'setu'
  | 'deepvue'
  | 'apisathi';

export class VehicleProviderConfigError extends Error {
  readonly status = 500;
  constructor(message: string) {
    super(message);
    this.name = 'VehicleProviderConfigError';
  }
}

function modeFromRaw(raw: string): VehicleProviderMode | null {
  const v = raw.trim().toUpperCase();
  if (v === 'SUREPASS' || v === 'SUREPASS_PROD') return 'surepass';
  if (v === 'SETU' || v === 'SETU_PROD') return 'setu';
  if (v === 'DEEPVUE' || v === 'DEEPVUE_PROD') return 'deepvue';
  if (v === 'APISATHI' || v === 'APISATHI_PROD') return 'apisathi';
  if (v === 'MOCK') return 'mock';
  return null;
}

function readSwitch(name: string): string {
  return (Deno.env.get(name) ?? '').trim();
}

export function resolveVehicleProviderMode(): VehicleProviderMode {
  const primary = readSwitch('VEHICLE_PROVIDER');
  if (primary) {
    const mode = modeFromRaw(primary);
    if (!mode) {
      throw new VehicleProviderConfigError(
        `Unknown VEHICLE_PROVIDER="${primary}". Use surepass | deepvue | apisathi | mock | setu.`,
      );
    }
    safeLog('vehicle provider switch', { source: 'VEHICLE_PROVIDER', mode });
    return mode;
  }

  const rcProvider = readSwitch('RC_PROVIDER');
  if (rcProvider) {
    const mode = modeFromRaw(rcProvider);
    if (!mode) {
      throw new VehicleProviderConfigError(
        `Unknown RC_PROVIDER="${rcProvider}". Use surepass | deepvue | apisathi | mock | setu.`,
      );
    }
    safeLog('vehicle provider switch', { source: 'RC_PROVIDER', mode });
    return mode;
  }

  const legacyMode = readSwitch('VEHICLE_PROVIDER_MODE');
  if (legacyMode) {
    const mode = modeFromRaw(legacyMode);
    if (!mode) {
      throw new VehicleProviderConfigError(
        `Unknown VEHICLE_PROVIDER_MODE="${legacyMode}". Prefer VEHICLE_PROVIDER=surepass|deepvue|apisathi|mock.`,
      );
    }
    safeLog('vehicle provider switch', {
      source: 'VEHICLE_PROVIDER_MODE',
      mode,
    });
    return mode;
  }

  const legacyMock =
    (Deno.env.get('USE_MOCK_PROVIDER') ?? '').trim().toLowerCase() === 'true';
  if (legacyMock) {
    safeLog('vehicle provider switch', {
      source: 'USE_MOCK_PROVIDER',
      mode: 'mock',
    });
    return 'mock';
  }

  return 'mock';
}

/**
 * Resolve the active vehicle data provider (with retry/circuit inside adapters).
 */
export function createVehicleDataProvider(): IVehicleDataProvider {
  const mode = resolveVehicleProviderMode();
  safeLog('vehicle provider selected', { mode });

  switch (mode) {
    case 'surepass':
      return new SurepassProvider();
    case 'setu':
      return new SetuProvider();
    case 'deepvue':
      return new DeepvueProvider();
    case 'apisathi':
      return new ApisathiProvider();
    case 'mock':
    default:
      return new MockVehicleProvider();
  }
}

/** Base URL used for health latency probes (no credentials). */
export function providerProbeUrl(mode?: VehicleProviderMode): string | null {
  const m = mode ?? resolveVehicleProviderMode();
  switch (m) {
    case 'surepass':
      return (
        Deno.env.get('SUREPASS_BASE_URL')?.trim() ||
        'https://kyc-api.surepass.io/api/v1'
      );
    case 'setu':
      return Deno.env.get('SETU_BASE_URL')?.trim() || 'https://dg.setu.co/api';
    case 'deepvue':
      return Deno.env.get('DEEPVUE_BASE_URL')?.trim() || 'https://api.deepvue.ai/v1';
    case 'apisathi': {
      const endpoint =
        Deno.env.get('APISATHI_ENDPOINT_URL')?.trim() ||
        'https://apisathi.in/gw/v1/vehicle-rc-v1/';
      try {
        return new URL(endpoint).origin;
      } catch {
        return 'https://apisathi.in';
      }
    }
    case 'mock':
    default:
      return null;
  }
}

export { MockVehicleProvider } from './mock.provider.ts';
export { SurepassProvider, ProviderHttpError } from './surepass.provider.ts';
export { SetuProvider } from './setu.provider.ts';
export { DeepvueProvider } from './deepvue.provider.ts';
export { ApisathiProvider } from './apisathi.provider.ts';
export {
  contactComplianceFromRcData,
  linkedContactCompliance,
  PARIVAHAN_MOBILE_UPDATE_URL,
  RC_CONTACT_WARNING_NOTICE,
  unlinkedContactCompliance,
} from './contact-compliance.ts';
export {
  CircuitOpenError,
  maskSecrets,
  probeUpstreamLatency,
  resetCircuit,
  safeLog,
  tripCircuit,
  withRetryAndCircuit,
} from './resilience.ts';
