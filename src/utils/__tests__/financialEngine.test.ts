import { describe, expect, it } from 'vitest';
import type { Installment, Loan } from '../../types';
import { addCalendarMonthsClamped, buildInstallmentDueDate } from '../dateTime';
import {
  applyLoanPaymentToCurrentLoan,
  buildEarlySettlementQuote,
  buildLegacyLateFeeRedistributionQuote,
  getRecordedLateFeeRedistribution,
  getInstallmentOutstanding,
  reverseLatestInstallmentPayment,
} from '../financialEngine';
import { calculateInstallmentLateFee } from '../lateFee';
import { buildPaymentBreakdown, buildPriceBreakdown } from '../paymentBreakdown';

const buildLoan = (installments: Installment[], overrides: Partial<Loan> = {}): Loan => ({
  id: 'loan-1',
  customerId: 'customer-1',
  customerName: 'Cliente',
  amount: 100,
  interestRate: 10,
  frequency: 'MENSAL',
  interestType: 'PRICE',
  startDate: '2026-01-01',
  installments,
  status: 'ATIVO',
  ...overrides,
});

describe('motor financeiro', () => {
  it('aloca pagamento PRICE primeiro nos juros e depois no principal', () => {
    const first = buildPriceBreakdown({
      loan: { id: '1', type: 'PRICE', totalAmount: 100, totalReceivable: 130 },
      installment: { amount: 100, expectedPrincipal: 70, expectedInterest: 30 },
      paidAmount: 30,
    });
    expect(first.interestPaid).toBe(30);
    expect(first.principalPaid).toBe(0);

    const second = buildPriceBreakdown({
      loan: { id: '1', type: 'PRICE', totalAmount: 100, totalReceivable: 130 },
      installment: { amount: 100, expectedPrincipal: 70, expectedInterest: 30 },
      paidAmount: 50,
      previousInterestPaid: first.interestPaid,
      previousPrincipalPaid: first.principalPaid,
    });
    expect(second.interestPaid).toBe(0);
    expect(second.principalPaid).toBe(50);
  });

  it('mantem o ultimo dia valido ao avancar meses', () => {
    expect(addCalendarMonthsClamped('2026-01-31', 1)).toBe('2026-02-28');
    expect(buildInstallmentDueDate('2024-01-31', 1, 'MONTHLY')).toBe('2024-02-29');
  });

  it('pula dias nao selecionados em contratos diarios', () => {
    expect(buildInstallmentDueDate('2026-10-02', 1, 'DAILY', [1, 2, 3, 4, 5, 6])).toBe('2026-10-03');
    expect(buildInstallmentDueDate('2026-10-02', 2, 'DAILY', [1, 2, 3, 4, 5, 6])).toBe('2026-10-05');
    expect(buildInstallmentDueDate('2026-10-02', 1, 'DAILY', [1, 2, 3, 4, 5])).toBe('2026-10-05');
  });

  it('calcula multa por trechos depois de pagamento parcial', () => {
    const installment: Installment = {
      number: 1,
      amount: 100,
      dueDate: '2026-01-01',
      status: 'PENDENTE',
      paidAmount: 50,
      paymentEntries: [{
        id: 'pay-1',
        recordedAt: '2026-01-11T12:00:00.000Z',
        kind: 'PAYMENT',
        principalPaid: 50,
        interestPaid: 0,
        lateFeePaid: 0,
        serviceFeePaid: 0,
        discountApplied: 0,
        totalPaid: 50,
      }],
    };

    expect(calculateInstallmentLateFee(installment, new Date('2026-01-21T12:00:00'), 0.01)).toBe(15);
    expect(getInstallmentOutstanding(installment, new Date('2026-01-21T12:00:00'), 0.01)).toEqual({
      base: 50,
      lateFee: 15,
      total: 65,
    });
  });

  it('nao concede desconto a parcela vencida na quitacao PRICE', () => {
    const loan = buildLoan([
      { number: 1, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-01-01', status: 'PENDENTE' },
      { number: 2, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-03-01', status: 'PENDENTE' },
    ], { amount: 200 });
    const quote = buildEarlySettlementQuote(loan, new Date('2026-02-01T12:00:00'), 0);

    expect(quote).not.toBeNull();
    expect(quote?.entries[0].discount).toBe(0);
    expect(quote?.entries[0].payable).toBe(110);
    expect(quote?.entries[1].discount).toBe(10);
    expect(quote?.entries[1].payable).toBe(100);
  });

  it('quita PRICE preservando todo o principal e descontando apenas juros futuros', () => {
    const loan = buildLoan([
      { number: 1, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-09-01', status: 'PENDENTE' },
      { number: 2, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-10-01', status: 'PENDENTE' },
    ], { amount: 200 });
    const result = applyLoanPaymentToCurrentLoan(loan, {
      operationId: 'settlement-1',
      installmentIndex: 0,
      applyMode: 'EARLY_SETTLEMENT',
      processedAt: '2026-08-19T12:00:00.000Z',
    }, 0);

    expect(result.loan.status).toBe('QUITADO');
    expect(result.discountApplied).toBe(20);
    expect(result.appliedAmount).toBe(200);
    expect(result.loan.installments.reduce(
      (sum, installment) => sum + Number(installment.paymentBreakdown?.principalPaid || 0),
      0,
    )).toBe(200);
  });

  it('registra composicao fiscal ao abater e redividir', () => {
    const loan = buildLoan([
      { number: 1, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-09-01', status: 'PENDENTE' },
      { number: 2, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-10-01', status: 'PENDENTE' },
    ], { amount: 200 });
    const result = applyLoanPaymentToCurrentLoan(loan, {
      operationId: 'op-1',
      amount: 50,
      installmentIndex: 0,
      applyMode: 'REDISTRIBUTE_BALANCE',
      processedAt: '2026-08-19T12:00:00.000Z',
      redistributionStartDate: '2026-09-01',
      redistributionInstallmentsCount: 2,
    }, 0);

    expect(result.appliedAmount).toBe(50);
    expect(result.loan.fiscalPaymentEntries).toHaveLength(1);
    expect(result.loan.fiscalPaymentEntries?.[0].interestPaid).toBe(10);
    expect(result.loan.fiscalPaymentEntries?.[0].principalPaid).toBe(40);
    expect(result.loan.installments).toHaveLength(2);
    expect(result.loan.installments.reduce((sum, installment) => sum + Number(installment.amount), 0)).toBe(170);
  });

  it('redivide a multa vencida entre dez parcelas sem mistura-la aos juros ou ao principal', () => {
    const loan = buildLoan([
      { number: 1, amount: 650, dueDate: '2026-12-01', status: 'PENDENTE' },
      { number: 2, amount: 650, dueDate: '2027-01-31', status: 'PENDENTE' },
    ], { amount: 1000, interestRate: 30, interestType: 'SIMPLES' });
    const result = applyLoanPaymentToCurrentLoan(loan, {
      operationId: 'redistribute-overdue-fee',
      amount: 250,
      installmentIndex: 0,
      applyMode: 'REDISTRIBUTE_BALANCE',
      processedAt: '2026-12-31T12:00:00.000Z',
      redistributionStartDate: '2026-12-31',
      redistributionInstallmentsCount: 10,
    }, 0.015);

    expect(result.appliedAmount).toBe(250);
    expect(result.loan.fiscalPaymentEntries?.[0].lateFeePaid).toBe(250);
    expect(result.loan.installments).toHaveLength(10);
    expect(result.loan.installments.every((installment) => installment.carriedLateFee === 4.25)).toBe(true);
    expect(result.loan.totalToReturn).toBe(1300);
    expect(result.loan.installments.reduce((sum, installment) => sum + Number(installment.carriedLateFee || 0), 0)).toBe(42.5);
    expect(result.loan.installments.reduce((sum, installment) => (
      sum + getInstallmentOutstanding(installment, new Date('2026-12-31T12:00:00.000Z'), 0.015).total
    ), 0)).toBe(1342.5);

    const next = applyLoanPaymentToCurrentLoan(result.loan, {
      operationId: 'pay-redistributed-fee', amount: 134.25, installmentIndex: 0,
      applyMode: 'INSTALLMENTS', processedAt: '2026-12-31T12:01:00.000Z',
    }, 0.015);
    expect(next.loan.installments[0].paymentBreakdown?.lateFeePaid).toBe(4.25);
    expect(next.loan.installments[0].status).toBe('PAGO');
  });

  it('corrige multa legada de R$ 1.400,17 sem mexer no pagamento de R$ 250,00', () => {
    const operationId = 'payment-250';
    const installments = Array.from({ length: 10 }, (_, index): Installment => ({
      id: `${operationId}-redistributed-${index}`,
      number: index + 1,
      amount: 176.93,
      dueDate: '2027-01-31',
      status: 'PENDENTE',
      carriedLateFee: index === 0 ? 1400.17 : undefined,
    }));
    const loan = buildLoan(installments, {
      amount: 1587.50,
      totalToReturn: 1769.30,
      lastOperationId: operationId,
      lastOperationType: 'PAYMENT',
    });
    const original = structuredClone(loan);
    const quote = buildLegacyLateFeeRedistributionQuote(loan);

    expect(quote?.before).toEqual([1400.17, ...Array(9).fill(0)]);
    expect(quote?.after).toEqual([...Array(7).fill(140.02), ...Array(3).fill(140.01)]);
    expect(quote?.installmentTotals).toEqual([...Array(7).fill(316.95), ...Array(3).fill(316.94)]);
    expect(quote?.totalWithCarriedLateFee).toBe(3169.47);
    expect(loan).toEqual(original);
    expect(buildLegacyLateFeeRedistributionQuote({ ...loan, installments: [
      { ...installments[0], paidAmount: 1 }, ...installments.slice(1),
    ] })).toBeNull();
  });

  it('reconhece redistribuicao ja auditada sem reaplicar multa nem aceitar estado posterior', () => {
    const paymentId = 'payment-250';
    const correctionId = 'late-fee-redistribution-existing';
    const installments = Array.from({ length: 10 }, (_, index): Installment => ({
      id: `${paymentId}-redistributed-${index}`,
      number: index + 1,
      amount: 176.93,
      dueDate: '2027-01-31',
      status: 'PENDENTE',
      carriedLateFee: index < 7 ? 140.02 : 140.01,
    }));
    const loan = buildLoan(installments, {
      amount: 1587.50,
      version: 6,
      lastOperationId: correctionId,
      lastOperationType: 'LATE_FEE_REDISTRIBUTION',
    });
    const audit = {
      id: correctionId,
      type: 'LATE_FEE_REDISTRIBUTION',
      loanId: loan.id,
      originalPaymentOperationId: paymentId,
      previousVersion: 5,
      afterCarriedLateFees: [...Array(7).fill(140.02), ...Array(3).fill(140.01)],
      installmentTotals: [...Array(7).fill(316.95), ...Array(3).fill(316.94)],
      totalLateFee: 1400.17,
      totalWithCarriedLateFee: 3169.47,
    };

    expect(getRecordedLateFeeRedistribution(loan, audit, 5)).toEqual({
      totalLateFee: 1400.17,
      totalWithCarriedLateFee: 3169.47,
      installmentTotals: audit.installmentTotals,
    });
    expect(getRecordedLateFeeRedistribution(loan, audit, 4)).toBeNull();
    expect(getRecordedLateFeeRedistribution(loan, { ...audit, loanId: 'another-loan' }, 5)).toBeNull();
    expect(getRecordedLateFeeRedistribution(loan, { ...audit, totalLateFee: 1400.18 }, 5)).toBeNull();
    expect(getRecordedLateFeeRedistribution({ ...loan, version: 7 }, audit, 5)).toBeNull();
    expect(getRecordedLateFeeRedistribution({
      ...loan,
      installments: [{ ...installments[0], paidAmount: 1 }, ...installments.slice(1)],
    }, audit, 5)).toBeNull();
  });

  it('recalcula sobre o estado atual e nao reaplica uma parcela ja quitada', () => {
    const loan = buildLoan([
      { number: 1, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-09-01', status: 'PENDENTE' },
    ]);
    const first = applyLoanPaymentToCurrentLoan(loan, {
      operationId: 'payment-first',
      amount: 110,
      installmentIndex: 0,
      applyMode: 'INSTALLMENTS',
      processedAt: '2026-08-19T12:00:00.000Z',
    }, 0);

    expect(() => applyLoanPaymentToCurrentLoan(first.loan, {
      operationId: 'payment-second-tab',
      amount: 110,
      installmentIndex: 0,
      applyMode: 'INSTALLMENTS',
      processedAt: '2026-08-19T12:01:00.000Z',
    }, 0)).toThrow('SEM_SALDO_PENDENTE');
  });

  it('aloca parcela SPLIT sem amortizar principal antes da parcela final', () => {
    const breakdown = buildPaymentBreakdown({
      loan: { id: 'split-1', type: 'SPLIT', totalAmount: 1000, totalReceivable: 1150 },
      installment: { amount: 50, expectedPrincipal: 0, expectedInterest: 50 },
      paidAmount: 50,
    });

    expect(breakdown.interestPaid).toBe(50);
    expect(breakdown.principalPaid).toBe(0);
  });

  it('quita contrato quando o abatimento com redistribuicao zera o saldo', () => {
    const loan = buildLoan([
      { number: 1, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-09-01', status: 'PENDENTE' },
    ]);
    const result = applyLoanPaymentToCurrentLoan(loan, {
      operationId: 'redistribution-payoff',
      amount: 110,
      installmentIndex: 0,
      applyMode: 'REDISTRIBUTE_BALANCE',
      processedAt: '2026-08-19T12:00:00.000Z',
      redistributionStartDate: '2026-09-01',
      redistributionInstallmentsCount: 2,
    }, 0);

    expect(result.loan.status).toBe('QUITADO');
    expect(result.loan.installments).toHaveLength(1);
    expect(result.loan.installments[0].status).toBe('PAGO');
  });

  it('estorna somente o ultimo de dois pagamentos parciais', () => {
    const loan = buildLoan([
      { number: 1, amount: 110, expectedPrincipal: 100, expectedInterest: 10, dueDate: '2026-09-01', status: 'PENDENTE' },
    ]);
    const first = applyLoanPaymentToCurrentLoan(loan, {
      operationId: 'partial-first',
      amount: 50,
      installmentIndex: 0,
      applyMode: 'INSTALLMENTS',
      processedAt: '2026-08-19T12:00:00.000Z',
    }, 0);
    const second = applyLoanPaymentToCurrentLoan(first.loan, {
      operationId: 'partial-second',
      amount: 60,
      installmentIndex: 0,
      applyMode: 'INSTALLMENTS',
      processedAt: '2026-08-19T12:01:00.000Z',
    }, 0);
    const reversed = reverseLatestInstallmentPayment(
      second.loan,
      0,
      'reversal-second',
      '2026-08-19T12:02:00.000Z',
      0,
    );

    expect(reversed.reversedAmount).toBe(60);
    expect(reversed.loan.status).toBe('ATIVO');
    expect(reversed.loan.installments[0].paidAmount).toBe(50);
    expect(reversed.loan.installments[0].paymentBreakdown).toMatchObject({
      principalPaid: 40,
      interestPaid: 10,
      totalPaid: 50,
    });
    expect(reversed.loan.installments[0].paymentEntries).toHaveLength(3);
  });
});

describe('historico legado preservado', () => {
  const old = (overrides: Partial<Installment> = {}): Installment => ({
    number: 1, amount: 1000, expectedPrincipal: 900, expectedInterest: 100,
    dueDate: '2026-12-28', status: 'PENDENTE', paidAmount: 400, partialPaid: 400,
    lastPaymentDate: '2026-12-20T12:00:00Z', lastPaidValue: 400, ...overrides,
  });
  const payment = { operationId: 'payment-new', installmentIndex: 0, amount: 100,
    applyMode: 'INSTALLMENTS' as const, processedAt: '2026-12-21T12:00:00Z' };
  it('preserva R$400 antigos, recebe somente R$100 e deixa R$500 pendentes', () => {
    const loan = buildLoan([old()], { amount: 900 });
    const output = applyLoanPaymentToCurrentLoan(loan, payment, 0);
    const item = output.loan.installments[0];
    expect(output.appliedAmount).toBe(100);
    expect(item.paidAmount).toBe(500);
    expect(item.paymentEntries?.map(e => e.totalPaid)).toEqual([400, 100]);
    expect(item.paymentBreakdown).toMatchObject({ principalPaid: 400, interestPaid: 100, totalPaid: 500 });
    expect(getInstallmentOutstanding(item, new Date(payment.processedAt), 0).base).toBe(500);
    expect(item.needsFiscalReview).toBe(true);
    const reversed = reverseLatestInstallmentPayment(output.loan, 0, 'reversal-new', payment.processedAt, 0);
    expect(reversed.reversedAmount).toBe(100);
    expect(reversed.loan.installments[0].paidAmount).toBe(400);
    expect(getInstallmentOutstanding(reversed.loan.installments[0], new Date(payment.processedAt), 0).base).toBe(600);
    expect(() => reverseLatestInstallmentPayment(reversed.loan, 0, 'reversal-old', payment.processedAt, 0))
      .toThrow('HISTORICO_PAGAMENTO_REQUER_REVISAO');
  });
  it('bloqueia pagamento sem data ou com atraso historico desconhecido', () => {
    for (const lastPaymentDate of [undefined, '2026-12-29T12:00:00Z']) {
      const installment = old({ lastPaymentDate });
      const loan = buildLoan([installment], { amount: 900 });
      expect(getInstallmentOutstanding(installment, new Date(payment.processedAt), 0).base).toBe(600);
      expect(() => applyLoanPaymentToCurrentLoan(loan, { ...payment, processedAt: '2026-12-30T12:00:00Z' }, 0))
        .toThrow('HISTORICO_PAGAMENTO_REQUER_REVISAO');
      expect(installment.paidAmount).toBe(400);
    }
  });
  it('nao infere comissao historica de colaborador ausente', () => {
    const loan = buildLoan([old()], { amount: 900, collaboratorId: 'test-c', collaboratorCommissionPercent: 20 });
    expect(() => applyLoanPaymentToCurrentLoan(loan, payment, 0)).toThrow('HISTORICO_PAGAMENTO_REQUER_REVISAO');
  });
  it('nao infere uma data unica para varios pagamentos antigos', () => {
    const loan = buildLoan([old({ lastPaidValue: 100 })], { amount: 900 });
    expect(() => applyLoanPaymentToCurrentLoan(loan, payment, 0)).toThrow('HISTORICO_PAGAMENTO_REQUER_REVISAO');
  });
  it('nao perde recebimento antigo quando ja existe registro novo incompleto', () => {
    const installment = old({
      paidAmount: 500, partialPaid: 500,
      paymentEntries: [{id:'new-100', recordedAt:payment.processedAt, kind:'PAYMENT', principalPaid:100,
        interestPaid:0, lateFeePaid:0, serviceFeePaid:0, discountApplied:0, totalPaid:100}],
    });
    expect(getInstallmentOutstanding(installment, new Date(payment.processedAt), 0).base).toBe(500);
    expect(() => applyLoanPaymentToCurrentLoan(buildLoan([installment], {amount:900}), payment, 0))
      .toThrow('HISTORICO_PAGAMENTO_REQUER_REVISAO');
  });
  it('mantem multa posterior baseada no saldo correto', () => {
    const result = applyLoanPaymentToCurrentLoan(buildLoan([old()], {amount:900}), payment, 0.01);
    expect(getInstallmentOutstanding(result.loan.installments[0], new Date('2026-12-30T12:00:00'), 0.01))
      .toEqual({base:500, lateFee:10, total:510});
  });
});
