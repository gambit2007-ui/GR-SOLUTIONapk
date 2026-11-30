import { describe, expect, it } from 'vitest';
import type { Loan, LoanPaymentRequest } from '../../types';
import { applyLoanPaymentToCurrentLoan, getInstallmentOutstanding, reverseLatestInstallmentPayment } from '../financialEngine';
import { buildRealizedIncome } from '../realizedIncome';

const date = '2026-11-01T12:00:00.000Z';
const loan = (interestType: Loan['interestType'] = 'SIMPLES'): Loan => ({
  id: 'discount-fixture', customerId: 'fixture', customerName: 'Fixture', amount: 200,
  interestRate: 10, frequency: 'MENSAL', interestType, startDate: '2026-10-01',
  status: 'ATIVO', formalizationType: 'DIRECT', provider: 'GR',
  installments: [1, 2].map(number => ({ number, amount: 110, dueDate: '2026-11-01', status: 'PENDENTE' })),
});
const request = (patch: Partial<LoanPaymentRequest> = {}): LoanPaymentRequest => ({
  operationId: 'discount-payment', amount: 100, discountApplied: 10,
  installmentIndex: 0, applyMode: 'INSTALLMENTS', processedAt: date, ...patch,
});

describe('negotiated GR direct discount', () => {
  it.each(['SIMPLES', 'PRICE'] as const)('settles one %s installment without adding discount to cash', interestType => {
    const source = loan(interestType);
    const result = applyLoanPaymentToCurrentLoan(source, request(), 0);
    expect(result.appliedAmount).toBe(100);
    expect(result.discountApplied).toBe(10);
    expect(result.loan.installments[0].status).toBe('PAGO');
    expect(result.loan.installments[0].paymentBreakdown).toMatchObject({ totalPaid: 100, discountApplied: 10 });
    expect(result.loan.installments[1]).toEqual(source.installments[1]);
    expect(source.installments[0].status).toBe('PENDENTE');
    expect(buildRealizedIncome([result.loan], []).totals.totalPaid).toBe(100);
  });
  it('retains ordinary partial and full payments without a discount', () => {
    for (const amount of [50, 110]) {
      const result = applyLoanPaymentToCurrentLoan(loan(), request({ amount, discountApplied: undefined }), 0);
      expect(result.appliedAmount).toBe(amount);
      expect(result.discountApplied).toBe(0);
      expect(getInstallmentOutstanding(result.loan.installments[0], new Date(date), 0).total).toBe(110 - amount);
    }
  });
  it('supports partial payment plus discount and reverses both with audit entries', () => {
    const paid = applyLoanPaymentToCurrentLoan(loan(), request({ amount: 50 }), 0);
    expect(getInstallmentOutstanding(paid.loan.installments[0], new Date(date), 0).total).toBe(50);
    const reversed = reverseLatestInstallmentPayment(paid.loan, 0, 'undo-discount', date, 0);
    expect(reversed.reversedAmount).toBe(50);
    expect(getInstallmentOutstanding(reversed.loan.installments[0], new Date(date), 0).total).toBe(110);
    expect(reversed.loan.installments[0].paymentEntries).toHaveLength(2);
    expect(buildRealizedIncome([reversed.loan], []).totals.totalPaid).toBe(0);
  });
  it('discount does not forgive accrued late fees', () => {
    const source = loan();
    source.installments[0].dueDate = '2026-10-20';
    const result = applyLoanPaymentToCurrentLoan(source, request({ amount: 1, discountApplied: 110 }), 0.01);
    expect(getInstallmentOutstanding(result.loan.installments[0], new Date(date), 0.01).lateFee).toBeGreaterThan(0);
    expect(result.loan.installments[0].status).not.toBe('PAGO');
  });
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 221])('rejects invalid or excessive discount %s', discountApplied => {
    expect(() => applyLoanPaymentToCurrentLoan(loan(), request({ discountApplied }), 0)).toThrow(/DESCONTO/);
  });
  it('does not allow manual discount for bank contracts or automatic settlement', () => {
    expect(() => applyLoanPaymentToCurrentLoan({ ...loan(), provider: 'CREDIGRUPO' }, request(), 0)).toThrow('DESCONTO_APENAS_GR_DIRETO');
    expect(() => applyLoanPaymentToCurrentLoan(loan('PRICE'), request({ applyMode: 'EARLY_SETTLEMENT' }), 0)).toThrow('DESCONTO_MANUAL_NAO_PERMITIDO_NESTE_MODO');
  });
  it('settles total balance and keeps redistribution history separate from cash', () => {
    const total = applyLoanPaymentToCurrentLoan(loan(), request({ amount: 200, discountApplied: 20, applyMode: 'TOTAL_BALANCE' }), 0);
    expect(total.appliedAmount).toBe(200);
    expect(total.discountApplied).toBe(20);
    expect(total.loan.installments.every(item => item.status === 'PAGO')).toBe(true);
    const redistributed = applyLoanPaymentToCurrentLoan(loan(), request({ amount: 50, applyMode: 'REDISTRIBUTE_BALANCE', redistributionStartDate: '2026-11-02', redistributionInstallmentsCount: 2 }), 0);
    expect(redistributed.appliedAmount).toBe(50);
    expect(redistributed.discountApplied).toBe(10);
    expect(buildRealizedIncome([redistributed.loan], []).totals.totalPaid).toBe(50);
  });
});
