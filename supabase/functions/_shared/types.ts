/**
 * Normalized vehicle / challan contracts shared by upstream providers
 * and the sync-vehicle Edge Function.
 */

export type FuelType =
  | 'PETROL'
  | 'DIESEL'
  | 'CNG'
  | 'ELECTRIC'
  | 'HYBRID'
  | 'OTHER';

/** Provider-facing challan status (mapped to DB enum on upsert). */
export type ChallanProviderStatus = 'UNPAID' | 'PAID' | 'DISPUTED';

/** Database `public.challan_status` enum. */
export type ChallanDbStatus =
  | 'UNPAID'
  | 'PAID_EXTERNALLY'
  | 'PAID_VIA_APP'
  | 'DISPUTED';

/** RC mobile / Aadhaar seeding status from VAHAN / provider payloads. */
export interface ContactCompliance {
  mobileLinked: boolean;
  aadhaarLinked: boolean;
  maskedMobile?: string;
  warningNotice?: string;
}

export interface StandardVehicleCompliance {
  regNumber: string;
  /** Preferred last-5 for DB storage (core 17-char VIN end). */
  chassisLast5?: string;
  /**
   * Last-5 of the full RC chassis string (may include plant/month suffix after
   * `~`/`*`). Server-only ownership compare; never returned to clients.
   */
  chassisAltLast5?: string;
  engineLast5?: string;
  makerModel: string;
  fuelType: FuelType;
  registrationDate: string;
  /** VAHAN vehicle class (e.g. Motor Car / LMV). */
  vehicleClass?: string | null;
  /** Registering RTO / authority. */
  rto?: string | null;
  /** RC status from upstream (e.g. ACTIVE). */
  rcStatus?: string | null;
  puc: {
    isValid: boolean;
    validUpto: string | null;
    daysRemaining: number;
    pucNumber?: string;
  };
  insurance: {
    isValid: boolean;
    validUpto: string | null;
    companyName: string | null;
    policyNumber?: string;
  };
  fitness: {
    validUpto: string | null;
  };
  /** RC contact seeding audit (mobile + Aadhaar). Defaults to linked when omitted at call sites. */
  contactCompliance: ContactCompliance;
  fastagStatus?: string | null;
  fastagBank?: string | null;
}

export interface ChallanItem {
  challanNumber: string;
  amount: number;
  violationDate: string;
  violationType: string;
  location: string;
  status: ChallanProviderStatus;
  evidenceUrl?: string;
  challanPdfUrl?: string;
  accusedName?: string;
  state?: string;
  rto?: string;
  courtName?: string;
  courtChallan?: boolean;
}

/** Canonical API Sathi / e-challan row before mapping into ChallanItem. */
export type CanonicalChallanStatus = 'PENDING' | 'DISPOSED' | 'VIRTUAL_COURT';

export interface CanonicalChallanRecord {
  challan_number: string;
  challan_date: string | null;
  offense_name: string;
  amount: number;
  status: CanonicalChallanStatus;
  court_name?: string;
  state_code?: string;
}

export interface ChallanLookupIdentity {
  /** Full chassis when available. Vehicles table stores last-5 only. */
  chassisNumber?: string | null;
  /** Full engine number when available. Vehicles table stores last-5 only. */
  engineNumber?: string | null;
}

export interface IVehicleDataProvider {
  getVehicleDetails(regNumber: string): Promise<StandardVehicleCompliance>;
  getPendingChallans(
    regNumber: string,
    chassisLast5?: string,
  ): Promise<ChallanItem[]>;
  fetchChallans?(
    regNumber: string,
    identity?: ChallanLookupIdentity,
  ): Promise<ChallanItem[]>;
}

export interface SyncVehicleRequest {
  regNumber: string;
  forceRefresh?: boolean;
}

export interface ComplianceFlags {
  isPucExpired: boolean;
  isInsuranceExpired: boolean;
  isFitnessExpired: boolean;
  pendingChallanCount: number;
  totalChallanAmount: number;
}

export interface SyncVehicleResponseData {
  source: 'CACHE' | 'UPSTREAM';
  vehicle: StandardVehicleCompliance;
  challans: ChallanItem[];
  compliance: ComplianceFlags;
}

export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
}

export interface ApiErrorResponse {
  success: false;
  error: string;
}

export type ApiResponse<T> = ApiSuccessResponse<T> | ApiErrorResponse;

/** Map provider challan status → database enum. */
export function toDbChallanStatus(status: ChallanProviderStatus): ChallanDbStatus {
  switch (status) {
    case 'PAID':
      return 'PAID_EXTERNALLY';
    case 'DISPUTED':
      return 'DISPUTED';
    case 'UNPAID':
    default:
      return 'UNPAID';
  }
}

/** Map database challan status → provider / API status. */
export function toProviderChallanStatus(
  status: ChallanDbStatus | string,
): ChallanProviderStatus {
  switch (status) {
    case 'PAID_EXTERNALLY':
    case 'PAID_VIA_APP':
      return 'PAID';
    case 'DISPUTED':
      return 'DISPUTED';
    case 'UNPAID':
    default:
      return 'UNPAID';
  }
}
