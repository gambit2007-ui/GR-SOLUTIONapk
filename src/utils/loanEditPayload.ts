import type { Loan } from '../types';

// Contract identity and funding remain untouched when editing the payment schedule.
export const toEditableLoanTerms = (loan: Partial<Loan>): Partial<Loan> => ({
  interestRate: loan.interestRate,
  interestType: loan.interestType,
  monthlyPaidInterestRate: loan.monthlyPaidInterestRate,
  monthlyAccruedInterestRate: loan.monthlyAccruedInterestRate,
  frequency: loan.frequency,
  dailyChargeDays: loan.dailyChargeDays,
  installmentCount: loan.installmentCount,
  installmentsCount: loan.installmentsCount,
  totalToReturn: loan.totalToReturn,
  installmentValue: loan.installmentValue,
  dueDate: loan.dueDate,
  startDate: loan.startDate,
  installments: loan.installments,
});
