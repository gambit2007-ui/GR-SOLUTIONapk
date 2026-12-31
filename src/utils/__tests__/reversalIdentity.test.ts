import { describe, expect, it } from 'vitest';
import type { Loan } from '../../types';
import { reversalOperationId } from '../reversalIdentity';
import { applyLoanPaymentToCurrentLoan, getLatestReversiblePayment, reverseLatestInstallmentPayment } from '../financialEngine';
import { addCollaboratorCommissionToPayment } from '../collaboratorAccounting';

const fixture = (): Loan => ({ id: 'fixture-loan', customerId: 'fixture', customerName: 'Ficticio',
  collaboratorId: 'collab', collaboratorCommissionPercent: 30, amount: 1000,
  interestRate: 30, frequency: 'MENSAL', interestType: 'PRICE', startDate: '2026-11-01', status: 'ATIVO',
  installments: [1,2].map(number => ({ number, amount: 650, expectedPrincipal: 500, expectedInterest: 150,
    dueDate: '2026-11-27', status: 'PENDENTE' })) });
const pay = (loan: Loan, id: string, amount: number, installmentIndex = 0) =>
  addCollaboratorCommissionToPayment(applyLoanPaymentToCurrentLoan(loan, {
    operationId: id, amount, installmentIndex, applyMode: 'INSTALLMENTS', processedAt: '2026-11-10T12:00:00Z'
  }, 0).loan, id).loan;
const reverse = (loan: Loan, index: number, id: string, target: string) =>
  reverseLatestInstallmentPayment(loan, index, id, '2026-11-11T12:00:00Z', 0, target);
describe('estorno vinculado ao pagamento confirmado', () => {
  it('mantem a mesma chave depois de refresh; distingue parcelas, contratos e pagamentos', async () => {
    const key = await reversalOperationId('loan1', 0, 'payment');
    expect(await reversalOperationId('loan1', 0, 'payment')).toBe(key);
    expect(await reversalOperationId('loan1', 1, 'payment')).not.toBe(key);
    expect(await reversalOperationId('loan2', 0, 'payment')).not.toBe(key);
    expect(await reversalOperationId('loan1', 0, 'other')).not.toBe(key);
  });
  it('retry de alvo antigo nao estorna o anterior; nova escolha explicita funciona e preserva a outra parcela', () => {
    let loan = pay(fixture(), 'first', 100);
    loan = pay(loan, 'second', 200);
    loan = pay(loan, 'other-installment', 100, 1);
    const second = getLatestReversiblePayment(loan.installments[0]);
    const firstReverse = reverse(loan, 0, 'reversal-test-1', second.id);
    expect(firstReverse).toMatchObject({ reversedAmount: 200, reversedCommission: 15 });
    expect(firstReverse.loan.installments[0].paidAmount).toBe(100);
    expect(() => reverse(firstReverse.loan, 0, 'reversal-new-id', second.id)).toThrow('ESTORNO_ALVO_DESATUALIZADO');
    const first = getLatestReversiblePayment(firstReverse.loan.installments[0]);
    const legitimate = reverse(firstReverse.loan, 0, 'reversal-test-2', first.id);
    expect(legitimate).toMatchObject({ reversedAmount: 100, reversedCommission: 30 });
    expect(legitimate.loan.installments[1].paidAmount).toBe(100);
  });
  it('rejeita historico sem identificador verificavel, duplicado ou ambíguo', () => {
    const loan = pay(fixture(), 'first', 100);
    const item = loan.installments[0];
    expect(() => getLatestReversiblePayment({ ...item, paymentEntries: [] })).toThrow('HISTORICO_PAGAMENTO_REQUER_REVISAO');
    expect(() => getLatestReversiblePayment({ ...item, paymentEntries: [...item.paymentEntries!, ...item.paymentEntries!] })).toThrow('HISTORICO_PAGAMENTO_REQUER_REVISAO');
  });
  it('novo pagamento concorrente torna confirmacao anterior desatualizada', () => {
    const first = pay(fixture(), 'first', 100);
    const target = getLatestReversiblePayment(first.installments[0]);
    const concurrent = pay(first, 'concurrent', 50);
    expect(() => reverse(concurrent, 0, 'old-confirmation', target.id)).toThrow('ESTORNO_ALVO_DESATUALIZADO');
  });
});
