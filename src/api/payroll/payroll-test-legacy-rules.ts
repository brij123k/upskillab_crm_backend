/**
 * Rules of the OLD method (components % of CTC, employer PF on top of the CTC,
 * PF capped at ₹15,000, no PF minimum). The older payroll specs run on these
 * so the old method – still selectable in Salary rules – stays covered; the
 * policy method is covered by payroll-calc.spec.ts.
 */
import { DEFAULT_STATUTORY, SalaryComponentRule, StatutoryRules } from './payroll-calc';

export const LEGACY_COMPONENTS: SalaryComponentRule[] = [
  { key: 'basic', name: 'Basic Salary', percent: 40, pfEligible: true },
  { key: 'hra', name: 'House Rent Allowance (HRA)', percent: 20, pfEligible: false },
  { key: 'special', name: 'Special Allowance', percent: 25, pfEligible: false, balancing: true },
  { key: 'conveyance', name: 'Conveyance Allowance', percent: 5, pfEligible: false },
  { key: 'medical', name: 'Medical Allowance', percent: 5, pfEligible: false },
  { key: 'other', name: 'Other Allowance', percent: 5, pfEligible: false },
];

export const LEGACY_STATUTORY: StatutoryRules = {
  ...DEFAULT_STATUTORY,
  pf: { ...DEFAULT_STATUTORY.pf, wageCeiling: 15000, minBasic: 0, includedInCtc: false },
};
