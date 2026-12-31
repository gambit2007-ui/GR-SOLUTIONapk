import type {
  BreakdownSource,
  CashMovement,
  CashMovementType,
  Customer,
  Frequency,
  InstallmentPaymentEntry,
  InterestOnlyRenewalRecord,
  Installment,
  InstallmentStatus,
  InterestType,
  Loan,
  LoanStatus,
  PaymentBreakdown,
} from '../types';
import { parseCashInflowCategory, parseCashOutflowCategory } from './cashCategories.js';
import { getLocalISODate } from './dateTime.js';
import { isCredigrupoLoanStatus } from '../lib/creditProviders/loanStatus.js';

const CASH_MOVEMENT_TYPES: readonly CashMovementType[] = [
  'APORTE',
  'RETIRADA',
  'PAGAMENTO',
  'ESTORNO',
  'ENTRADA',
  'SAIDA',
];

const ENTRY_MOVEMENT_TYPES = new Set<CashMovementType>(['APORTE', 'PAGAMENTO', 'ENTRADA']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const toNumber = (value: unknown, fallback = 0): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toString = (value: unknown, fallback = ''): string => {
  const parsed = String(value ?? '').trim();
  return parsed.length > 0 ? parsed : fallback;
};

const toOptionalString = (value: unknown): string | undefined => {
  const parsed = String(value ?? '').trim();
  return parsed.length > 0 ? parsed : undefined;
};

const toOptionalPositiveNumber = (value: unknown): number | undefined => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  const rounded = Number(parsed.toFixed(2));
  return rounded >= 0 ? rounded : undefined;
};

const toOptionalRoundedNumber = (value: unknown): number | undefined => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  return Number(parsed.toFixed(2));
};

export const parseMovementType = (value: unknown): CashMovementType => {
  const normalized = String(value ?? '').trim().toUpperCase() as CashMovementType;
  return CASH_MOVEMENT_TYPES.includes(normalized) ? normalized : 'ENTRADA';
};

export const parseCashMovement = (id: string, raw: unknown): CashMovement => {
  const payload = isRecord(raw) ? raw : {};
  const amount = Math.abs(toNumber(payload.amount ?? payload.value, 0));
  const type = parseMovementType(payload.type);
  const serverRecordedAt = payload.recordedAt;
  const serverDate = isRecord(serverRecordedAt) && typeof serverRecordedAt.toDate === 'function'
    ? (serverRecordedAt as { toDate: () => Date }).toDate()
    : serverRecordedAt instanceof Date
      ? serverRecordedAt
      : null;
  const fallbackDate = new Date().toISOString();
  const date = serverDate && !Number.isNaN(serverDate.getTime())
    ? serverDate.toISOString()
    : toString(payload.date, fallbackDate);
  const description = toString(payload.description, 'MOVIMENTACAO');

  return {
    id,
    type,
    amount,
    value: amount,
    description,
    date,
    category: type === 'SAIDA' || type === 'RETIRADA'
      ? parseCashOutflowCategory(payload.category)
      : type === 'ENTRADA' || type === 'APORTE'
        ? parseCashInflowCategory(payload.category)
        : undefined,
    loanId: toOptionalString(payload.loanId),
    createdByUid: toOptionalString(payload.createdByUid),
    createdByEmail: toOptionalString(payload.createdByEmail),
    createdByName: toOptionalString(payload.createdByName),
    operationId: toOptionalString(payload.operationId),
    discountApplied: toOptionalPositiveNumber(payload.discountApplied),
    grossAmount: toOptionalPositiveNumber(payload.grossAmount),
    collaboratorCommissionPaid: toOptionalPositiveNumber(payload.collaboratorCommissionPaid),
    collaboratorId: toOptionalString(payload.collaboratorId),
    recordedAt: payload.recordedAt as CashMovement['recordedAt'],
  };
};

export const parseInstallmentStatus = (value: unknown): InstallmentStatus => {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'PAGO' || normalized === 'PAID') return 'PAGO';
  if (normalized === 'ATRASADO' || normalized === 'OVERDUE') return 'ATRASADO';
  return 'PENDENTE';
};

const parsePaymentBreakdown = (raw: unknown): PaymentBreakdown | undefined => {
  if (!isRecord(raw)) return undefined;

  const principalPaid = toOptionalPositiveNumber(raw.principalPaid) ?? 0;
  const interestPaid = toOptionalPositiveNumber(raw.interestPaid) ?? 0;
  const lateFeePaid = toOptionalPositiveNumber(raw.lateFeePaid) ?? 0;
  const serviceFeePaid = toOptionalPositiveNumber(raw.serviceFeePaid) ?? 0;
  const discountApplied = toOptionalPositiveNumber(raw.discountApplied) ?? 0;
  const totalPaid = toOptionalPositiveNumber(raw.totalPaid);

  const hasAnyValue =
    principalPaid > 0 ||
    interestPaid > 0 ||
    lateFeePaid > 0 ||
    serviceFeePaid > 0 ||
    discountApplied > 0 ||
    (totalPaid ?? 0) > 0;

  if (!hasAnyValue) return undefined;

  return {
    principalPaid,
    interestPaid,
    lateFeePaid,
    serviceFeePaid,
    discountApplied,
    totalPaid: totalPaid ?? Number((principalPaid + interestPaid + lateFeePaid + serviceFeePaid).toFixed(2)),
  };
};

const parseInstallmentPaymentEntry = (raw: unknown): InstallmentPaymentEntry | null => {
  if (!isRecord(raw)) return null;

  const id = toString(raw.id, '');
  const recordedAt = toString(raw.recordedAt, '');
  const kindRaw = toString(raw.kind, '').toUpperCase();
  const kind = kindRaw === 'REVERSAL' ? 'REVERSAL' : kindRaw === 'PAYMENT' ? 'PAYMENT' : undefined;

  const principalPaid = toOptionalRoundedNumber(raw.principalPaid) ?? 0;
  const interestPaid = toOptionalRoundedNumber(raw.interestPaid) ?? 0;
  const lateFeePaid = toOptionalRoundedNumber(raw.lateFeePaid) ?? 0;
  const serviceFeePaid = toOptionalRoundedNumber(raw.serviceFeePaid) ?? 0;
  const discountApplied = toOptionalRoundedNumber(raw.discountApplied) ?? 0;
  const totalPaid = toOptionalRoundedNumber(raw.totalPaid) ?? 0;

  const hasAnyValue =
    principalPaid !== 0 ||
    interestPaid !== 0 ||
    lateFeePaid !== 0 ||
    serviceFeePaid !== 0 ||
    discountApplied !== 0 ||
    totalPaid !== 0;

  if (!id || !recordedAt || !hasAnyValue) {
    return null;
  }

  return {
    id,
    recordedAt,
    kind,
    principalPaid,
    interestPaid,
    lateFeePaid,
    serviceFeePaid,
    discountApplied,
    totalPaid,
    collaboratorCommissionPaid: toOptionalRoundedNumber(raw.collaboratorCommissionPaid),
    operationId: toOptionalString(raw.operationId),
    installmentNumber: toOptionalPositiveNumber(raw.installmentNumber),
  };
};

const parseStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const parsed = value.map((item) => toOptionalString(item)).filter((item): item is string => Boolean(item));
  return parsed.length > 0 ? parsed : undefined;
};

const parseBreakdownSource = (raw: unknown): BreakdownSource | string | undefined => {
  const source = toOptionalString(raw);
  if (!source) return undefined;
  return source;
};

const parseInterestOnlyRenewalRecord = (raw: unknown): InterestOnlyRenewalRecord | null => {
  if (!isRecord(raw)) return null;

  const type = toString(raw.type, '').toLowerCase();
  if (type !== 'interest_only_renewal') return null;

  const id = toString(raw.id, '');
  const amount = toNumber(raw.amount, 0);
  const paymentDate = toString(raw.paymentDate, '');

  if (!id || !Number.isFinite(amount) || amount <= 0 || !paymentDate) {
    return null;
  }

  return {
    id,
    type: 'interest_only_renewal',
    amount: Number(amount.toFixed(2)),
    interestPaid: toOptionalPositiveNumber(raw.interestPaid),
    collaboratorCommissionPaid: toOptionalPositiveNumber(raw.collaboratorCommissionPaid),
    lateFeePaid: toOptionalPositiveNumber(raw.lateFeePaid),
    lateFeeCarried: toOptionalPositiveNumber(raw.lateFeeCarried),
    totalPaid: toOptionalPositiveNumber(raw.totalPaid),
    paymentDate,
    previousDueDate: toOptionalString(raw.previousDueDate),
    newDueDate: toOptionalString(raw.newDueDate),
    notes: toOptionalString(raw.notes),
    principalUnchanged: toOptionalPositiveNumber(raw.principalUnchanged),
    performedByUid: toOptionalString(raw.performedByUid),
    performedByEmail: toOptionalString(raw.performedByEmail),
    performedByName: toOptionalString(raw.performedByName),
  };
};

const parseFrequency = (value: unknown): Frequency => {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'DIARIO' || normalized === 'DAILY') return 'DIARIO';
  if (normalized === 'SEMANAL' || normalized === 'WEEKLY') return 'SEMANAL';
  if (normalized === 'QUINZENAL' || normalized === 'BIWEEKLY') return 'QUINZENAL';
  return 'MENSAL';
};

const parseDailyChargeDays = (value: unknown): number[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const days = [...new Set(value.filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
  return days.length > 0 ? days : undefined;
};

const parseInterestType = (value: unknown): InterestType => {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'PRICE') return 'PRICE';
  if (normalized === 'SPLIT') return 'SPLIT';
  if (normalized === 'SIMPLE') return 'SIMPLE';
  return 'SIMPLES';
};

const parseLoanStatus = (value: unknown): LoanStatus => {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'CANCELADO' || normalized === 'CANCELLED') return 'CANCELADO';
  if (normalized === 'QUITADO' || normalized === 'COMPLETED') return 'QUITADO';
  if (normalized === 'ATRASADO' || normalized === 'OVERDUE') return 'ATRASADO';
  return 'ATIVO';
};

export const normalizeInstallment = (raw: unknown, fallbackNumber = 1): Installment => {
  const payload = isRecord(raw) ? raw : {};
  const amount = toNumber(payload.amount ?? payload.value, 0);
  const paidAmount = toNumber(payload.paidAmount, 0) || toNumber(payload.partialPaid, 0);
  const paymentBreakdown = parsePaymentBreakdown(payload.paymentBreakdown);
  const paymentEntries = Array.isArray(payload.paymentEntries)
    ? payload.paymentEntries
        .map((entry) => parseInstallmentPaymentEntry(entry))
        .filter((entry): entry is InstallmentPaymentEntry => Boolean(entry))
    : [];
  const credigrupo = isRecord(payload.credigrupo) ? payload.credigrupo : undefined;

  return {
    id: toOptionalString(payload.id),
    number: Math.max(1, Math.trunc(toNumber(payload.number, fallbackNumber))),
    amount,
    value: amount,
    dueDate: toString(payload.dueDate, getLocalISODate()),
    status: parseInstallmentStatus(payload.status),
    paymentDate: toOptionalString(payload.paymentDate ?? payload.paidAt ?? payload.lastPaymentDate),
    paidAt: toOptionalString(payload.paidAt),
    lastPaymentDate: toOptionalString(payload.lastPaymentDate),
    partialPaid: paidAmount,
    paidAmount,
    paymentAmount: toNumber(payload.paymentAmount, 0) || undefined,
    lastPaidValue: toNumber(payload.lastPaidValue, 0) || undefined,
    originalValue: toNumber(payload.originalValue, 0) || undefined,
    carriedLateFee: toOptionalPositiveNumber(payload.carriedLateFee),
    expectedPrincipal: toOptionalPositiveNumber(payload.expectedPrincipal),
    expectedInterest: toOptionalPositiveNumber(payload.expectedInterest),
    paymentBreakdown,
    paymentEntries: paymentEntries.length > 0 ? paymentEntries : undefined,
    breakdownSource: parseBreakdownSource(payload.breakdownSource),
    needsFiscalReview: payload.needsFiscalReview === true ? true : undefined,
    credigrupo: credigrupo
      ? {
          installmentId: toOptionalString(credigrupo.installmentId),
          externalStatus: toOptionalString(credigrupo.externalStatus),
          investorPayoutStatus: toOptionalString(credigrupo.investorPayoutStatus),
          pixBrcode: toOptionalString(credigrupo.pixBrcode),
          pixQrCode: toOptionalString(credigrupo.pixQrCode),
          pixCorrelationId: toOptionalString(credigrupo.pixCorrelationId),
          amountCents: toOptionalPositiveNumber(credigrupo.amountCents),
          totalCents: toOptionalPositiveNumber(credigrupo.totalCents),
          serviceFee: toOptionalPositiveNumber(credigrupo.serviceFee),
          updatedAt: toOptionalString(credigrupo.updatedAt),
        }
      : undefined,
  };
};

export const parseLoan = (id: string, raw: unknown): Loan => {
  const payload = isRecord(raw) ? raw : {};
  const installmentsRaw = Array.isArray(payload.installments) ? payload.installments : [];
  const installments = installmentsRaw.map((installment, index) => normalizeInstallment(installment, index + 1));
  const renewalHistoryRaw = Array.isArray(payload.renewalHistory) ? payload.renewalHistory : [];
  const renewalHistory = renewalHistoryRaw
    .map((record) => parseInterestOnlyRenewalRecord(record))
    .filter((record): record is InterestOnlyRenewalRecord => Boolean(record));
  const installmentsCount = Math.max(
    0,
    Math.trunc(toNumber(payload.installmentsCount ?? payload.installmentCount, installments.length)),
  );
  const amount = toNumber(payload.amount, 0);
  const interestRate = toNumber(payload.interestRate, 0);
  const formalizationType = String(payload.formalizationType || '').toUpperCase() === 'BANCARIZED'
    ? 'BANCARIZED'
    : 'DIRECT';
  const provider = String(payload.provider || '').toUpperCase() === 'CREDIGRUPO'
    ? 'CREDIGRUPO'
    : 'GR';
  const funding = isRecord(payload.funding) ? payload.funding : undefined;
  const credigrupo = isRecord(payload.credigrupo) ? payload.credigrupo : undefined;

  return {
    id,
    contractNumber: toOptionalString(payload.contractNumber),
    customerId: toString(payload.customerId, ''),
    customerName: toString(payload.customerName, ''),
    customerPhone: toOptionalString(payload.customerPhone),
    collaboratorId: toOptionalString(payload.collaboratorId),
    collaboratorName: toOptionalString(payload.collaboratorName),
    collaboratorCommissionPercent: toOptionalPositiveNumber(payload.collaboratorCommissionPercent),
    amount,
    interestRate,
    installmentCount: installmentsCount,
    installmentsCount,
    frequency: parseFrequency(payload.frequency),
    dailyChargeDays: parseDailyChargeDays(payload.dailyChargeDays),
    interestType: parseInterestType(payload.interestType),
    monthlyPaidInterestRate: toNumber(payload.monthlyPaidInterestRate, 0) || undefined,
    monthlyAccruedInterestRate: toNumber(payload.monthlyAccruedInterestRate, 0) || undefined,
    totalToReturn: toNumber(payload.totalToReturn, 0) || undefined,
    installmentValue: toNumber(payload.installmentValue, 0) || undefined,
    startDate: toString(payload.startDate, getLocalISODate()),
    dueDate: toOptionalString(payload.dueDate),
    createdAt: payload.createdAt as Loan['createdAt'],
    notes: toOptionalString(payload.notes),
    installments,
    status: parseLoanStatus(payload.status),
    paidAmount: toNumber(payload.paidAmount, 0) || undefined,
    renewCount: Math.max(0, Math.trunc(toNumber(payload.renewCount, 0))) || undefined,
    lastRenewAt: toOptionalString(payload.lastRenewAt),
    allowInterestOnlyRenewal:
      typeof payload.allowInterestOnlyRenewal === 'boolean' ? payload.allowInterestOnlyRenewal : undefined,
    renewalHistory: renewalHistory.length > 0 ? renewalHistory : undefined,
    fiscalPaymentEntries: Array.isArray(payload.fiscalPaymentEntries)
      ? payload.fiscalPaymentEntries
          .map((entry) => parseInstallmentPaymentEntry(entry))
          .filter((entry): entry is InstallmentPaymentEntry => Boolean(entry))
      : undefined,
    version: Math.max(0, Math.trunc(toNumber(payload.version, 0))),
    updatedAt: payload.updatedAt as Loan['updatedAt'],
    canceledAt: payload.canceledAt as Loan['canceledAt'],
    canceledByUid: toOptionalString(payload.canceledByUid),
    canceledByEmail: toOptionalString(payload.canceledByEmail),
    canceledByName: toOptionalString(payload.canceledByName),
    cancellationReason: toOptionalString(payload.cancellationReason),
    lastOperationId: toOptionalString(payload.lastOperationId),
    lastOperationType: toOptionalString(payload.lastOperationType) as Loan['lastOperationType'],
    lastOperationAt: payload.lastOperationAt as Loan['lastOperationAt'],
    lastOperationByUid: toOptionalString(payload.lastOperationByUid),
    lastOperationByEmail: toOptionalString(payload.lastOperationByEmail),
    lastOperationByName: toOptionalString(payload.lastOperationByName),
    hasFinancialHistory: payload.hasFinancialHistory === true,
    maxHistoricalOverdueDays: toNumber(payload.maxHistoricalOverdueDays, 0),
    formalizationType,
    provider,
    funding: funding && toOptionalString(funding.investorId)
      ? {
          source: String(funding.source || '').toUpperCase() === 'EXTERNAL' ? 'EXTERNAL' : 'GR',
          investorId: toString(funding.investorId, ''),
          investorName: toString(funding.investorName, 'INVESTIDOR'),
        }
      : undefined,
    credigrupo: credigrupo
      ? {
          operationId: toOptionalString(credigrupo.operationId),
          borrowerId: toOptionalString(credigrupo.borrowerId),
          investorId: toOptionalString(credigrupo.investorId),
          proposalId: toOptionalString(credigrupo.proposalId),
          requestId: toOptionalString(credigrupo.requestId),
          kycStatus: toOptionalString(credigrupo.kycStatus),
          ccbStatus: toOptionalString(credigrupo.ccbStatus),
          fundingStatus: toOptionalString(credigrupo.fundingStatus),
          borrowerSignUrl: toOptionalString(credigrupo.borrowerSignUrl),
          investorSignUrl: toOptionalString(credigrupo.investorSignUrl),
          investorSignaturePreSigned: credigrupo.investorSignaturePreSigned === true ? true : undefined,
          ccbUrl: toOptionalString(credigrupo.ccbUrl),
          ccbNumber: toOptionalString(credigrupo.ccbNumber),
          status: isCredigrupoLoanStatus(credigrupo.status) ? credigrupo.status : undefined,
          formalizationStatus: toOptionalString(credigrupo.formalizationStatus),
          externalStatus: toOptionalString(credigrupo.externalStatus),
          signedAt: toOptionalString(credigrupo.signedAt),
          fundedAt: toOptionalString(credigrupo.fundedAt),
          updatedAt: toOptionalString(credigrupo.updatedAt),
        }
      : undefined,
  };
};

export const parseCustomer = (id: string, raw: unknown): Customer => {
  const payload = isRecord(raw) ? raw : {};
  const credigrupo = isRecord(payload.credigrupo) ? payload.credigrupo : undefined;

  return {
    id,
    name: toString(payload.name, ''),
    cpf: toOptionalString(payload.cpf),
    rg: toOptionalString(payload.rg),
    email: toOptionalString(payload.email),
    phone: toOptionalString(payload.phone),
    address: toOptionalString(payload.address),
    notes: toOptionalString(payload.notes),
    observations: toOptionalString(payload.observations),
    avatar: toOptionalString(payload.avatar),
    photoUrl: toOptionalString(payload.photoUrl),
    birthDate: toOptionalString(payload.birthDate),
    motherName: toOptionalString(payload.motherName),
    profession: toOptionalString(payload.profession),
    birthCity: toOptionalString(payload.birthCity),
    documents: Array.isArray(payload.documents)
      ? payload.documents.filter(isRecord).map((docItem) => ({
          id: toOptionalString(docItem.id),
          name: toString(docItem.name, ''),
          type: toString(docItem.type, ''),
          data: toOptionalString(docItem.data),
          url: toOptionalString(docItem.url),
          uploadedAt: toOptionalString(docItem.uploadedAt),
        }))
      : undefined,
    createdAt: toNumber(payload.createdAt, 0) || undefined,
    archived: payload.archived === true,
    environment: payload.environment === 'sandbox' || payload.environment === 'production' ? payload.environment : undefined,
    testData: payload.testData === true,
    archivedAt: payload.archivedAt as Customer['archivedAt'],
    archivedByUid: toOptionalString(payload.archivedByUid),
    archivedByEmail: toOptionalString(payload.archivedByEmail),
    archivedByName: toOptionalString(payload.archivedByName),
    collaboratorId: toOptionalString(payload.collaboratorId),
    credigrupo: credigrupo
      ? {
          borrowerId: toOptionalString(credigrupo.borrowerId),
          investorId: toOptionalString(credigrupo.investorId),
          kycStatus: toOptionalString(credigrupo.kycStatus),
          ccbEligible: typeof credigrupo.ccbEligible === 'boolean'
            ? credigrupo.ccbEligible
            : credigrupo.ccbEligible === null ? null : undefined,
          eligibilityErrors: parseStringArray(credigrupo.eligibilityErrors),
          eligibilityCachedAt: toOptionalString(credigrupo.eligibilityCachedAt),
          updatedAt: credigrupo.updatedAt as Customer['credigrupo'] extends { updatedAt?: infer T } ? T : never,
        }
      : undefined,
  };
};

export const isInstallmentOverdue = (installment: Installment, todayIso = getLocalISODate()): boolean => {
  const status = parseInstallmentStatus(installment.status);
  if (status === 'PAGO') return false;
  return installment.dueDate < todayIso;
};

export const resolveCashDelta = (movement: CashMovement): number => {
  const amount = toNumber(movement.amount ?? movement.value, 0);
  if (amount === 0) return 0;

  // Compatibilidade: movimentacoes antigas podem estar com valor negativo.
  if (amount < 0) return amount;

  return ENTRY_MOVEMENT_TYPES.has(parseMovementType(movement.type)) ? amount : -amount;
};
