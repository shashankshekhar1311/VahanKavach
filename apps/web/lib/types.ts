/** Shared client types aligned with public.profiles / vehicles / challans. */

export type FuelType =
  | "PETROL"
  | "DIESEL"
  | "CNG"
  | "ELECTRIC"
  | "HYBRID"
  | "OTHER";

export type ChallanStatus =
  | "UNPAID"
  | "PAID_EXTERNALLY"
  | "PAID_VIA_APP"
  | "DISPUTED";

export type PucLevel = "green" | "amber" | "red";

export type NotificationChannel = "TELEGRAM" | "WHATSAPP" | "SIGNAL";

export interface Profile {
  id: string;
  phone_number: string | null;
  full_name: string | null;
  city: string | null;
  is_pro: boolean;
  preferred_channel: NotificationChannel;
  telegram_chat_id: string | null;
  telegram_link_token: string | null;
  telegram_username?: string | null;
  signal_number: string | null;
  /** DPDP Phase 2: attested 18+. */
  age_attested_adult?: boolean | null;
  age_attested_at?: string | null;
}

/** Owner prepaid plan (Kavach Pro ₹399/vehicle/year). */
export interface Subscription {
  id: string;
  user_id: string;
  status: "trial" | "active" | "past_due" | "cancelled" | "expired";
  trial_ends_at: string | null;
  current_period_end: string | null;
  vehicle_qty: number;
  amount_paise_per_vehicle: number;
}

export interface VehicleEntitlement {
  vehicle_id: string;
  user_id: string;
  active_until: string;
  source: "trial" | "subscription" | "admin_grant";
}

export interface Vehicle {
  id: string;
  user_id: string;
  reg_number: string;
  /** Last 5 only — never full chassis/VIN. */
  chassis_last_5: string | null;
  /** Last 5 only — never full engine number. */
  engine_last_5: string | null;
  maker_model: string | null;
  fuel_type: FuelType | null;
  puc_expiry_date: string | null;
  insurance_expiry_date: string | null;
  fitness_expiry_date: string | null;
  registration_date?: string | null;
  insurance_company?: string | null;
  insurance_policy_number?: string | null;
  puc_number?: string | null;
  vehicle_class?: string | null;
  rto?: string | null;
  rc_status?: string | null;
  fastag_status: string | null;
  fastag_bank: string | null;
  last_polled_at: string | null;
  /** RC seeded with active mobile in VAHAN. */
  rc_mobile_linked?: boolean | null;
  /** RC seeded with Aadhaar in VAHAN. */
  rc_aadhaar_linked?: boolean | null;
  /** Derived amber warning: mobile or Aadhaar not seeded (₹1,000 fine risk). */
  rc_contact_warning?: boolean | null;
  contact_audit_notified?: boolean | null;
}

/** Extended on Profile when age attestation columns are present. */
export type ProfileAgeFields = {
  age_attested_adult?: boolean | null;
  age_attested_at?: string | null;
};

/** DPDP consent audit row (user-readable). */
export interface ConsentAuditLog {
  id: string;
  user_id: string;
  vehicle_id: string;
  purpose: string;
  consent_text_version: string;
  ip_address: string | null;
  user_agent: string | null;
  granted_at: string;
}

export interface Challan {
  id: string;
  vehicle_id: string;
  challan_number: string;
  amount: number;
  violation_date: string | null;
  violation_type: string | null;
  location: string | null;
  evidence_url: string | null;
  status: ChallanStatus;
  payment_ref: string | null;
  accused_name: string | null;
  state: string | null;
  rto: string | null;
  court_name: string | null;
  court_challan: boolean | null;
  challan_pdf_url: string | null;
}

export interface VehicleWithChallans extends Vehicle {
  challans: Challan[];
}

export interface SyncVehicleApiResponse {
  success: boolean;
  data?: {
    source: "CACHE" | "UPSTREAM";
    vehicle: {
      regNumber: string;
      makerModel: string;
      fuelType: FuelType;
      registrationDate?: string;
      vehicleClass?: string | null;
      rto?: string | null;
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
        companyName?: string | null;
        policyNumber?: string;
      };
      fitness: {
        validUpto: string | null;
      };
    };
    challans: Array<{
      challanNumber: string;
      amount: number;
      violationDate: string;
      violationType: string;
      location: string;
      status: string;
      evidenceUrl?: string;
      challanPdfUrl?: string;
      accusedName?: string;
      state?: string;
      rto?: string;
      courtName?: string;
      courtChallan?: boolean;
    }>;
    compliance: {
      isPucExpired: boolean;
      isInsuranceExpired: boolean;
      isFitnessExpired: boolean;
      pendingChallanCount: number;
      totalChallanAmount: number;
    };
  };
  error?: string;
}
