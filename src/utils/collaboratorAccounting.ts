import type { Loan } from '../types';
import { roundMoney } from './financialEngine';

export const addCollaboratorCommissionToPayment = (
  loan: Loan,
  operationId: string,
): { loan: Loan; commissionPaid: number } => {
  if (!loan.collaboratorId) return { loan, commissionPaid: 0 };
  const percent = Number(loan.collaboratorCommissionPercent);
  if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) {
    throw new Error('COMISSAO_COLABORADOR_INVALIDA');
  }

  let commissionPaid = 0;
  const installments = loan.installments.map((installment) => ({
    ...installment,
    paymentEntries: installment.paymentEntries?.map((entry, index, entries) => {
      if (entry.operationId !== operationId || entry.kind === 'REVERSAL') return entry;
      const earlier = entries.slice(0, index);
      const priorInterest = earlier.reduce((sum, item) => sum + Number(item.interestPaid || 0), 0);
      const priorCommission = earlier.reduce((sum, item) => sum + Number(item.collaboratorCommissionPaid || 0), 0);
      const totalCommission = roundMoney(Math.max(priorInterest + Number(entry.interestPaid || 0), 0) * percent / 100);
      const commission = roundMoney(totalCommission - priorCommission);
      if (commission < 0 || commission > Number(entry.totalPaid || 0)) {
        throw new Error('COMISSAO_COLABORADOR_INVALIDA');
      }
      commissionPaid = roundMoney(commissionPaid + commission);
      return { ...entry, collaboratorCommissionPaid: commission };
    }),
  }));
  return { loan: { ...loan, installments }, commissionPaid };
};
