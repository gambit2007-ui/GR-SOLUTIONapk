import type {
  Installment,
  InstallmentPaymentEntry,
  Loan,
  LoanPaymentRequest,
  PaymentBreakdown,
} from '../types';
import { buildInstallmentDueDate, getLocalISODate } from './dateTime.js';
import { calculateInstallmentLateFee } from './lateFee.js';
import { installmentAmount, installmentPaidAmount, normalizeInstallmentStatus, normalizeLoanStatus } from './loanCompat.js';
import { buildPaymentBreakdown } from './paymentBreakdown.js';

export const roundMoney = (value: number): number =>
  Number((Number.isFinite(value) ? value : 0).toFixed(2));

const EMPTY_BREAKDOWN: PaymentBreakdown = {
  principalPaid: 0,
  interestPaid: 0,
  lateFeePaid: 0,
  serviceFeePaid: 0,
  discountApplied: 0,
  totalPaid: 0,
};

export const addBreakdowns = (left: PaymentBreakdown, right: PaymentBreakdown): PaymentBreakdown => ({
  principalPaid: roundMoney(Number(left.principalPaid || 0) + Number(right.principalPaid || 0)),
  interestPaid: roundMoney(Number(left.interestPaid || 0) + Number(right.interestPaid || 0)),
  lateFeePaid: roundMoney(Number(left.lateFeePaid || 0) + Number(right.lateFeePaid || 0)),
  serviceFeePaid: roundMoney(Number(left.serviceFeePaid || 0) + Number(right.serviceFeePaid || 0)),
  discountApplied: roundMoney(Number(left.discountApplied || 0) + Number(right.discountApplied || 0)),
  totalPaid: roundMoney(Number(left.totalPaid || 0) + Number(right.totalPaid || 0)),
});

export const getInstallmentRecordedBreakdown = (installment: Installment): PaymentBreakdown => {
  const entries = Array.isArray(installment.paymentEntries) ? installment.paymentEntries : [];
  if (entries.length > 0) {
    return entries.reduce<PaymentBreakdown>((total, entry) => addBreakdowns(total, entry), EMPTY_BREAKDOWN);
  }
  return installment.paymentBreakdown ? addBreakdowns(EMPTY_BREAKDOWN, installment.paymentBreakdown) : { ...EMPTY_BREAKDOWN };
};

export const getInstallmentBaseRemaining = (installment: Installment | null | undefined): number => {
  if (!installment || normalizeInstallmentStatus(installment.status) === 'PAID') return 0;
  const amount = roundMoney(installmentAmount(installment));
  const breakdown = getInstallmentRecordedBreakdown(installment);
  const allocatedBase = roundMoney(
    breakdown.principalPaid + breakdown.interestPaid + breakdown.discountApplied,
  );

  // Do not resurrect previously received legacy cash as debt.
  const unclassifiedPaid = roundMoney(Math.max(installmentPaidAmount(installment) - breakdown.totalPaid, 0));
  return roundMoney(Math.max(amount - Math.max(allocatedBase, 0) - unclassifiedPaid, 0));
};

export interface InstallmentOutstanding {
  base: number;
  lateFee: number;
  total: number;
}

export const getInstallmentOutstanding = (
  installment: Installment | null | undefined,
  referenceDate = new Date(),
  dailyLateFeeRate?: number,
): InstallmentOutstanding => {
  if (!installment || normalizeInstallmentStatus(installment.status) === 'PAID') {
    return { base: 0, lateFee: 0, total: 0 };
  }

  const base = getInstallmentBaseRemaining(installment);
  const lateFee = calculateInstallmentLateFee(installment, referenceDate, dailyLateFeeRate);
  return { base, lateFee, total: roundMoney(base + lateFee) };
};

const resolveLoanTotalReceivable = (loan: Loan): number => {
  const installmentTotal = (Array.isArray(loan.installments) ? loan.installments : [])
    .reduce((sum, installment) => sum + installmentAmount(installment), 0);
  return roundMoney(installmentTotal || Number(loan.totalToReturn || 0) || Number(loan.amount || 0));
};

const getNormalizedInterestType = (loan: Loan): 'SIMPLE' | 'PRICE' | 'SPLIT' => {
  const normalized = String(loan.interestType || '').trim().toUpperCase();
  if (normalized === 'PRICE') return 'PRICE';
  if (normalized === 'SPLIT') return 'SPLIT';
  return 'SIMPLE';
};

const isPriceLoan = (loan: Loan): boolean => getNormalizedInterestType(loan) === 'PRICE';
const isScheduledLoan = (loan: Loan): boolean => getNormalizedInterestType(loan) !== 'SIMPLE';

const resolveExpectedComposition = (
  loan: Loan,
  installment: Installment,
): { principal: number | undefined; interest: number | undefined } => {
  const expectedPrincipal = Number(installment.expectedPrincipal);
  const expectedInterest = Number(installment.expectedInterest);
  if (Number.isFinite(expectedPrincipal) && Number.isFinite(expectedInterest)) {
    return {
      principal: roundMoney(Math.max(expectedPrincipal, 0)),
      interest: roundMoney(Math.max(expectedInterest, 0)),
    };
  }

  if (getNormalizedInterestType(loan) !== 'SPLIT') {
    return { principal: installment.expectedPrincipal, interest: installment.expectedInterest };
  }

  const installments = Array.isArray(loan.installments) ? loan.installments : [];
  const lastNumber = installments.reduce(
    (highest, item) => Math.max(highest, Number(item.number || 0)),
    0,
  );
  const amount = roundMoney(installmentAmount(installment));
  const isFinalInstallment = Number(installment.number || 0) === lastNumber;
  const principal = isFinalInstallment
    ? roundMoney(Math.min(Math.max(Number(loan.amount || 0), 0), amount))
    : 0;

  return {
    principal,
    interest: roundMoney(Math.max(amount - principal, 0)),
  };
};

const ensureLegacyPaymentEntry = (installment: Installment): InstallmentPaymentEntry[] => {
  const entries = Array.isArray(installment.paymentEntries) ? [...installment.paymentEntries] : [];
  if (entries.length > 0 || !installment.paymentBreakdown) return entries;

  const recordedAt = installment.paymentDate || installment.paidAt || installment.lastPaymentDate;
  if (!recordedAt) return entries;
  return [{
    id: `legacy-${installment.id || installment.number}`,
    recordedAt,
    kind: 'PAYMENT',
    ...installment.paymentBreakdown,
    installmentNumber: installment.number,
  }];
};

// Preserve known receipts before adding a new one. Reconstruct only a
// documented pre-due receipt with known contractual allocation; ambiguous
// history must be reviewed before any cash movement is written.
const prepareInstallmentHistory = (loan: Loan, source: Installment, processedAt: string): Installment => {
  const recorded = getInstallmentRecordedBreakdown(source);
  const paid = roundMoney(installmentPaidAmount(source));
  const entries = Array.isArray(source.paymentEntries) ? source.paymentEntries : [];
  const review = () => { throw new Error('HISTORICO_PAGAMENTO_REQUER_REVISAO'); };
  if (roundMoney(recorded.principalPaid + recorded.interestPaid + recorded.lateFeePaid + recorded.serviceFeePaid) !== recorded.totalPaid) review();
  if (entries.length) {
    if (paid > recorded.totalPaid || entries.some(e => Number.isNaN(new Date(e.recordedAt).getTime()))) review();
    if (source.paymentBreakdown && Object.keys(EMPTY_BREAKDOWN).some(k => {
      const f = k as keyof PaymentBreakdown;
      return roundMoney(source.paymentBreakdown![f]) !== recorded[f];
    })) review();
    return source;
  }
  if (paid <= 0 && recorded.totalPaid === 0 && recorded.discountApplied === 0) return source;
  // A missing legacy commission cannot be inferred from the gross receipt.
  if (loan.collaboratorId) review();
  const recordedAt = source.lastPaymentDate || source.paymentDate || source.paidAt;
  const paymentDay = recordedAt ? new Date(recordedAt) : null;
  if (!paymentDay || Number.isNaN(paymentDay.getTime()) || paymentDay.getTime() > new Date(processedAt).getTime()) review();
  let breakdown = source.paymentBreakdown;
  let inferred = false;
  if (!breakdown || (recorded.totalPaid === 0 && paid > 0)) {
    const expected = resolveExpectedComposition(loan, source);
    const type = getNormalizedInterestType(loan);
    const amount = roundMoney(installmentAmount(source));
    if (paid <= 0 || paid > amount || roundMoney(Number(source.lastPaidValue || 0)) !== paid || source.needsFiscalReview || Number(source.carriedLateFee || 0) > 0 ||
        getLocalISODate(paymentDay!) > source.dueDate ||
        (type !== 'SIMPLE' && (!Number.isFinite(expected.principal) || !Number.isFinite(expected.interest) ||
          roundMoney(Number(expected.principal) + Number(expected.interest)) !== amount)) ||
        (type === 'SIMPLE' && !(Number(loan.amount) > 0 && resolveLoanTotalReceivable(loan) >= Number(loan.amount)))) review();
    breakdown = buildPaymentBreakdown({
      loan: { id: loan.id, type, totalAmount: Number(loan.amount), totalReceivable: resolveLoanTotalReceivable(loan) },
      installment: { id: source.id, amount, expectedPrincipal: expected.principal, expectedInterest: expected.interest },
      paidAmount: paid,
    });
    inferred = true;
  } else if (paid > recorded.totalPaid) review();
  const entry: InstallmentPaymentEntry = {
    ...breakdown!,
    id: 'legacy-recovered-' + (source.id || source.number),
    installmentNumber: source.number, recordedAt: recordedAt!, kind: 'PAYMENT',
  };
  return {
    ...source, paidAmount: Math.max(paid, breakdown!.totalPaid), paymentEntries: [entry], paymentBreakdown: breakdown,
    breakdownSource: inferred ? 'legacy_reconstructed_before_due' : source.breakdownSource,
    needsFiscalReview: inferred || source.needsFiscalReview || undefined,
  };
};

interface AppliedInstallment {
  installment: Installment;
  appliedAmount: number;
  breakdown: PaymentBreakdown | null;
}

const applyAmountToInstallment = (
  loan: Loan,
  source: Installment,
  requestedAmount: number,
  operationId: string,
  entrySuffix: string,
  processedAt: string,
  dailyLateFeeRate: number | undefined,
  discountApplied = 0,
): AppliedInstallment => {
  if (normalizeInstallmentStatus(source.status) === 'PAID') return { installment: source, appliedAmount: 0, breakdown: null };
  const installment = { ...prepareInstallmentHistory(loan, source, processedAt) };
  const outstanding = getInstallmentOutstanding(installment, new Date(processedAt), dailyLateFeeRate);
  const safeDiscount = roundMoney(Math.min(Math.max(discountApplied, 0), outstanding.base));
  const maximumPayment = roundMoney(Math.max(outstanding.total - safeDiscount, 0));
  const appliedAmount = roundMoney(Math.min(Math.max(requestedAmount, 0), maximumPayment));
  if (appliedAmount <= 0 && safeDiscount <= 0) {
    return { installment, appliedAmount: 0, breakdown: null };
  }

  const previousBreakdown = getInstallmentRecordedBreakdown(installment);
  const expectedComposition = resolveExpectedComposition(loan, installment);
  const lateFeePaid = roundMoney(Math.min(appliedAmount, outstanding.lateFee));
  const breakdown = buildPaymentBreakdown({
    loan: {
      id: loan.id,
      type: getNormalizedInterestType(loan),
      totalAmount: Number(loan.amount || 0),
      totalReceivable: resolveLoanTotalReceivable(loan),
    },
    installment: {
      id: installment.id,
      amount: installmentAmount(installment),
      expectedPrincipal: expectedComposition.principal,
      expectedInterest: expectedComposition.interest,
    },
    paidAmount: appliedAmount,
    lateFeePaid,
    discountApplied: safeDiscount,
    previousPrincipalPaid: previousBreakdown.principalPaid,
    previousInterestPaid: previousBreakdown.interestPaid,
  });
  const paymentEntries = ensureLegacyPaymentEntry(installment);
  const entry: InstallmentPaymentEntry = {
    id: `${operationId}-${entrySuffix}`,
    operationId,
    installmentNumber: installment.number,
    recordedAt: processedAt,
    kind: 'PAYMENT',
    principalPaid: breakdown.principalPaid,
    interestPaid: breakdown.interestPaid,
    lateFeePaid: breakdown.lateFeePaid,
    serviceFeePaid: breakdown.serviceFeePaid,
    discountApplied: breakdown.discountApplied,
    totalPaid: breakdown.totalPaid,
  };
  const mergedBreakdown = addBreakdowns(previousBreakdown, breakdown);
  const cumulativePaid = roundMoney(Math.max(installmentPaidAmount(installment), previousBreakdown.totalPaid) + appliedAmount);
  const baseAfter = roundMoney(Math.max(outstanding.base - breakdown.principalPaid - breakdown.interestPaid - safeDiscount, 0));
  const lateFeeAfter = roundMoney(Math.max(outstanding.lateFee - lateFeePaid, 0));
  const isPaid = baseAfter <= 0.01 && lateFeeAfter <= 0.01;

  installment.paymentEntries = [...paymentEntries, entry];
  installment.paymentBreakdown = mergedBreakdown;
  installment.paidAmount = cumulativePaid;
  installment.partialPaid = isPaid ? 0 : cumulativePaid;
  installment.lastPaymentDate = processedAt;
  installment.lastPaidValue = appliedAmount;
  installment.needsFiscalReview = installment.needsFiscalReview || breakdown.needsFiscalReview || undefined;
  if (isPaid) {
    installment.status = 'PAGO';
    installment.paymentDate = processedAt;
  } else {
    installment.status = 'PENDENTE';
  }

  return { installment, appliedAmount, breakdown };
};

export interface EarlySettlementEntry {
  installmentIndex: number;
  outstanding: number;
  payable: number;
  discount: number;
}

export interface EarlySettlementQuote {
  loanId: string;
  totalOutstanding: number;
  discount: number;
  payoffAmount: number;
  entries: EarlySettlementEntry[];
}

const getCalendarDay = (value: string | Date): number | null => {
  const date = value instanceof Date ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
};

const periodsUntilDue = (loan: Loan, dueDate: string, referenceDate: Date): number => {
  const dueDay = getCalendarDay(`${dueDate}T12:00:00`);
  const referenceDay = getCalendarDay(referenceDate);
  if (dueDay === null || referenceDay === null || dueDay <= referenceDay) return 0;
  const days = Math.max(Math.ceil((dueDay - referenceDay) / (24 * 60 * 60 * 1000)), 1);
  const frequency = String(loan.frequency || '').toUpperCase();
  if (frequency === 'DIARIO' || frequency === 'DAILY') return days;
  if (frequency === 'SEMANAL' || frequency === 'WEEKLY') return Math.max(Math.ceil(days / 7), 1);
  if (frequency === 'QUINZENAL' || frequency === 'BIWEEKLY') return Math.max(Math.ceil(days / 15), 1);
  const due = new Date(`${dueDate}T12:00:00`);
  return Math.max(
    ((due.getFullYear() - referenceDate.getFullYear()) * 12) + due.getMonth() - referenceDate.getMonth(),
    1,
  );
};

export const buildEarlySettlementQuote = (
  loan: Loan,
  referenceDate = new Date(),
  dailyLateFeeRate?: number,
): EarlySettlementQuote | null => {
  if (!isPriceLoan(loan)) return null;
  const periodicRate = Math.max(Number(loan.interestRate || 0) / 100, 0);
  const entries = (Array.isArray(loan.installments) ? loan.installments : []).reduce<EarlySettlementEntry[]>(
    (result, installment, installmentIndex) => {
      const outstanding = getInstallmentOutstanding(installment, referenceDate, dailyLateFeeRate);
      if (outstanding.total <= 0) return result;

      const periods = periodsUntilDue(loan, installment.dueDate, referenceDate);
      const discountedBase = periods > 0 && periodicRate > 0
        ? roundMoney(outstanding.base / Math.pow(1 + periodicRate, periods))
        : outstanding.base;
      const recorded = getInstallmentRecordedBreakdown(installment);
      const remainingContractualInterest = Math.max(
        roundMoney(Number(installment.expectedInterest || 0) - recorded.interestPaid),
        0,
      );
      const discount = periods > 0
        ? roundMoney(Math.min(Math.max(outstanding.base - discountedBase, 0), remainingContractualInterest))
        : 0;
      const payable = roundMoney(outstanding.total - discount);
      result.push({
        installmentIndex,
        outstanding: outstanding.total,
        payable,
        discount,
      });
      return result;
    },
    [],
  );
  if (entries.length === 0) return null;

  const totalOutstanding = roundMoney(entries.reduce((sum, entry) => sum + entry.outstanding, 0));
  const payoffAmount = roundMoney(entries.reduce((sum, entry) => sum + entry.payable, 0));
  return {
    loanId: loan.id,
    totalOutstanding,
    payoffAmount,
    discount: roundMoney(Math.max(totalOutstanding - payoffAmount, 0)),
    entries,
  };
};

const splitAmountEvenly = (total: number, count: number): number[] => {
  const safeCount = Math.max(Math.trunc(count), 0);
  if (safeCount === 0) return [];
  const totalCents = Math.max(Math.round(roundMoney(total) * 100), 0);
  const baseCents = Math.floor(totalCents / safeCount);
  let remainder = totalCents - (baseCents * safeCount);
  return Array.from({ length: safeCount }, () => {
    const receivesExtraCent = remainder > 0;
    if (receivesExtraCent) remainder -= 1;
    const cents = baseCents + (receivesExtraCent ? 1 : 0);
    return roundMoney(cents / 100);
  });
};

export interface LegacyLateFeeRedistributionQuote {
  originalPaymentOperationId: string;
  totalLateFee: number;
  before: number[];
  after: number[];
  installmentTotals: number[];
  totalWithCarriedLateFee: number;
}

export interface RecordedLateFeeRedistribution {
  totalLateFee: number;
  totalWithCarriedLateFee: number;
  installmentTotals: number[];
}

export const getRecordedLateFeeRedistribution = (
  loan: Loan,
  audit: unknown,
  expectedVersion: number,
): RecordedLateFeeRedistribution | null => {
  if (!audit || typeof audit !== 'object' || Array.isArray(audit)) return null;
  const event = audit as Record<string, unknown>;
  const installments = Array.isArray(loan.installments) ? loan.installments : [];
  const fees = event.afterCarriedLateFees;
  const totals = event.installmentTotals;
  const originalPaymentId = event.originalPaymentOperationId;
  if (
    loan.lastOperationType !== 'LATE_FEE_REDISTRIBUTION' ||
    !Number.isSafeInteger(expectedVersion) ||
    Number(loan.version) !== expectedVersion + 1 ||
    event.id !== loan.lastOperationId ||
    event.loanId !== loan.id ||
    event.type !== 'LATE_FEE_REDISTRIBUTION' ||
    event.previousVersion !== expectedVersion ||
    typeof originalPaymentId !== 'string' ||
    originalPaymentId.length === 0 ||
    installments.length !== 10 ||
    !Array.isArray(fees) || fees.length !== installments.length ||
    !Array.isArray(totals) || totals.length !== installments.length ||
    typeof event.totalLateFee !== 'number' ||
    typeof event.totalWithCarriedLateFee !== 'number'
  ) return null;

  const validMoney = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && roundMoney(value) === value;
  if (!validMoney(event.totalLateFee) || event.totalLateFee <= 0 ||
    !validMoney(event.totalWithCarriedLateFee) ||
    !installments.every((installment, index) => (
      installment.id === `${originalPaymentId}-redistributed-${index}` &&
      normalizeInstallmentStatus(installment.status) !== 'PAID' &&
      installmentPaidAmount(installment) === 0 &&
      validMoney(fees[index]) &&
      validMoney(totals[index]) &&
      roundMoney(Number(installment.carriedLateFee || 0)) === fees[index] &&
      roundMoney(installmentAmount(installment) + fees[index]) === totals[index]
    ))) return null;

  if (roundMoney(fees.reduce((sum, fee) => sum + fee, 0)) !== event.totalLateFee ||
    roundMoney(totals.reduce((sum, total) => sum + total, 0)) !== event.totalWithCarriedLateFee) return null;

  return {
    totalLateFee: event.totalLateFee,
    totalWithCarriedLateFee: event.totalWithCarriedLateFee,
    installmentTotals: totals,
  };
};

export const buildLegacyLateFeeRedistributionQuote = (
  loan: Loan,
): LegacyLateFeeRedistributionQuote | null => {
  const installments = Array.isArray(loan.installments) ? loan.installments : [];
  const originalPaymentOperationId = String(loan.lastOperationId || '');
  if (
    normalizeLoanStatus(loan.status) !== 'ACTIVE' ||
    loan.formalizationType === 'BANCARIZED' ||
    loan.provider === 'CREDIGRUPO' ||
    loan.collaboratorId ||
    loan.lastOperationType !== 'PAYMENT' ||
    !originalPaymentOperationId ||
    installments.length !== 10 ||
    !installments.every((installment, index) => (
      installment.id === `${originalPaymentOperationId}-redistributed-${index}` &&
      normalizeInstallmentStatus(installment.status) !== 'PAID' &&
      installmentPaidAmount(installment) === 0 &&
      !installment.paymentBreakdown &&
      !installment.paymentEntries?.length
    ))
  ) return null;

  const rawFees = installments.map((installment) => Number(installment.carriedLateFee || 0));
  if (rawFees.some((amount) => !Number.isFinite(amount) || amount < 0)) return null;
  const before = rawFees.map(roundMoney);
  if (before[0] <= 0 ||
    before.slice(1).some((amount) => amount !== 0)) return null;

  const totalLateFee = before[0];
  const after = splitAmountEvenly(totalLateFee, installments.length);
  const installmentTotals = installments.map((installment, index) =>
    roundMoney(installmentAmount(installment) + after[index]));
  return {
    originalPaymentOperationId,
    totalLateFee,
    before,
    after,
    installmentTotals,
    totalWithCarriedLateFee: roundMoney(installmentTotals.reduce((sum, amount) => sum + amount, 0)),
  };
};

const normalizeFrequency = (loan: Loan): 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' => {
  const frequency = String(loan.frequency || '').toUpperCase();
  if (frequency === 'DIARIO' || frequency === 'DAILY') return 'DAILY';
  if (frequency === 'SEMANAL' || frequency === 'WEEKLY') return 'WEEKLY';
  if (frequency === 'QUINZENAL' || frequency === 'BIWEEKLY') return 'BIWEEKLY';
  return 'MONTHLY';
};

export interface ApplyLoanPaymentOutput {
  loan: Loan;
  appliedAmount: number;
  unappliedAmount: number;
  discountApplied: number;
}

export const applyLoanPaymentToCurrentLoan = (
  currentLoan: Loan,
  request: LoanPaymentRequest,
  dailyLateFeeRate?: number,
): ApplyLoanPaymentOutput => {
  if (!request.operationId.trim()) throw new Error('OPERACAO_INVALIDA');
  if (normalizeLoanStatus(currentLoan.status) === 'CANCELLED') throw new Error('CONTRATO_CANCELADO');
  const processedAtDate = new Date(request.processedAt);
  if (Number.isNaN(processedAtDate.getTime())) throw new Error('DATA_PAGAMENTO_INVALIDA');

  let installments = (Array.isArray(currentLoan.installments) ? currentLoan.installments : []).map((item) => ({ ...item }));
  if (!installments[request.installmentIndex]) throw new Error('PARCELA_INVALIDA');

  let appliedAmount = 0;
  let discountApplied = 0;
  let requestedAmount = roundMoney(Number(request.amount || 0));
  const rawDiscount = Number(request.discountApplied ?? 0);
  if (!Number.isFinite(rawDiscount) || rawDiscount < 0) throw new Error('DESCONTO_INVALIDO');
  const requestedDiscount = roundMoney(rawDiscount);
  if (requestedDiscount > 0 && (currentLoan.formalizationType === 'BANCARIZED' || currentLoan.provider === 'CREDIGRUPO')) {
    throw new Error('DESCONTO_APENAS_GR_DIRETO');
  }
  const fiscalEntries: InstallmentPaymentEntry[] = [];

  if (request.applyMode === 'EARLY_SETTLEMENT') {
    if (requestedDiscount > 0) throw new Error('DESCONTO_MANUAL_NAO_PERMITIDO_NESTE_MODO');
    installments = installments.map(item => normalizeInstallmentStatus(item.status) !== 'PAID'
      ? prepareInstallmentHistory(currentLoan, item, request.processedAt) : item);
    const quote = buildEarlySettlementQuote({ ...currentLoan, installments }, processedAtDate, dailyLateFeeRate);
    if (!quote) throw new Error('QUITACAO_INDISPONIVEL');
    requestedAmount = quote.payoffAmount;
    quote.entries.forEach((quoteEntry, index) => {
      const applied = applyAmountToInstallment(
        currentLoan,
        installments[quoteEntry.installmentIndex],
        quoteEntry.payable,
        request.operationId,
        `settlement-${index}`,
        request.processedAt,
        dailyLateFeeRate,
        quoteEntry.discount,
      );
      installments[quoteEntry.installmentIndex] = applied.installment;
      appliedAmount = roundMoney(appliedAmount + applied.appliedAmount);
      discountApplied = roundMoney(discountApplied + quoteEntry.discount);
    });
  } else {
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) throw new Error('VALOR_INVALIDO');
    const indexes = request.applyMode === 'TOTAL_BALANCE'
      ? installments.map((_, index) => index).reverse()
      : installments.map((_, index) => index).filter((index) => index >= request.installmentIndex);
    let remaining = requestedAmount;
    let remainingDiscount = requestedDiscount;

    for (const index of indexes) {
      if (remaining <= 0 && remainingDiscount <= 0) break;
      const outstanding = getInstallmentOutstanding(installments[index], processedAtDate, dailyLateFeeRate);
      const installmentDiscount = roundMoney(Math.min(remainingDiscount, outstanding.base));
      const applied = applyAmountToInstallment(
        currentLoan,
        installments[index],
        remaining,
        request.operationId,
        `installment-${index}`,
        request.processedAt,
        dailyLateFeeRate,
        installmentDiscount,
      );
      installments[index] = applied.installment;
      remaining = roundMoney(remaining - applied.appliedAmount);
      appliedAmount = roundMoney(appliedAmount + applied.appliedAmount);
      const appliedDiscount = Number(applied.breakdown?.discountApplied || 0);
      discountApplied = roundMoney(discountApplied + appliedDiscount);
      remainingDiscount = roundMoney(remainingDiscount - appliedDiscount);
      if (request.applyMode === 'REDISTRIBUTE_BALANCE' && applied.breakdown) {
        fiscalEntries.push({
          id: `${request.operationId}-redistribution-${index}`,
          operationId: request.operationId,
          installmentNumber: installments[index].number,
          recordedAt: request.processedAt,
          kind: 'PAYMENT',
          ...applied.breakdown,
        });
      }
    }

    if (remainingDiscount > 0.001) throw new Error('DESCONTO_ACIMA_DO_SALDO');

    if (request.applyMode === 'REDISTRIBUTE_BALANCE') {
      const count = Math.trunc(Number(request.redistributionInstallmentsCount || 0));
      const startDate = String(request.redistributionStartDate || '').trim();
      if (count <= 0) throw new Error('QUANTIDADE_PARCELAS_INVALIDA');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) throw new Error('DATA_REDISTRIBUICAO_INVALIDA');
      if (startDate < getLocalISODate(processedAtDate)) throw new Error('DATA_REDISTRIBUICAO_RETROATIVA');

      const selected = installments.slice(request.installmentIndex);
      if (currentLoan.installments.slice(request.installmentIndex).some(item =>
        installmentPaidAmount(item) > 0 && (
          getInstallmentRecordedBreakdown(item).totalPaid < installmentPaidAmount(item) ||
          item.needsFiscalReview || item.paymentEntries?.some(entry => entry.id.startsWith('legacy-recovered-'))
        ))) throw new Error('HISTORICO_PAGAMENTO_REQUER_REVISAO');
      const remainingBreakdown = selected.reduce(
        (totals, installment) => {
          const outstanding = getInstallmentOutstanding(installment, processedAtDate, dailyLateFeeRate);
          const paid = getInstallmentRecordedBreakdown(installment);
          const expectedComposition = resolveExpectedComposition(currentLoan, installment);
          const expectedPrincipal = isScheduledLoan(currentLoan)
            ? Math.max(Number(expectedComposition.principal || 0) - paid.principalPaid, 0)
            : outstanding.base;
          const principal = roundMoney(Math.min(expectedPrincipal, outstanding.base));
          return {
            principal: roundMoney(totals.principal + principal),
            interest: roundMoney(totals.interest + Math.max(outstanding.base - principal, 0)),
            lateFee: roundMoney(totals.lateFee + outstanding.lateFee),
          };
        },
        { principal: 0, interest: 0, lateFee: 0 },
      );
      const remainingTotal = roundMoney(
        remainingBreakdown.principal + remainingBreakdown.interest + remainingBreakdown.lateFee,
      );
      if (remainingTotal > 0.01) {
        const principalValues = splitAmountEvenly(remainingBreakdown.principal, count);
        const interestValues = splitAmountEvenly(remainingBreakdown.interest, count);
        const lateFeeValues = splitAmountEvenly(remainingBreakdown.lateFee, count);
        const baseNumber = Number(installments[request.installmentIndex]?.number || request.installmentIndex + 1);
        const frequency = normalizeFrequency(currentLoan);
        const rebuilt = Array.from({ length: count }, (_, index): Installment => {
          const principal = principalValues[index] || 0;
          const interest = interestValues[index] || 0;
          const amount = roundMoney(principal + interest);
          return {
            id: `${request.operationId}-redistributed-${index}`,
            number: baseNumber + index,
            amount,
            value: amount,
            dueDate: buildInstallmentDueDate(startDate, index, frequency, currentLoan.dailyChargeDays) || startDate,
            status: 'PENDENTE',
            paidAmount: 0,
            partialPaid: 0,
            carriedLateFee: lateFeeValues[index] > 0 ? lateFeeValues[index] : undefined,
            expectedPrincipal: isScheduledLoan(currentLoan) ? principal : undefined,
            expectedInterest: isScheduledLoan(currentLoan) ? interest : undefined,
          };
        });
        installments = [...installments.slice(0, request.installmentIndex), ...rebuilt];
      }
    }
  }

  if (appliedAmount <= 0) throw new Error('SEM_SALDO_PENDENTE');
  const allPaid = installments.every((installment) => normalizeInstallmentStatus(installment.status) === 'PAID');
  const nextLoan: Loan = {
    ...currentLoan,
    installments,
    installmentsCount: installments.length,
    installmentCount: installments.length,
    totalToReturn: roundMoney(installments.reduce((sum, installment) => sum + installmentAmount(installment), 0)),
    status: allPaid ? 'QUITADO' : 'ATIVO',
    fiscalPaymentEntries: fiscalEntries.length > 0
      ? [...(Array.isArray(currentLoan.fiscalPaymentEntries) ? currentLoan.fiscalPaymentEntries : []), ...fiscalEntries]
      : currentLoan.fiscalPaymentEntries,
    version: Math.max(Math.trunc(Number(currentLoan.version || 0)), 0) + 1,
  };

  return {
    loan: nextLoan,
    appliedAmount,
    unappliedAmount: roundMoney(Math.max(requestedAmount - appliedAmount, 0)),
    discountApplied,
  };
};

export interface ReverseLoanPaymentOutput {
  loan: Loan;
  reversedAmount: number;
  reversedCommission: number;
}

const negateBreakdown = (breakdown: PaymentBreakdown): PaymentBreakdown => ({
  principalPaid: roundMoney(-Number(breakdown.principalPaid || 0)),
  interestPaid: roundMoney(-Number(breakdown.interestPaid || 0)),
  lateFeePaid: roundMoney(-Number(breakdown.lateFeePaid || 0)),
  serviceFeePaid: roundMoney(-Number(breakdown.serviceFeePaid || 0)),
  discountApplied: roundMoney(-Number(breakdown.discountApplied || 0)),
  totalPaid: roundMoney(-Number(breakdown.totalPaid || 0)),
});

const entryBreakdown = (entry: InstallmentPaymentEntry): PaymentBreakdown => ({
  principalPaid: Number(entry.principalPaid || 0),
  interestPaid: Number(entry.interestPaid || 0),
  lateFeePaid: Number(entry.lateFeePaid || 0),
  serviceFeePaid: Number(entry.serviceFeePaid || 0),
  discountApplied: Number(entry.discountApplied || 0),
  totalPaid: Number(entry.totalPaid || 0),
});

const clampBreakdown = (breakdown: PaymentBreakdown): PaymentBreakdown => ({
  principalPaid: roundMoney(Math.max(breakdown.principalPaid, 0)),
  interestPaid: roundMoney(Math.max(breakdown.interestPaid, 0)),
  lateFeePaid: roundMoney(Math.max(breakdown.lateFeePaid, 0)),
  serviceFeePaid: roundMoney(Math.max(breakdown.serviceFeePaid, 0)),
  discountApplied: roundMoney(Math.max(breakdown.discountApplied, 0)),
  totalPaid: roundMoney(Math.max(breakdown.totalPaid, 0)),
});

const activeReversalPayments = (entries: InstallmentPaymentEntry[]): InstallmentPaymentEntry[] => {
  const active: InstallmentPaymentEntry[] = [];
  const seen = new Set<string>();
  const fields = ['principalPaid', 'interestPaid', 'lateFeePaid', 'serviceFeePaid', 'discountApplied', 'totalPaid', 'collaboratorCommissionPaid'] as const;
  for (const entry of entries) {
    if (!entry.id || seen.has(entry.id)) throw new Error('HISTORICO_PAGAMENTO_REQUER_REVISAO');
    seen.add(entry.id);
    if (entry.kind === 'REVERSAL' || Number(entry.totalPaid || 0) < 0) {
      const previous = active.pop();
      if (!previous || fields.some(field => roundMoney(Number(entry[field] || 0) + Number(previous[field] || 0)) !== 0)) {
        throw new Error('HISTORICO_PAGAMENTO_REQUER_REVISAO');
      }
    } else if (Number(entry.totalPaid || 0) > 0) active.push(entry);
  }
  return active;
};
export const getLatestReversiblePayment = (installment: Installment): InstallmentPaymentEntry => {
  const active = activeReversalPayments(installment.paymentEntries || []);
  const target = active[active.length - 1];
  if (!target || target.id.startsWith('legacy-')) throw new Error('HISTORICO_PAGAMENTO_REQUER_REVISAO');
  return target;
};

export const reverseLatestInstallmentPayment = (
  currentLoan: Loan,
  installmentIndex: number,
  operationId: string,
  processedAt: string,
  dailyLateFeeRate?: number,
  expectedPaymentId?: string,
): ReverseLoanPaymentOutput => {
  if (normalizeLoanStatus(currentLoan.status) === 'CANCELLED') throw new Error('CONTRATO_CANCELADO');
  if (!operationId.trim()) throw new Error('OPERACAO_INVALIDA');
  const processedAtDate = new Date(processedAt);
  if (Number.isNaN(processedAtDate.getTime())) throw new Error('DATA_ESTORNO_INVALIDA');

  const installments = (Array.isArray(currentLoan.installments) ? currentLoan.installments : [])
    .map((installment) => ({ ...installment }));
  const source = installments[installmentIndex];
  if (!source) throw new Error('PARCELA_INVALIDA');
  const installment = prepareInstallmentHistory(currentLoan, source, processedAt);
  const entries = ensureLegacyPaymentEntry(installment);
  const activePayments = activeReversalPayments(entries);
  const target = activePayments.pop();
  if (expectedPaymentId !== undefined && target?.id !== expectedPaymentId) throw new Error('ESTORNO_ALVO_DESATUALIZADO');
  if (!target) throw new Error('PAGAMENTO_NAO_ENCONTRADO');
  if (target.id.startsWith('legacy-')) throw new Error('HISTORICO_PAGAMENTO_REQUER_REVISAO');

  const targetBreakdown = entryBreakdown(target);
  const reversedAmount = roundMoney(targetBreakdown.totalPaid);
  const reversedCommission = roundMoney(Number(target.collaboratorCommissionPaid || 0));
  if (reversedAmount <= 0) throw new Error('VALOR_ESTORNO_INVALIDO');
  const reversalBreakdown = negateBreakdown(targetBreakdown);
  const reversalEntry: InstallmentPaymentEntry = {
    id: `${operationId}-reversal-${installmentIndex}`,
    operationId,
    installmentNumber: installment.number,
    recordedAt: processedAt,
    kind: 'REVERSAL',
    ...reversalBreakdown,
    collaboratorCommissionPaid: -reversedCommission,
  };
  const paymentEntries = [...entries, reversalEntry];
  const netBreakdown = clampBreakdown(
    paymentEntries.reduce<PaymentBreakdown>((total, entry) => addBreakdowns(total, entryBreakdown(entry)), EMPTY_BREAKDOWN),
  );
  const lastActivePayment = activePayments[activePayments.length - 1];
  const pendingInstallment: Installment = {
    ...installment,
    status: 'PENDENTE',
    paymentEntries,
    paymentBreakdown: netBreakdown,
    paidAmount: netBreakdown.totalPaid,
    partialPaid: netBreakdown.totalPaid,
    lastPaymentDate: lastActivePayment?.recordedAt,
    lastPaidValue: lastActivePayment ? roundMoney(Number(lastActivePayment.totalPaid || 0)) : undefined,
    paymentDate: undefined,
    paidAt: undefined,
    needsFiscalReview: installment.needsFiscalReview,
  };
  const outstanding = getInstallmentOutstanding(pendingInstallment, processedAtDate, dailyLateFeeRate);
  if (outstanding.total <= 0.01) {
    pendingInstallment.status = 'PAGO';
    pendingInstallment.partialPaid = 0;
    pendingInstallment.paymentDate = lastActivePayment?.recordedAt;
  }
  installments[installmentIndex] = pendingInstallment;
  const allPaid = installments.every((item) => normalizeInstallmentStatus(item.status) === 'PAID');

  return {
    loan: {
      ...currentLoan,
      installments,
      status: allPaid ? 'QUITADO' : 'ATIVO',
      version: Math.max(Math.trunc(Number(currentLoan.version || 0)), 0) + 1,
    },
    reversedAmount,
    reversedCommission,
  };
};
