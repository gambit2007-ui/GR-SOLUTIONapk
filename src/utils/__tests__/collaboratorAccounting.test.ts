import { describe, expect, it } from 'vitest';
import type { CashMovement, Installment, Loan } from '../../types';
import { addCollaboratorCommissionToPayment } from '../collaboratorAccounting';
import { calculateCollaboratorPortfolio } from '../collaboratorPortfolio';
import { applyLoanPaymentToCurrentLoan, reverseLatestInstallmentPayment, roundMoney } from '../financialEngine';
import { buildRealizedIncome } from '../realizedIncome';
import { buildMonthlyCashReportData } from '../monthlyCashReportPdf';

const loan = (installments: Installment[], overrides: Partial<Loan> = {}): Loan => ({
  id: 'loan-collaborator', customerId: 'customer-1', customerName: 'Cliente',
  collaboratorId: 'joao', collaboratorName: 'Joao', collaboratorCommissionPercent: 30,
  amount: 1000, interestRate: 30, frequency: 'MENSAL', interestType: 'SIMPLES',
  startDate: '2026-11-01', status: 'ATIVO', installments, ...overrides,
});
const installment = (number: number, amount: number, principal: number, interest: number): Installment => ({
  number, amount, expectedPrincipal: principal, expectedInterest: interest,
  dueDate: `2026-${number === 1 ? '11' : '12'}-27`, status: 'PENDENTE',
});
const pay = (current: Loan, operationId: string, amount: number, installmentIndex = 0) => {
  const applied = applyLoanPaymentToCurrentLoan(current, {
    operationId, amount, installmentIndex, applyMode: 'INSTALLMENTS',
    processedAt: '2026-11-10T12:00:00.000Z',
  }, 0);
  return addCollaboratorCommissionToPayment(applied.loan, operationId);
};

describe('comissao do colaborador', () => {
  it('reconcilia 120 clientes, seis carteiras, dez taxas e pagamentos parciais em quatro parcelas', () => {
    const rates = [5, 10, 12.5, 17.5, 20, 30, 40, 50, 67.5, 90];
    const loans: Loan[] = [];
    const movements: CashMovement[] = [];
    let grossTotal = 0;
    let commissionTotal = 0;
    let principalTotal = 0;
    let interestTotal = 0;

    for (let customerIndex = 0; customerIndex < 120; customerIndex += 1) {
      const principal = 1000 + customerIndex * 20;
      const scheduledPrincipal = principal / 4;
      const scheduledInterest = Array.from({ length: 4 }, (_, installmentIndex) =>
        roundMoney(35 + ((customerIndex + installmentIndex) % 13) * 3.15));
      const rate = rates[customerIndex % rates.length];
      const collaboratorId = `collaborator-${customerIndex % 6}`;
      const loanId = `loan-matrix-${customerIndex}`;
      let current = loan(scheduledInterest.map((interest, installmentIndex) =>
        installment(installmentIndex + 1, scheduledPrincipal + interest, scheduledPrincipal, interest)), {
        id: loanId,
        customerId: `customer-${customerIndex}`,
        customerName: `Cliente ${customerIndex}`,
        collaboratorId,
        collaboratorCommissionPercent: rate,
        amount: principal,
        interestType: 'PRICE',
        interestRate: roundMoney(scheduledInterest.reduce((sum, value) => sum + value, 0) / principal * 100),
      });

      for (let installmentIndex = 0; installmentIndex < 4; installmentIndex += 1) {
        const amount = Number(current.installments[installmentIndex].amount);
        const pieces = [roundMoney(amount * 0.27), roundMoney(amount * 0.31)];
        pieces.push(roundMoney(amount - pieces[0] - pieces[1]));
        let installmentCommission = 0;
        for (let pieceIndex = 0; pieceIndex < pieces.length; pieceIndex += 1) {
          const operationId = `${loanId}-${installmentIndex}-${pieceIndex}`;
          const output = applyLoanPaymentToCurrentLoan(current, {
            operationId, amount: pieces[pieceIndex], installmentIndex,
            applyMode: 'INSTALLMENTS', processedAt: '2026-11-10T12:00:00.000Z',
          }, 0);
          const paid = addCollaboratorCommissionToPayment(output.loan, operationId);
          const net = roundMoney(output.appliedAmount - paid.commissionPaid);
          expect(output.unappliedAmount).toBe(0);
          expect(net).toBeGreaterThan(0);
          expect(roundMoney(net + paid.commissionPaid)).toBe(output.appliedAmount);
          movements.push({ id: operationId, operationId, loanId, collaboratorId,
            type: 'PAGAMENTO', amount: net, grossAmount: output.appliedAmount,
            collaboratorCommissionPaid: paid.commissionPaid, date: '2026-11-10', description: 'Pagamento sintetico' });
          grossTotal = roundMoney(grossTotal + output.appliedAmount);
          commissionTotal = roundMoney(commissionTotal + paid.commissionPaid);
          installmentCommission = roundMoney(installmentCommission + paid.commissionPaid);
          current = paid.loan;
        }
        expect(installmentCommission).toBe(roundMoney(scheduledInterest[installmentIndex] * rate / 100));
      }
      expect(current.status).toBe('QUITADO');
      loans.push(current);
      principalTotal = roundMoney(principalTotal + principal);
      interestTotal = roundMoney(interestTotal + scheduledInterest.reduce((sum, value) => sum + value, 0));
    }

    expect(loans).toHaveLength(120);
    expect(movements).toHaveLength(1440);
    const realized = buildRealizedIncome(loans, movements).monthly['2026-11'];
    expect(realized.principalRecovered).toBe(principalTotal);
    expect(realized.interestReceived).toBe(interestTotal);
    expect(realized.collaboratorCommissionPaid).toBe(commissionTotal);
    expect(realized.totalPaid).toBe(roundMoney(grossTotal - commissionTotal));
    for (let collaboratorIndex = 0; collaboratorIndex < 6; collaboratorIndex += 1) {
      const collaboratorId = `collaborator-${collaboratorIndex}`;
      const portfolio = calculateCollaboratorPortfolio(collaboratorId, '2026-11', loans, movements,
        new Date('2026-11-10T12:00:00.000Z'));
      const associated = movements.filter((movement) => movement.collaboratorId === collaboratorId);
      expect(portfolio.contracts).toBe(20);
      expect(portfolio.customers).toBe(20);
      expect(portfolio.recovered).toBe(roundMoney(associated.reduce((sum, movement) => sum + movement.amount, 0)));
      expect(portfolio.commissionPaid).toBe(roundMoney(associated.reduce((sum, movement) =>
        sum + Number(movement.collaboratorCommissionPaid || 0), 0)));
      expect(portfolio.overdueContracts).toBe(0);
    }
  });

  it('retém apenas a porcentagem dos juros recebidos, sem reduzir o principal da GR', () => {
    const result = pay(loan([installment(1, 1300, 1000, 300)]), 'operation-1', 1300);
    expect(result.commissionPaid).toBe(90);
    expect(result.loan.installments[0].paymentEntries?.[0]).toMatchObject({
      principalPaid: 1000, interestPaid: 300, collaboratorCommissionPaid: 90,
    });
    expect(1300 - result.commissionPaid).toBe(1210);
  });

  it('reconhece a comissão em cada parcela PRICE e a ajusta em pagamento parcial', () => {
    const current = loan([
      installment(1, 650, 500, 150), installment(2, 650, 500, 150),
    ], { interestType: 'PRICE' });
    const first = pay(current, 'operation-first', 100);
    const second = pay(first.loan, 'operation-second', 550);
    const third = pay(second.loan, 'operation-third', 650, 1);
    expect([first.commissionPaid, second.commissionPaid, third.commissionPaid]).toEqual([30, 15, 45]);
    expect(third.loan.installments.map((item) => item.paymentEntries?.reduce((sum, entry) =>
      sum + Number(entry.collaboratorCommissionPaid || 0), 0))).toEqual([45, 45]);
  });

  it('estorna a comissão junto com o pagamento e preserva os lançamentos assinados', () => {
    const paid = pay(loan([installment(1, 1300, 1000, 300)]), 'operation-pay', 1300);
    const reversed = reverseLatestInstallmentPayment(paid.loan, 0, 'operation-reverse', '2026-11-11T12:00:00.000Z', 0);
    expect(reversed).toMatchObject({ reversedAmount: 1300, reversedCommission: 90 });
    expect(reversed.loan.installments[0].paymentEntries?.map((entry) => entry.collaboratorCommissionPaid)).toEqual([90, -90]);
    expect(buildRealizedIncome([reversed.loan], []).totals).toMatchObject({
      interestReceived: 0, totalPaid: 0, collaboratorCommissionPaid: 0,
    });
  });

  it('mostra caixa líquido e lucro após comissão, sem criar comissão prevista', () => {
    const paid = pay(loan([installment(1, 1300, 1000, 300)]), 'operation-pay', 1300);
    const movements: CashMovement[] = [{ id: 'operation-pay', operationId: 'operation-pay',
      loanId: paid.loan.id, type: 'PAGAMENTO', amount: 1210, grossAmount: 1300,
      collaboratorCommissionPaid: 90, collaboratorId: 'joao',
      date: '2026-11-10', description: 'Pagamento' }];
    const income = buildRealizedIncome([paid.loan], movements).monthly['2026-11'];
    expect(income).toMatchObject({ principalRecovered: 1000, interestReceived: 300,
      totalPaid: 1210, collaboratorCommissionPaid: 90 });
    const report = buildMonthlyCashReportData({ year: 2026, month: 11,
      loans: [paid.loan], cashMovements: movements, monthlySnapshots: [] });
    expect(report).toMatchObject({ totalEntries: 1210, realizedFinancialRevenue: 300,
      collaboratorCommissionPaid: 90, operatingExpenses: 90, netProfit: 210 });
    expect(calculateCollaboratorPortfolio('joao', '2026-11', [paid.loan], movements,
      new Date('2026-11-10T12:00:00.000Z'))).toMatchObject({
      contracts: 1, customers: 1, lent: 1000, recovered: 1210, commissionPaid: 90, overdueContracts: 0,
    });
  });
});
