import { describe, expect, it } from 'vitest';
import { toEditableLoanTerms } from '../loanEditPayload';

describe('toEditableLoanTerms', () => {
  it('preserva a nova data sem reenviar capital, cliente ou origem do contrato', () => {
    const installments = [{ number: 1, amount: 2800, dueDate: '2026-11-05', paidAmount: 0, status: 'PENDENTE' as const }];
    const result = toEditableLoanTerms({
      customerId: 'cliente-1', amount: 2000, paidAmount: 0,
      funding: { source: 'GR', investorId: 'GR-SOLUTION', investorName: 'GR Solutions' },
      formalizationType: 'DIRECT', provider: 'GR', status: 'ATIVO',
      interestRate: 40, interestType: 'SIMPLES', frequency: 'MENSAL',
      startDate: '2026-11-05', dueDate: '2026-11-05', installments,
    });

    expect(result).toMatchObject({ startDate: '2026-11-05', dueDate: '2026-11-05', installments });
    for (const immutableField of ['customerId', 'amount', 'paidAmount', 'funding', 'formalizationType', 'provider', 'status']) {
      expect(result).not.toHaveProperty(immutableField);
    }
  });
});
