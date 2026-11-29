export const QUOTA_RESET_POLICY_ID = "monthly_day1_00" as const;
export type QuotaResetPolicyId = typeof QUOTA_RESET_POLICY_ID;

export interface QuotaResetPolicy {
  readonly id: QuotaResetPolicyId;
  readonly label: string;
  readonly shortLabel: string;
  nextResetAt(nowMs: number): number;
}

/** Next local 1st-of-month 00:00:00.000 strictly after `nowMs`. */
export function computeNextMonthlyResetAt(nowMs: number): number {
  const date = new Date(nowMs);
  return new Date(date.getFullYear(), date.getMonth() + 1, 1, 0, 0, 0, 0).getTime();
}

export const QUOTA_RESET_POLICY: QuotaResetPolicy = {
  id: QUOTA_RESET_POLICY_ID,
  label: "每月 1 日 00:00",
  shortLabel: "每月 1 日 00:00 重置",
  nextResetAt: computeNextMonthlyResetAt,
};
