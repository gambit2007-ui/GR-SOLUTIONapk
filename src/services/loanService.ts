import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  getDocFromServer,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore';
import { auth, db } from '../firebase';
import { Installment, Loan, LoanDraft, LoanType, MovementType } from '../types';
import type {
  CreatedLoanResult,
  LoanPaymentRequest,
  LoanPaymentResult,
  LoanPaymentReversalRequest,
  LoanPaymentReversalResult,
  LateFeeRedistributionRequest,
  LateFeeRedistributionResult,
} from '../types';
import { appendCashMovementInTransaction, MovementActor, readCashBalanceInTransaction } from './cashService';
import { sanitizeFirestorePayload } from '../utils/firestoreSanitizer';
import { parseLoan, parseMovementType } from '../utils/domainParsers';
import { applyLoanPaymentToCurrentLoan, buildLegacyLateFeeRedistributionQuote, getRecordedLateFeeRedistribution, reverseLatestInstallmentPayment } from '../utils/financialEngine';
import { reversalOperationId } from '../utils/reversalIdentity';
import { addCollaboratorCommissionToPayment } from '../utils/collaboratorAccounting';
import { parseFeeSettings } from './settingsService';
import { normalizeLoanStatus } from '../utils/loanCompat';
import { getFinancialMonthKey } from '../utils/dateTime';

export interface LoanMovementPayload {
  type: MovementType;
  amount: number;
  description: string;
  actor?: MovementActor;
  operationId?: string;
  expectedVersion?: number;
}

const round2 = (value: number): number => Number((Number.isFinite(value) ? value : 0).toFixed(2));

const hasFinancialHistory = (loan: Loan): boolean => (
  loan.hasFinancialHistory === true ||
  Number(loan.paidAmount || 0) > 0 ||
  (Array.isArray(loan.fiscalPaymentEntries) && loan.fiscalPaymentEntries.length > 0) ||
  (Array.isArray(loan.renewalHistory) && loan.renewalHistory.length > 0) ||
  Number(loan.renewCount || 0) > 0 ||
  loan.installments.some((installment) => (
    Number(installment.paidAmount || installment.partialPaid || 0) > 0 ||
    Boolean(installment.paymentBreakdown) ||
    (Array.isArray(installment.paymentEntries) && installment.paymentEntries.length > 0)
  ))
);

type LoanOperationType = NonNullable<Loan['lastOperationType']>;

const buildLoanOperationAudit = (
  operationId: string,
  operationType: LoanOperationType,
  actor?: MovementActor,
) => sanitizeFirestorePayload({
  lastOperationId: operationId,
  lastOperationType: operationType,
  lastOperationAt: serverTimestamp(),
  lastOperationByUid: actor?.uid || undefined,
  lastOperationByEmail: actor?.email?.toLowerCase() || undefined,
  lastOperationByName: actor?.displayName || undefined,
});

const toLoanType = (value: unknown): LoanType => {
  const normalized = String(value ?? '').trim().toUpperCase();
  return normalized === 'PRICE' ? 'PRICE' : 'SIMPLE';
};

const toInstallmentAmount = (installment: Installment, fallback = 0): number => {
  const value = Number(installment.amount ?? installment.value ?? fallback);
  return Number.isFinite(value) ? round2(value) : round2(fallback);
};

const calculatePricePayment = (principal: number, rate: number, installments: number): number => {
  if (installments <= 0) return 0;
  if (rate <= 0) return round2(principal / installments);
  const factor = Math.pow(1 + rate, installments);
  if (!Number.isFinite(factor) || factor <= 1) return round2(principal / installments);
  return round2(principal * ((rate * factor) / (factor - 1)));
};

const enrichPriceInstallments = (loanDraft: LoanDraft): LoanDraft => {
  if (toLoanType(loanDraft.interestType) !== 'PRICE') {
    return loanDraft;
  }

  const installments = Array.isArray(loanDraft.installments)
    ? loanDraft.installments.map((installment) => ({ ...installment }))
    : [];
  if (installments.length === 0) {
    return loanDraft;
  }

  const principalTotal = Math.max(round2(Number(loanDraft.amount || 0)), 0);
  if (principalTotal <= 0) {
    return loanDraft;
  }

  const rate = Math.max(Number(loanDraft.interestRate || 0) / 100, 0);
  const fallbackInstallmentAmount = calculatePricePayment(principalTotal, rate, installments.length);

  let saldoPrincipal = principalTotal;
  const lastIndex = installments.length - 1;

  const enrichedInstallments = installments.map((installment, index) => {
    const baseAmount = toInstallmentAmount(installment, fallbackInstallmentAmount);
    const hasExpectedValues =
      Number.isFinite(Number(installment.expectedPrincipal)) &&
      Number.isFinite(Number(installment.expectedInterest));

    if (hasExpectedValues) {
      const expectedPrincipal = Math.max(round2(Number(installment.expectedPrincipal || 0)), 0);
      const expectedInterest = Math.max(round2(Number(installment.expectedInterest || 0)), 0);
      saldoPrincipal = Math.max(round2(saldoPrincipal - expectedPrincipal), 0);
      return {
        ...installment,
        expectedPrincipal,
        expectedInterest,
      };
    }

    let expectedInterest = rate > 0 ? round2(saldoPrincipal * rate) : 0;
    let expectedPrincipal = round2(baseAmount - expectedInterest);

    if (index === lastIndex) {
      expectedPrincipal = round2(saldoPrincipal);
      expectedInterest = round2(Math.max(baseAmount - expectedPrincipal, 0));
    } else {
      expectedPrincipal = round2(Math.max(expectedPrincipal, 0));
      if (expectedPrincipal > saldoPrincipal) {
        expectedPrincipal = round2(saldoPrincipal);
        expectedInterest = round2(Math.max(baseAmount - expectedPrincipal, 0));
      }
    }

    saldoPrincipal = Math.max(round2(saldoPrincipal - expectedPrincipal), 0);

    return {
      ...installment,
      expectedPrincipal,
      expectedInterest,
    };
  });

  return {
    ...loanDraft,
    installments: enrichedInstallments,
  };
};

class DirectLoanApiError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

export const createLoan = async (loanDraft: LoanDraft, _actor?: MovementActor): Promise<CreatedLoanResult> => {
  const normalizedLoanDraft = enrichPriceInstallments(loanDraft);
  const user = auth.currentUser;
  if (!user) throw new DirectLoanApiError('AUTH_REQUIRED');

  const response = await fetch('/api/loans', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await user.getIdToken()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ loan: normalizedLoanDraft }),
  });
  const payload = await response.json().catch(() => ({})) as Partial<CreatedLoanResult> & { error?: unknown };
  if (!response.ok || typeof payload.id !== 'string' || typeof payload.contractNumber !== 'string') {
    throw new DirectLoanApiError(String(payload.error || `HTTP_${response.status}`));
  }
  return { id: payload.id, contractNumber: payload.contractNumber };
};

export const listLoansByCustomer = async (customerId: string): Promise<Loan[]> => {
  const safeCustomerId = String(customerId || '').trim();
  if (!safeCustomerId) return [];
  const snapshot = await getDocs(query(collection(db, 'loans'), where('customerId', '==', safeCustomerId)));
  return snapshot.docs.map((loanSnapshot) => parseLoan(loanSnapshot.id, loanSnapshot.data()));
};

export const updateLoan = async (loanId: string, payload: Partial<Loan>, actor?: MovementActor) => {
  await runTransaction(db, async (tx) => {
    const loanRef = doc(db, 'loans', loanId);
    const currentSnapshot = await tx.get(loanRef);
    if (!currentSnapshot.exists()) throw new Error('CONTRATO_NAO_ENCONTRADO');
    const currentLoan = parseLoan(currentSnapshot.id, currentSnapshot.data());
    const currentStatus = normalizeLoanStatus(currentLoan.status);
    const requestedStatus = payload.status === undefined ? currentStatus : normalizeLoanStatus(payload.status);
    if (currentStatus === 'CANCELLED' && requestedStatus !== 'CANCELLED') {
      throw new Error('CONTRATO_CANCELADO_NAO_PODE_SER_REATIVADO');
    }
    if (currentStatus !== 'CANCELLED' && requestedStatus === 'CANCELLED') {
      throw new Error('USE_CANCELAMENTO_AUDITAVEL');
    }
    const hasFinancialHistory = currentLoan.installments.some((installment) => (
      Number(installment.paidAmount || installment.partialPaid || 0) > 0 ||
      Boolean(installment.paymentBreakdown) ||
      (Array.isArray(installment.paymentEntries) && installment.paymentEntries.length > 0)
    ));
    if (hasFinancialHistory && payload.installments !== undefined) {
      throw new Error('CRONOGRAMA_COM_PAGAMENTOS_IMUTAVEL');
    }
    const currentAmount = round2(Number(currentSnapshot.data().amount || 0));
    if (payload.amount !== undefined && round2(Number(payload.amount || 0)) !== currentAmount) {
      throw new Error('VALOR_PRINCIPAL_IMUTAVEL');
    }
    const currentVersion = Math.max(0, Math.trunc(Number(currentSnapshot.data().version || 0)));
    const operationId = `contract-edit-${loanId}-${Date.now()}`;
    tx.update(loanRef, sanitizeFirestorePayload({
      ...payload,
      amount: currentAmount,
      version: currentVersion + 1,
      updatedAt: serverTimestamp(),
      ...buildLoanOperationAudit(operationId, 'CONTRACT_EDIT', actor),
    }));
  });
};

export const cancelLoan = async (
  loanId: string,
  actor?: MovementActor,
  reason = 'Cancelado pelo usuario',
): Promise<void> => {
  const cancellationReason = String(reason || '').trim();
  if (!cancellationReason) throw new Error('MOTIVO_CANCELAMENTO_OBRIGATORIO');

  await runTransaction(db, async (tx) => {
    const loanRef = doc(db, 'loans', loanId);
    const loanSnapshot = await tx.get(loanRef);
    if (!loanSnapshot.exists()) throw new Error('CONTRATO_NAO_ENCONTRADO');
    const currentLoan = parseLoan(loanSnapshot.id, loanSnapshot.data());
    const currentStatus = normalizeLoanStatus(currentLoan.status);
    if (currentStatus === 'CANCELLED') return;
    if (currentStatus === 'COMPLETED') throw new Error('CONTRATO_QUITADO_NAO_PODE_SER_CANCELADO');

    tx.update(loanRef, sanitizeFirestorePayload({
      status: 'CANCELADO',
      cancellationReason,
      canceledAt: serverTimestamp(),
      canceledByUid: actor?.uid || undefined,
      canceledByEmail: actor?.email?.toLowerCase() || undefined,
      canceledByName: actor?.displayName || undefined,
      version: Math.max(0, Math.trunc(Number(currentLoan.version || 0))) + 1,
      updatedAt: serverTimestamp(),
      ...buildLoanOperationAudit(`cancellation-${loanId}-${Date.now()}`, 'CANCELLATION', actor),
    }));
  });
};

/**
 * Deletes a direct contract without financial history, including one edited before payment.
 * Removes only its original withdrawal, restoring cash atomically. The separate
 * immutable audit event retains the technical evidence; no reversal is created.
 */
export const deletePristineDirectLoan = async (loanId: string, actor?: MovementActor): Promise<void> => {
  const safeLoanId = String(loanId || '').trim();
  if (!safeLoanId) throw new Error('CONTRATO_NAO_ENCONTRADO');
  if (!actor?.uid) throw new Error('AUTOR_NAO_IDENTIFICADO');

  const originalMovementId = `loan-created-${safeLoanId}`;
  const reversalMovementId = `loan-deletion-reversal-${safeLoanId}`;
  const auditEventId = `loan-deleted-${safeLoanId}`;
  await runTransaction(db, async (tx) => {
    const loanRef = doc(db, 'loans', safeLoanId);
    const originalMovementRef = doc(db, 'cashMovement', originalMovementId);
    const reversalMovementRef = doc(db, 'cashMovement', reversalMovementId);
    const auditEventRef = doc(db, 'financialAuditEvents', auditEventId);
    const cashRef = doc(db, 'settings', 'caixa');
    const [loanSnapshot, originalMovementSnapshot, reversalMovementSnapshot, auditEventSnapshot, cashSnapshot] = await Promise.all([
      tx.get(loanRef),
      tx.get(originalMovementRef),
      tx.get(reversalMovementRef),
      tx.get(auditEventRef),
      tx.get(cashRef),
    ]);

    if (!loanSnapshot.exists()) throw new Error('CONTRATO_NAO_ENCONTRADO');
    const rawLoan = loanSnapshot.data();
    // Do not let compatibility parsing discard malformed or legacy history.
    const hasRawHistory = [rawLoan.fiscalPaymentEntries, rawLoan.renewalHistory].some(
      (entries) => entries != null && (!Array.isArray(entries) || entries.length > 0),
    ) || Number(rawLoan.paidAmount ?? 0) !== 0 || !Array.isArray(rawLoan.installments) || rawLoan.installments.some((installment: Record<string, unknown>) =>
      ['paidAmount', 'partialPaid', 'paymentAmount', 'lastPaidValue'].some((field) => Number(installment[field] ?? 0) !== 0) ||
      installment.paymentBreakdown != null ||
      (installment.paymentEntries != null && (!Array.isArray(installment.paymentEntries) || installment.paymentEntries.length > 0)) ||
      ['PAGO', 'PAID', 'LIQUIDADO'].includes(String(installment.status || '').toUpperCase()) ||
      Boolean(installment.paidAt || installment.paymentDate || installment.lastPaymentDate),
    );
    const cashBalance = cashSnapshot.data()?.value;
    if (typeof cashBalance !== 'number' || !Number.isFinite(cashBalance)) throw new Error('SALDO_CAIXA_INVALIDO');
    const loan = parseLoan(loanSnapshot.id, loanSnapshot.data());
    const isDirectLoan = loan.formalizationType !== 'BANCARIZED' && loan.provider !== 'CREDIGRUPO';
    const isActiveWithoutFinancialHistory =
      ['ATIVO', 'ACTIVE'].includes(String(rawLoan.status)) &&
      ((Number(loan.version || 0) === 0 &&
        loan.lastOperationType === 'LOAN_CREATED' &&
        loan.lastOperationId === originalMovementId) ||
       (Number(loan.version || 0) > 0 && loan.lastOperationType === 'CONTRACT_EDIT'));
    const isCancelledWithoutFinancialHistory = normalizeLoanStatus(loan.status) === 'CANCELLED' &&
      Number(loan.version || 0) >= 1 && loan.lastOperationType === 'CANCELLATION' &&
      Boolean(loan.cancellationReason?.trim());
    if (!isDirectLoan) throw new Error('CONTRATO_BANCARIZADO_NAO_PODE_SER_EXCLUIDO');
    if ((!isActiveWithoutFinancialHistory && !isCancelledWithoutFinancialHistory) || hasFinancialHistory(loan) || hasRawHistory ||
      Number(rawLoan.maxHistoricalOverdueDays || 0) !== 0) {
      throw new Error('CONTRATO_NAO_ELEGIVEL_PARA_EXCLUSAO_SEGURA');
    }
    if (!originalMovementSnapshot.exists()) throw new Error('MOVIMENTO_ORIGINAL_NAO_ENCONTRADO');
    if (reversalMovementSnapshot.exists() || auditEventSnapshot.exists()) {
      throw new Error('EXCLUSAO_JA_PROCESSADA');
    }

    const originalMovement = originalMovementSnapshot.data();
    const originalAmount = round2(Number(originalMovement.amount || originalMovement.value || 0));
    const isOriginalWithdrawal =
      parseMovementType(originalMovement.type) === 'RETIRADA' &&
      originalAmount > 0 &&
      originalAmount === round2(Number(loan.amount || 0)) &&
      String(originalMovement.loanId || '') === safeLoanId &&
      String(originalMovement.operationId || '') === originalMovementId;
    if (!isOriginalWithdrawal) throw new Error('MOVIMENTO_ORIGINAL_INVALIDO');
    const originalMonth = getFinancialMonthKey(originalMovement.date);
    if (!originalMonth) throw new Error('MOVIMENTO_ORIGINAL_INVALIDO');
    const closingSnapshot = await tx.get(doc(db, 'monthlySnapshots', originalMonth));
    if (closingSnapshot.exists()) throw new Error('MOVIMENTO_EM_MES_FECHADO');
    // Reading cash first invalidates concurrent writes. Any retry refreshes links;
    // Rules can also reject the whole operation rather than allow a partial delete.
    const linkedMovementsSnapshot = await getDocsFromServer(
      query(collection(db, 'cashMovement'), where('loanId', '==', safeLoanId)),
    );
    if (linkedMovementsSnapshot.metadata.fromCache || linkedMovementsSnapshot.metadata.hasPendingWrites) {
      throw new Error('MOVIMENTOS_AGUARDANDO_SINCRONIZACAO');
    }
    if (linkedMovementsSnapshot.size !== 1 || linkedMovementsSnapshot.docs[0]?.id !== originalMovementId) {
      throw new Error('CONTRATO_POSSUI_MOVIMENTACOES_VINCULADAS');
    }

    tx.delete(originalMovementRef);
    tx.set(cashRef, {
      value: round2(cashBalance + originalAmount),
      lastMovementId: originalMovementId,
      lastOperationType: 'LOAN_DELETED',
      lastLoanId: safeLoanId,
      updatedByUid: actor.uid,
      updatedAt: serverTimestamp(),
    }, { merge: true });
    tx.set(auditEventRef, sanitizeFirestorePayload({
      id: auditEventId,
      type: 'LOAN_DELETION',
      loanId: safeLoanId,
      originalMovementId,
      removedMovementIds: [originalMovementId],
      originalMovementDate: originalMovement.date,
      originalMovementType: originalMovement.type,
      previousStatus: loan.status,
      previousVersion: loan.version,
      reason: loan.cancellationReason || 'Contrato criado por engano, sem recebimentos',
      previousCash: cashBalance,
      newCash: round2(cashBalance + originalAmount),
      amount: originalAmount,
      actorUid: actor.uid,
      actorEmail: actor.email?.toLowerCase() || undefined,
      actorName: actor.displayName || undefined,
      recordedAt: serverTimestamp(),
    }));
    tx.delete(loanRef);
  });
};

export const updateLoanAndAddMovement = async (
  loanId: string,
  payload: Partial<Loan>,
  movement: LoanMovementPayload,
) => {
  const movementType = parseMovementType(movement.type);
  const operationId = movement.operationId ? normalizeOperationId(movement.operationId) : undefined;

  await runTransaction(db, async (tx) => {
    const loanRef = doc(db, 'loans', loanId);
    const movementRef = operationId ? doc(db, 'cashMovement', operationId) : null;
    if (movementRef) {
      const existingMovement = await tx.get(movementRef);
      if (existingMovement.exists()) {
        if (String(existingMovement.data().loanId || '') !== loanId) throw new Error('OPERACAO_ID_CONFLITANTE');
        return;
      }
    }
    const loanSnap = await tx.get(loanRef);
    if (!loanSnap.exists()) throw new Error('CONTRATO_NAO_ENCONTRADO');
    const currentVersion = Math.max(0, Math.trunc(Number(loanSnap.data().version || 0)));
    if (
      Number.isInteger(movement.expectedVersion) &&
      Number(movement.expectedVersion) !== currentVersion
    ) {
      throw new Error('CONTRATO_ATUALIZADO_POR_OUTRA_OPERACAO');
    }
    const saldoAtual = await readCashBalanceInTransaction(tx);
    const currentLoan = parseLoan(loanSnap.id, loanSnap.data());
    let commissionPaid = 0;
    let renewalHistory = payload.renewalHistory;
    if (currentLoan.collaboratorId && movementType === 'PAGAMENTO') {
      const previousIds = new Set((currentLoan.renewalHistory || []).map((entry) => entry.id));
      const newRecords = (payload.renewalHistory || []).filter((entry) => !previousIds.has(entry.id));
      if (newRecords.length !== 1 || round2(Number(newRecords[0].totalPaid || 0)) !== round2(movement.amount)) {
        throw new Error('RENOVACAO_COLABORADOR_INVALIDA');
      }
      const rate = Number(currentLoan.collaboratorCommissionPercent || 0);
      commissionPaid = round2(Number(newRecords[0].interestPaid || 0) * rate / 100);
      renewalHistory = (payload.renewalHistory || []).map((entry) => entry.id === newRecords[0].id
        ? { ...entry, collaboratorCommissionPaid: commissionPaid }
        : entry);
    }
    const cashReceived = round2(movement.amount - commissionPaid);
    if (cashReceived <= 0) throw new Error('COMISSAO_SEM_REPASSE_GR');

    await appendCashMovementInTransaction(tx, {
      type: movementType,
      amount: cashReceived,
      description: movement.description,
      loanId,
      operationId,
      grossAmount: commissionPaid > 0 ? movement.amount : undefined,
      collaboratorCommissionPaid: commissionPaid > 0 ? commissionPaid : undefined,
      collaboratorId: currentLoan.collaboratorId,
      actor: movement.actor,
    }, { currentCashBalance: saldoAtual, movementId: operationId });

    tx.update(loanRef, sanitizeFirestorePayload({
      ...payload,
      renewalHistory,
      version: currentVersion + 1,
      updatedAt: serverTimestamp(),
      ...buildLoanOperationAudit(
        operationId || `loan-operation-${loanId}-${Date.now()}`,
        movementType === 'PAGAMENTO' ? 'INTEREST_RENEWAL' : 'PAYMENT_REVERSAL',
        movement.actor,
      ),
      hasFinancialHistory: true,
    }));
  });
};

const normalizeOperationId = (value: string): string => {
  const operationId = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(operationId)) {
    throw new Error('OPERACAO_INVALIDA');
  }
  return operationId;
};

export const applyLoanPayment = async (
  loanId: string,
  request: LoanPaymentRequest,
  actor?: MovementActor,
): Promise<LoanPaymentResult> => {
  const operationId = normalizeOperationId(request.operationId);

  return runTransaction(db, async (tx) => {
    const loanRef = doc(db, 'loans', loanId);
    const movementRef = doc(db, 'cashMovement', operationId);
    const feeSettingsRef = doc(db, 'settings', 'fees');
    const existingMovement = await tx.get(movementRef);

    if (existingMovement.exists()) {
      const existing = existingMovement.data();
      if (String(existing.loanId || '') !== loanId || String(existing.operationId || '') !== operationId) {
        throw new Error('OPERACAO_ID_CONFLITANTE');
      }
      return {
        operationId,
        appliedAmount: round2(Number(existing.grossAmount || existing.amount || existing.value || 0)),
        unappliedAmount: 0,
        discountApplied: round2(Number(existing.discountApplied || 0)),
        collaboratorCommissionPaid: round2(Number(existing.collaboratorCommissionPaid || 0)),
        cashReceived: round2(Number(existing.amount || existing.value || 0)),
        duplicate: true,
      };
    }

    const loanSnap = await tx.get(loanRef);
    if (!loanSnap.exists()) throw new Error('CONTRATO_NAO_ENCONTRADO');
    const feeSettingsSnap = await tx.get(feeSettingsRef);
    const saldoAtual = await readCashBalanceInTransaction(tx);
    const currentLoan = parseLoan(loanSnap.id, loanSnap.data());
    if (currentLoan.collaboratorId && request.applyMode === 'REDISTRIBUTE_BALANCE') {
      throw new Error('REDIVISAO_INDISPONIVEL_PARA_COLABORADOR');
    }
    const feeSettings = feeSettingsSnap.exists() ? parseFeeSettings(feeSettingsSnap.data()) : parseFeeSettings({});
    const processedAt = new Date().toISOString();
    const output = applyLoanPaymentToCurrentLoan(currentLoan, {
      ...request,
      operationId,
      processedAt,
    }, feeSettings.dailyLateFeeRate);
    const withCommission = addCollaboratorCommissionToPayment(output.loan, operationId);
    const commissionPaid = withCommission.commissionPaid;
    const cashReceived = round2(output.appliedAmount - commissionPaid);
    if (cashReceived <= 0) throw new Error('COMISSAO_SEM_REPASSE_GR');
    const paymentLabel = output.discountApplied > 0 && request.applyMode !== 'EARLY_SETTLEMENT'
      ? `PAGAMENTO COM DESCONTO: ${currentLoan.customerName}`
      : request.applyMode === 'EARLY_SETTLEMENT'
      ? `QUITACAO ANTECIPADA: ${currentLoan.customerName}`
      : request.applyMode === 'TOTAL_BALANCE'
        ? `PAGAMENTO (ABATIMENTO SALDO): ${currentLoan.customerName}`
        : request.applyMode === 'REDISTRIBUTE_BALANCE'
          ? `PAGAMENTO (ABATE + REDIVISAO): ${currentLoan.customerName}`
          : `PAGAMENTO (ABATIMENTO PARCELAS): ${currentLoan.customerName}`;

    await appendCashMovementInTransaction(tx, {
      type: 'PAGAMENTO',
      amount: cashReceived,
      description: paymentLabel,
      loanId,
      operationId,
      discountApplied: output.discountApplied,
      grossAmount: commissionPaid > 0 ? output.appliedAmount : undefined,
      collaboratorCommissionPaid: commissionPaid > 0 ? commissionPaid : undefined,
      collaboratorId: currentLoan.collaboratorId,
      actor,
    }, { currentCashBalance: saldoAtual, movementId: operationId });

    tx.update(loanRef, sanitizeFirestorePayload({
      installments: withCommission.loan.installments,
      installmentsCount: output.loan.installmentsCount,
      installmentCount: output.loan.installmentCount,
      totalToReturn: output.loan.totalToReturn,
      status: output.loan.status,
      fiscalPaymentEntries: withCommission.loan.fiscalPaymentEntries,
      version: output.loan.version,
      hasFinancialHistory: true,
      updatedAt: serverTimestamp(),
      ...buildLoanOperationAudit(operationId, 'PAYMENT', actor),
    }));

    return {
      operationId,
      appliedAmount: output.appliedAmount,
      unappliedAmount: output.unappliedAmount,
      discountApplied: output.discountApplied,
      collaboratorCommissionPaid: commissionPaid,
      cashReceived,
      duplicate: false,
    };
  });
};

export const reverseLoanPayment = async (
  loanId: string,
  request: LoanPaymentReversalRequest,
  actor?: MovementActor,
): Promise<LoanPaymentReversalResult> => {
  const operationId = normalizeOperationId(request.operationId);
  if (operationId !== await reversalOperationId(loanId, request.installmentIndex, request.expectedPaymentId)) {
    throw new Error('ESTORNO_ALVO_INVALIDO');
  }

  const movementRef = doc(db, 'cashMovement', operationId);
  try {
    return await runTransaction(db, async (tx) => {
    const loanRef = doc(db, 'loans', loanId);
    const feeSettingsRef = doc(db, 'settings', 'fees');
    const existingMovement = await tx.get(movementRef);
    if (existingMovement.exists()) {
      const existing = existingMovement.data();
      if (String(existing.loanId || '') !== loanId || String(existing.operationId || '') !== operationId || parseMovementType(existing.type) !== 'ESTORNO') {
        throw new Error('OPERACAO_ID_CONFLITANTE');
      }
      return {
        operationId,
        reversedAmount: round2(Number(existing.grossAmount || existing.amount || existing.value || 0)),
        duplicate: true,
      };
    }

    const loanSnapshot = await tx.get(loanRef);
    if (!loanSnapshot.exists()) throw new Error('CONTRATO_NAO_ENCONTRADO');
    const feeSettingsSnapshot = await tx.get(feeSettingsRef);
    const currentCashBalance = await readCashBalanceInTransaction(tx);
    const currentLoan = parseLoan(loanSnapshot.id, loanSnapshot.data());
    const feeSettings = feeSettingsSnapshot.exists()
      ? parseFeeSettings(feeSettingsSnapshot.data())
      : parseFeeSettings({});
    const processedAt = new Date().toISOString();
    const output = reverseLatestInstallmentPayment(
      currentLoan,
      request.installmentIndex,
      operationId,
      processedAt,
      feeSettings.dailyLateFeeRate,
      request.expectedPaymentId,
    );
    const cashReversal = round2(output.reversedAmount - output.reversedCommission);
    if (cashReversal <= 0) throw new Error('ESTORNO_SEM_REPASSE_GR');

    await appendCashMovementInTransaction(tx, {
      type: 'ESTORNO',
      amount: cashReversal,
      description: `ESTORNO PARCELA ${currentLoan.installments[request.installmentIndex]?.number || request.installmentIndex + 1}: ${currentLoan.customerName}`,
      loanId,
      operationId,
      grossAmount: output.reversedCommission > 0 ? output.reversedAmount : undefined,
      collaboratorCommissionPaid: output.reversedCommission > 0 ? output.reversedCommission : undefined,
      collaboratorId: currentLoan.collaboratorId,
      actor,
    }, { currentCashBalance, movementId: operationId });

    tx.update(loanRef, sanitizeFirestorePayload({
      installments: output.loan.installments,
      status: output.loan.status,
      version: output.loan.version,
      hasFinancialHistory: true,
      updatedAt: serverTimestamp(),
      ...buildLoanOperationAudit(operationId, 'PAYMENT_REVERSAL', actor),
    }));

    return {
      operationId,
      reversedAmount: output.reversedAmount,
      duplicate: false,
    };
    });
  } catch (error) {
    // A simultaneous or timed-out transaction can already have committed.
    // Only a server read of the same immutable movement can confirm this.
    try {
      const committed = await getDocFromServer(movementRef);
      const existing = committed.exists() ? committed.data() : undefined;
      if (existing && existing.loanId === loanId && existing.operationId === operationId && parseMovementType(existing.type) === 'ESTORNO') {
        return { operationId, reversedAmount: round2(Number(existing.grossAmount || existing.amount || existing.value || 0)), duplicate: true };
      }
    } catch { /* preserve original failure if verification is unavailable */ }
    throw error;
  }
};

export const redistributeLegacyLateFee = async (
  loanId: string,
  request: LateFeeRedistributionRequest,
  actor?: MovementActor,
): Promise<LateFeeRedistributionResult> => {
  if (!actor?.uid) throw new Error('AUTOR_NAO_IDENTIFICADO');
  const operationId = normalizeOperationId(request.operationId);
  if (!operationId.startsWith('late-fee-redistribution-')) throw new Error('OPERACAO_INVALIDA');

  return runTransaction(db, async (tx) => {
    const loanRef = doc(db, 'loans', loanId);
    const auditRef = doc(db, 'financialAuditEvents', operationId);
    const loanSnapshot = await tx.get(loanRef);
    if (!loanSnapshot.exists()) throw new Error('CONTRATO_NAO_ENCONTRADO');

    const rawLoan = loanSnapshot.data();
    const loan = parseLoan(loanSnapshot.id, rawLoan);
    if (loan.lastOperationType === 'LATE_FEE_REDISTRIBUTION') {
      const recordedAuditId = String(loan.lastOperationId || '');
      if (!recordedAuditId.startsWith('late-fee-redistribution-')) throw new Error('CONTRATO_ATUALIZADO');
      const recordedAudit = await tx.get(doc(db, 'financialAuditEvents', recordedAuditId));
      const recorded = getRecordedLateFeeRedistribution(
        loan, recordedAudit.exists() ? recordedAudit.data() : null, request.expectedVersion,
      );
      if (!recorded) throw new Error('CONTRATO_ATUALIZADO');
      return { operationId: recordedAuditId, ...recorded, duplicate: true };
    }

    const auditSnapshot = await tx.get(auditRef);
    if (auditSnapshot.exists()) throw new Error('OPERACAO_ID_CONFLITANTE');
    if (Number(loan.version || 0) !== request.expectedVersion) throw new Error('CONTRATO_ATUALIZADO');
    const quote = buildLegacyLateFeeRedistributionQuote(loan);
    const rawInstallments = rawLoan.installments;
    if (!quote || !Array.isArray(rawInstallments) || rawInstallments.length !== quote.after.length ||
      !rawInstallments.every((installment: unknown) => (
        installment !== null && typeof installment === 'object' && !Array.isArray(installment)
      ))) {
      throw new Error('MULTA_NAO_ELEGIVEL_PARA_REDISTRIBUICAO');
    }

    const installments = rawInstallments.map((installment: Record<string, unknown>, index: number) => ({
      ...installment,
      carriedLateFee: quote.after[index],
    }));
    tx.set(auditRef, sanitizeFirestorePayload({
      id: operationId,
      type: 'LATE_FEE_REDISTRIBUTION',
      loanId,
      originalPaymentOperationId: quote.originalPaymentOperationId,
      previousVersion: loan.version,
      beforeCarriedLateFees: quote.before,
      afterCarriedLateFees: quote.after,
      beforeInstallments: rawInstallments,
      afterInstallments: installments,
      installmentTotals: quote.installmentTotals,
      totalLateFee: quote.totalLateFee,
      totalWithCarriedLateFee: quote.totalWithCarriedLateFee,
      actorUid: actor.uid,
      recordedAt: serverTimestamp(),
    }));
    tx.update(loanRef, sanitizeFirestorePayload({
      installments,
      version: Number(loan.version || 0) + 1,
      updatedAt: serverTimestamp(),
      ...buildLoanOperationAudit(operationId, 'LATE_FEE_REDISTRIBUTION', actor),
    }));

    return {
      operationId,
      totalLateFee: quote.totalLateFee,
      totalWithCarriedLateFee: quote.totalWithCarriedLateFee,
      installmentTotals: quote.installmentTotals,
      duplicate: false,
    };
  });
};
