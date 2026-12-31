import { reversalOperationId } from '../utils/reversalIdentity';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, deleteDoc, type Firestore } from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { toEditableLoanTerms } from '../utils/loanEditPayload';

const state = vi.hoisted(() => ({ db: null as unknown as Firestore,
  afterLedgerRead: undefined as (() => Promise<void>) | undefined }));
vi.mock('../firebase', () => ({ get db() { return state.db; }, auth: { currentUser: null } }));
vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return { ...actual, getDocsFromServer: async (...args: Parameters<typeof actual.getDocsFromServer>) => {
    const snapshot = await actual.getDocsFromServer(...args);
    const hook = state.afterLedgerRead;
    state.afterLedgerRead = undefined;
    if (hook) await hook();
    return snapshot;
  } };
});
let environment: RulesTestEnvironment;
let service: typeof import('../services/loanService');
const loanId = 'synthetic-deletion';
const originalId = `loan-created-${loanId}`;
const reversalId = `loan-deletion-reversal-${loanId}`;
const auditId = `loan-deleted-${loanId}`;

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('FIRESTORE_EMULATOR_REQUIRED');
  environment = await initializeTestEnvironment({ projectId: 'demo-gr-loan-deletion',
    firestore: { rules: readFileSync('firestore.rules', 'utf8') } });
  state.db = environment.authenticatedContext('admin').firestore() as unknown as Firestore;
  service = await import('../services/loanService');
});
beforeEach(async () => {
  state.afterLedgerRead = undefined;
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
    await setDoc(doc(db, 'authorizedUsers', 'admin'), { role: 'ADMIN' });
    await setDoc(doc(db, 'settings', 'caixa'), { value: 500 });
    await setDoc(doc(db, 'loans', loanId), {
      customerId: 'fixture', customerName: 'Synthetic fixture', amount: 1000,
      interestRate: 30, frequency: 'MENSAL', interestType: 'SIMPLES', startDate: '2026-11-27',
      status: 'ATIVO', formalizationType: 'DIRECT', provider: 'GR', version: 0,
      hasFinancialHistory: false, paidAmount: 0, contractNumber: '2026001',
      lastOperationId: originalId, lastOperationType: 'LOAN_CREATED',
      installments: [{ number: 1, amount: 1300, dueDate: '2026-11-27', status: 'PENDENTE', paidAmount: 0 }],
    });
    await setDoc(doc(db, 'cashMovement', originalId), {
      type: 'RETIRADA', amount: 1000, value: 1000, loanId, operationId: originalId,
      description: 'Synthetic grant', date: '2026-11-27', createdByUid: 'admin',
    });
  });
});
afterAll(async () => { await environment?.cleanup(); });

describe('edicao da data em contrato direto antigo', () => {
  it('nao altera a origem do capital, principal ou caixa ao mudar vencimento', async () => {
    const editedTerms = {
      amount: 1000, interestRate: 30, startDate: '2026-12-05', dueDate: '2026-12-05',
      installments: [{ number: 1, amount: 1300, dueDate: '2026-12-05', status: 'PENDENTE' as const, paidAmount: 0 }],
      funding: { source: 'GR' as const, investorId: 'GR-SOLUTION', investorName: 'GR Solutions' },
    };
    await expect(service.updateLoan(loanId, editedTerms, { uid: 'admin' })).rejects.toMatchObject({ code: 'permission-denied' });
    await service.updateLoan(loanId, toEditableLoanTerms(editedTerms), { uid: 'admin' });

    const saved = (await getDoc(doc(state.db, 'loans', loanId))).data();
    expect(saved).toMatchObject({ amount: 1000, startDate: '2026-12-05', dueDate: '2026-12-05', version: 1 });
    expect(saved?.funding).toBeUndefined();
    expect(saved?.installments[0].dueDate).toBe('2026-12-05');
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(500);
  });
});

describe('desconto manual com as regras atuais', () => {
  it('grava apenas dinheiro recebido, evita duplicidade e estorna pagamento com desconto', async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'settings', 'fees'), { dailyLateFeeRate: 0 });
    });
    const request = { operationId: 'manual-discount-fixture', amount: 1200, discountApplied: 100,
      installmentIndex: 0, applyMode: 'INSTALLMENTS' as const, processedAt: new Date().toISOString() };
    const result = await service.applyLoanPayment(loanId, request, { uid: 'admin' });
    expect(result).toMatchObject({ appliedAmount: 1200, discountApplied: 100, duplicate: false });
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1700);
    expect((await getDoc(doc(state.db, 'loans', loanId))).data()?.status).toBe('QUITADO');
    expect((await getDoc(doc(state.db, 'cashMovement', request.operationId))).data()).toMatchObject({ amount: 1200, discountApplied: 100 });
    expect((await service.applyLoanPayment(loanId, request, { uid: 'admin' })).duplicate).toBe(true);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1700);
    const expectedPaymentId = request.operationId + '-installment-0';
    await service.reverseLoanPayment(loanId, { operationId: await reversalOperationId(loanId, 0, expectedPaymentId),
      installmentIndex: 0, expectedPaymentId }, { uid: 'admin' });
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(500);
    expect((await getDoc(doc(state.db, 'loans', loanId))).data()?.status).toBe('ATIVO');
  });
});

describe('exclusao pela funcao usada no app', () => {
  it('exclui contrato e retirada sem criar estorno, preservando auditoria e idempotencia', async () => {
    await service.deletePristineDirectLoan(loanId, { uid: 'admin' });
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'cashMovement', originalId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'cashMovement', reversalId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'financialAuditEvents', auditId))).data()?.newCash).toBe(1500);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1500);
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toThrow();
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1500);
  });

  const patchLoan = async (data: Record<string, unknown>) => environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'loans', loanId), data, { merge: true });
  });
  const expectUnchanged = async (cash = 500) => {
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(true);
    expect((await getDoc(doc(state.db, 'cashMovement', originalId))).exists()).toBe(true);
    expect((await getDoc(doc(state.db, 'cashMovement', reversalId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'financialAuditEvents', auditId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(cash);
  };

  it('permite cancelamento imediato sem historico', async () => {
    await patchLoan({ status: 'CANCELADO', version: 1, lastOperationType: 'CANCELLATION', cancellationReason: 'Duplicado' });
    await service.deletePristineDirectLoan(loanId, { uid: 'admin' });
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1500);
  });

  it('exclui contrato editado sem pagamentos, recompondo apenas a retirada original', async () => {
    await service.updateLoan(loanId, { notes: 'Correcao antes do primeiro pagamento' }, { uid: 'admin' });
    const edited = (await getDoc(doc(state.db, 'loans', loanId))).data();
    expect(edited).toMatchObject({ version: 1, lastOperationType: 'CONTRACT_EDIT', paidAmount: 0 });
    await service.deletePristineDirectLoan(loanId, { uid: 'admin' });
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'cashMovement', originalId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1500);
    expect((await getDoc(doc(state.db, 'financialAuditEvents', auditId))).data()?.previousVersion).toBe(1);
  });

  it('exclui contrato editado e cancelado sem pagamentos', async () => {
    await service.updateLoan(loanId, { notes: 'Correcao' }, { uid: 'admin' });
    await service.cancelLoan(loanId, { uid: 'admin' }, 'Criado por engano');
    expect((await getDoc(doc(state.db, 'loans', loanId))).data()).toMatchObject({ version: 2, lastOperationType: 'CANCELLATION' });
    await service.deletePristineDirectLoan(loanId, { uid: 'admin' });
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1500);
  });

  it('permite exclusao no acesso legado sem controle de perfis', async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: false });
      await deleteDoc(doc(db, 'authorizedUsers', 'admin'));
    });
    await service.deletePristineDirectLoan(loanId, { uid: 'admin' });
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1500);
  });

  it.each([
    { paidAmount: 10 }, { hasFinancialHistory: true }, { renewCount: 1 },
    { renewalHistory: [{ amount: 30 }] }, { fiscalPaymentEntries: [{ legacy: true }] },
    { maxHistoricalOverdueDays: 1 }, { version: 1, lastOperationType: 'LOAN_CREATED' },
    { status: 'CANCELADO', version: 2, lastOperationType: 'CONTRACT_EDIT', cancellationReason: 'Duplicado' },
    { installments: [{ number: 1, amount: 1300, status: 'PENDENTE', paymentEntries: [{ legacy: true }] }] },
    { installments: [{ number: 1, amount: 1300, status: 'PAGO', paidAmount: 0 }] },
  ])('bloqueia historico ou alteracao anterior: %j', async (data) => {
    await patchLoan(data);
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toThrow('CONTRATO_NAO_ELEGIVEL');
    await expectUnchanged();
  });

  it('continua bloqueando historico de parcela mesmo apos edicao', async () => {
    await service.updateLoan(loanId, { notes: 'Correcao' }, { uid: 'admin' });
    await patchLoan({ installments: [{ number: 1, amount: 1300, dueDate: '2026-11-27', status: 'PENDENTE', paidAmount: 0,
      paymentEntries: [{ amount: 100 }] }] });
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toThrow('CONTRATO_NAO_ELEGIVEL');
    await expectUnchanged();
  });

  it('bloqueia contrato bancarizado', async () => {
    await patchLoan({ formalizationType: 'BANCARIZED', provider: 'CREDIGRUPO' });
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toThrow('CONTRATO_BANCARIZADO');
    await expectUnchanged();
  });

  it('bloqueia retirada com valor divergente', async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'cashMovement', originalId), { amount: 999 }, { merge: true });
    });
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toThrow('MOVIMENTO_ORIGINAL_INVALIDO');
    await expectUnchanged();
  });

  it('preserva mes fechado', async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'monthlySnapshots', '2026-11'), { month: '2026-11', status: 'CLOSED' });
    });
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toThrow('MOVIMENTO_EM_MES_FECHADO');
    await expectUnchanged();
  });

  it('bloqueia retirada ausente sem modificar saldo nem excluir contrato', async () => {
    await environment.withSecurityRulesDisabled(async (context) => { await deleteDoc(doc(context.firestore(), 'cashMovement', originalId)); });
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toThrow('MOVIMENTO_ORIGINAL_NAO_ENCONTRADO');
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(true);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(500);
  });

  const addLinkedMovement = async () => environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'cashMovement', 'extra'), { loanId, type: 'SAIDA', amount: 50, date: '2026-11-27' });
    await setDoc(doc(context.firestore(), 'settings', 'caixa'), { value: 450 });
  });
  it('bloqueia outras movimentacoes vinculadas', async () => {
    await addLinkedMovement();
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toThrow('CONTRATO_POSSUI_MOVIMENTACOES');
    await expectUnchanged(450);
  });
  it('bloqueia exclusao parcial quando ha movimentacao concorrente', async () => {
    state.afterLedgerRead = addLinkedMovement;
    const error = await service.deletePristineDirectLoan(loanId, { uid: 'admin' }).then(
      () => null, (failure: { code?: string; message?: string }) => failure,
    );
    // Depending on Rules evaluation order, Firestore may deny the stale commit
    // before retrying. Both paths must preserve the concurrent movement and cash.
    expect(error?.code === 'permission-denied' || error?.message === 'CONTRATO_POSSUI_MOVIMENTACOES_VINCULADAS').toBe(true);
    await expectUnchanged(450);
    expect((await getDoc(doc(state.db, 'cashMovement', 'extra'))).data()?.amount).toBe(50);
  });
  it('duas solicitacoes nao recompoem o saldo duas vezes', async () => {
    const results = await Promise.allSettled([
      service.deletePristineDirectLoan(loanId, { uid: 'admin' }),
      service.deletePristineDirectLoan(loanId, { uid: 'admin' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1500);
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'cashMovement', originalId))).exists()).toBe(false);
    expect((await getDoc(doc(state.db, 'financialAuditEvents', auditId))).exists()).toBe(true);
  });
  it('respeita as permissoes existentes sem alterar dados', async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'authorizedUsers', 'admin'), { role: 'USER' });
    });
    await expect(service.deletePristineDirectLoan(loanId, { uid: 'admin' })).rejects.toMatchObject({ code: 'permission-denied' });
    expect((await getDoc(doc(state.db, 'loans', loanId))).exists()).toBe(true);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(500);
  });
});
