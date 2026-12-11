import { calculateMonthlyPay, calculateSalary, DEFAULT_STATUTORY, PayrollRules } from './payroll-calc';

/** Policy split from the client's examples (HR can change it in Salary rules). */
const rules = (over: any = {}): PayrollRules => ({
  version: 1,
  components: [
    { key: 'basic', name: 'Basic Salary', percent: 50, pfEligible: true },
    { key: 'hra', name: 'HRA', percent: 25, pfEligible: false },
    { key: 'special', name: 'Special Allowance', percent: 20, pfEligible: false, balancing: true },
    { key: 'conveyance', name: 'Conveyance', percent: 5, pfEligible: false },
  ],
  statutory: {
    ...DEFAULT_STATUTORY,
    // ESI / PT off so the figures match the client's examples exactly
    esi: { ...DEFAULT_STATUTORY.esi, enabled: false },
    pt: { ...DEFAULT_STATUTORY.pt, enabled: false },
    ...over,
  },
});

const line = (b: any, list: 'earnings' | 'deductions' | 'employerContributions', key: string) =>
  (b[list] as any[]).find((l) => l.key === key)?.monthly ?? 0;

/** Every breakup must reconcile: gross + employer PF = CTC, net = gross − deductions. */
function reconciles(b: any) {
  expect(b.earnings.reduce((s: number, e: any) => s + e.monthly, 0)).toBe(b.grossMonthly);
  expect(b.grossMonthly + line(b, 'employerContributions', 'pf_employer')).toBe(b.monthlyCtc);
  expect(b.totalCtcMonthly).toBe(b.monthlyCtc);
  expect(b.netMonthly).toBe(b.grossMonthly - b.totalDeductionsMonthly);
  expect(b.grossAnnual).toBe(b.grossMonthly * 12);
  // never PF and auto TDS together
  expect(line(b, 'deductions', 'pf') > 0 && line(b, 'deductions', 'tds') > 0).toBe(false);
}

describe('CTC breakup – employer PF inside CTC', () => {
  it('₹7,20,000 → Basic above ₹25,000: PF capped at ₹25,000 (client example 1)', () => {
    const b = calculateSalary(rules(), { annualCtc: 720000 });
    reconciles(b);
    expect(b.pfCategory).toBe('pf_capped');
    expect(b.monthlyCtc).toBe(60000);
    expect([line(b, 'earnings', 'basic'), line(b, 'earnings', 'hra'), line(b, 'earnings', 'special'), line(b, 'earnings', 'conveyance')]).toEqual([28500, 14250, 11400, 2850]);
    expect(b.grossMonthly).toBe(57000);
    expect(line(b, 'employerContributions', 'pf_employer')).toBe(3000);
    expect(line(b, 'deductions', 'pf')).toBe(3000);
    expect(b.netMonthly).toBe(54000);
    expect(b.netAnnual).toBe(648000);
    expect(b.grossAnnual).toBe(684000);
  });

  it('₹4,50,000 → Basic between ₹15,000 and ₹25,000: PF on actual Basic (client example 2)', () => {
    const b = calculateSalary(rules(), { annualCtc: 450000 });
    reconciles(b);
    expect(b.pfCategory).toBe('pf');
    expect(b.monthlyCtc).toBe(37500);
    expect([line(b, 'earnings', 'basic'), line(b, 'earnings', 'hra'), line(b, 'earnings', 'special'), line(b, 'earnings', 'conveyance')]).toEqual([17689, 8844, 7075, 1769]);
    expect(b.grossMonthly).toBe(35377);
    expect(line(b, 'employerContributions', 'pf_employer')).toBe(2123);
    expect(line(b, 'deductions', 'pf')).toBe(2123);
    expect(b.netMonthly).toBe(33254);
    expect(b.netAnnual).toBe(399048);
  });

  it('₹1,80,000 → Basic below ₹15,000: no PF, 2% TDS on Basic, gross = CTC', () => {
    const b = calculateSalary(rules(), { annualCtc: 180000 });
    reconciles(b);
    expect(b.pfCategory).toBe('tds');
    expect(b.grossMonthly).toBe(15000);
    expect(line(b, 'earnings', 'basic')).toBe(7500);
    expect(line(b, 'deductions', 'pf')).toBe(0);
    expect(line(b, 'employerContributions', 'pf_employer')).toBe(0);
    expect(line(b, 'deductions', 'tds')).toBe(150);
    expect(b.netMonthly).toBe(14850);
  });

  it('₹3,00,000 → resulting Basic below ₹15,000: TDS', () => {
    const b = calculateSalary(rules(), { annualCtc: 300000 });
    reconciles(b);
    expect(b.pfCategory).toBe('tds');
    expect(line(b, 'earnings', 'basic')).toBe(12500);
    expect(line(b, 'deductions', 'tds')).toBe(250);
    expect(b.netMonthly).toBe(24750);
  });

  it('Basic just below ₹15,000 → TDS', () => {
    const b = calculateSalary(rules(), { annualCtc: 29998 * 12 });
    reconciles(b);
    expect(b.pfCategory).toBe('tds');
    expect(line(b, 'earnings', 'basic')).toBe(14999);
    expect(line(b, 'deductions', 'tds')).toBe(300);
  });

  it('Basic exactly ₹15,000 → PF on actual Basic', () => {
    const b = calculateSalary(rules(), { annualCtc: 31800 * 12 });
    reconciles(b);
    expect(b.pfCategory).toBe('pf');
    expect(line(b, 'earnings', 'basic')).toBe(15000);
    expect(line(b, 'employerContributions', 'pf_employer')).toBe(1800);
    expect(line(b, 'deductions', 'pf')).toBe(1800);
    expect(line(b, 'deductions', 'tds')).toBe(0);
    expect(b.netMonthly).toBe(28200);
  });

  it('Basic exactly ₹25,000 → PF on actual Basic (not capped)', () => {
    const b = calculateSalary(rules(), { annualCtc: 53000 * 12 });
    reconciles(b);
    expect(b.pfCategory).toBe('pf');
    expect(line(b, 'earnings', 'basic')).toBe(25000);
    expect(line(b, 'deductions', 'pf')).toBe(3000);
    expect(b.netMonthly).toBe(47000);
  });

  it('Basic just above ₹25,000 → PF capped at ₹25,000', () => {
    const b = calculateSalary(rules(), { annualCtc: 53001 * 12 });
    reconciles(b);
    expect(b.pfCategory).toBe('pf_capped');
    expect(line(b, 'employerContributions', 'pf_employer')).toBe(3000);
    expect(line(b, 'deductions', 'pf')).toBe(3000);
    expect(b.grossMonthly).toBe(50001);
  });

  it('employee opted out of PF → TDS on Basic, gross = CTC', () => {
    const b = calculateSalary(rules(), { annualCtc: 720000, pfApplicable: false });
    reconciles(b);
    expect(b.pfCategory).toBe('tds');
    expect(b.grossMonthly).toBe(60000);
    expect(line(b, 'deductions', 'tds')).toBe(600);
  });

  it('manual monthly TDS replaces the auto 2%', () => {
    const b = calculateSalary(rules(), { annualCtc: 180000, tdsMonthly: 500 });
    expect(line(b, 'deductions', 'tds')).toBe(500);
    expect(b.tdsAuto).toBe(false);
  });

  it('rules are dynamic: other split / thresholds / rates', () => {
    const custom = rules({ pf: { ...DEFAULT_STATUTORY.pf, minBasic: 10000, wageCeiling: 15000, employerRate: 10, employeeRate: 10 } });
    custom.components = [
      { key: 'basic', name: 'Basic', percent: 40, pfEligible: true },
      { key: 'other', name: 'Other', percent: 60, pfEligible: false, balancing: true },
    ];
    const b = calculateSalary(custom, { annualCtc: 600000 }); // 50,000 / month
    reconciles(b);
    // uncapped basic = 0.4·50000/1.04 = 19231 > 15000 → capped: PF = 10% of 15000
    expect(b.pfCategory).toBe('pf_capped');
    expect(line(b, 'employerContributions', 'pf_employer')).toBe(1500);
    expect(b.grossMonthly).toBe(48500);
    expect(line(b, 'earnings', 'basic')).toBe(19400);
  });

  it('old method (employer PF outside CTC) still works for HR who switch it back', () => {
    const b = calculateSalary(rules({ pf: { ...DEFAULT_STATUTORY.pf, includedInCtc: false } }), { annualCtc: 720000 });
    expect(b.grossMonthly).toBe(60000);
    expect(line(b, 'employerContributions', 'pf_employer')).toBe(3000);
    expect(b.employerPfInCtc).toBe(false);
  });

  it('monthly payroll keeps the category: TDS on Basic, PF prorated for loss of pay', () => {
    const r = rules();
    const tdsStructure = calculateSalary(r, { annualCtc: 180000 });
    const pay = calculateMonthlyPay({ breakup: tdsStructure, rules: r }, { daysInMonth: 30, lopDays: 0, month: 5 });
    expect(pay.deductions.find((d) => d.key === 'tds')?.amount).toBe(150);
    expect(pay.deductions.find((d) => d.key === 'pf')).toBeUndefined();

    const pfStructure = calculateSalary(r, { annualCtc: 450000 });
    const full = calculateMonthlyPay({ breakup: pfStructure, rules: r }, { daysInMonth: 30, lopDays: 0, month: 5 });
    expect(full.grossEarnings).toBe(35377);
    expect(full.netPay).toBe(33254);
    expect(full.monthlyCost).toBe(37500);
  });
});
