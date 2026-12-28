import type { CashMovement, Loan } from '../types';
import { getInstallmentOutstanding, roundMoney } from './financialEngine';
import { normalizeInstallmentStatus, normalizeLoanStatus } from './loanCompat';

export interface CollaboratorPortfolioSummary {
  contracts: number;
  customers: number;
  lent: number;
  recovered: number;
  commissionPaid: number;
  overdueContracts: number;
  overdueAmount: number;
}

export const calculateCollaboratorPortfolio = (
  collaboratorId: string,
  month: string,
  loans: Loan[],
  movements: CashMovement[],
  now = new Date(),
  dailyLateFeeRate?: number,
): CollaboratorPortfolioSummary => {
  const linked = loans.filter((loan) => loan.collaboratorId === collaboratorId);
  const monthLoans = linked.filter((loan) => loan.startDate.startsWith(month) && normalizeLoanStatus(loan.status) !== 'CANCELLED');
  const linkedIds = new Set(linked.map((loan) => loan.id));
  const receipts = movements.filter((movement) => linkedIds.has(movement.loanId || '') &&
    movement.date.startsWith(month) && ['PAGAMENTO', 'ESTORNO'].includes(movement.type));
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const overdue = linked.filter((loan) => normalizeLoanStatus(loan.status) !== 'CANCELLED' &&
    normalizeLoanStatus(loan.status) !== 'COMPLETED' && loan.installments.some((item) =>
      normalizeInstallmentStatus(item.status) !== 'PAID' && item.dueDate < today &&
      getInstallmentOutstanding(item, now, dailyLateFeeRate).total > 0));

  return {
    contracts: monthLoans.length,
    customers: new Set(monthLoans.map((loan) => loan.customerId)).size,
    lent: roundMoney(monthLoans.reduce((sum, loan) => sum + loan.amount, 0)),
    recovered: roundMoney(receipts.reduce((sum, movement) => sum + (movement.type === 'ESTORNO' ? -1 : 1) * movement.amount, 0)),
    commissionPaid: roundMoney(receipts.reduce((sum, movement) => sum + (movement.type === 'ESTORNO' ? -1 : 1) * Number(movement.collaboratorCommissionPaid || 0), 0)),
    overdueContracts: overdue.length,
    overdueAmount: roundMoney(overdue.reduce((sum, loan) => sum + loan.installments.reduce((itemSum, item) =>
      itemSum + (item.dueDate < today ? getInstallmentOutstanding(item, now, dailyLateFeeRate).total : 0), 0), 0)),
  };
};
