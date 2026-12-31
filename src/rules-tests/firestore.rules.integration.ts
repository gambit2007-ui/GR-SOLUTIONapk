import { readFileSync } from 'node:fs';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  deleteDoc,
  doc,
  getDoc,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const PROJECT_ID = 'demo-gr-solution-rules';

let testEnvironment: RulesTestEnvironment;

const validLoan = {
  customerId: 'customer-1',
  customerName: 'Cliente Teste',
  amount: 100,
  interestRate: 10,
  frequency: 'MENSAL',
  interestType: 'SIMPLES',
  startDate: '2026-01-01',
  status: 'ATIVO',
  installments: [{ number: 1, amount: 110, dueDate: '2026-02-01', status: 'PENDENTE' }],
  contractNumber: '2026001',
  version: 0,
  hasFinancialHistory: false,
};

beforeAll(async () => {
  testEnvironment = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });
});

beforeEach(async () => {
  await testEnvironment.clearFirestore();
});

afterAll(async () => {
  await testEnvironment.cleanup();
});

describe('firestore.rules', () => {
  it('somente admin cadastra colaboradores e o documento nao pode ser apagado', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
      await setDoc(doc(db, 'authorizedUsers', 'user-1'), { role: 'USER' });
    });
    const user = testEnvironment.authenticatedContext('user-1').firestore();
    const admin = testEnvironment.authenticatedContext('admin-1').firestore();
    const profile = { name: 'Colaborador Teste', cpf: '12345678901', createdAt: 1 };
    await assertFails(setDoc(doc(user, 'colaboradores', 'joao'), profile));
    await assertSucceeds(setDoc(doc(admin, 'colaboradores', 'joao'), profile));
    await assertSucceeds(getDoc(doc(user, 'colaboradores', 'joao')));
    await assertFails(updateDoc(doc(admin, 'colaboradores', 'joao'), { cpf: '00000000000' }));
    await assertSucceeds(updateDoc(doc(admin, 'colaboradores', 'joao'), { name: 'Joao Atualizado' }));
    await assertFails(deleteDoc(doc(admin, 'colaboradores', 'joao')));
  });

  it('aceita comissao somente quando gross, liquido e carteira conferem com o contrato', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'loans', 'loan-collab'), {
        ...validLoan, collaboratorId: 'joao', collaboratorName: 'Joao', collaboratorCommissionPercent: 30,
      });
    });
    const db = testEnvironment.authenticatedContext('admin-1').firestore();
    const movement = {
      type: 'PAGAMENTO', amount: 100, grossAmount: 110, collaboratorCommissionPaid: 10,
      collaboratorId: 'joao', loanId: 'loan-collab', description: 'Pagamento com comissao',
      date: '2026-01-10T12:00:00.000Z', createdByUid: 'admin-1', recordedAt: serverTimestamp(),
    };
    await assertSucceeds(setDoc(doc(db, 'cashMovement', 'payment-collab-1'), {
      ...movement, operationId: 'payment-collab-1',
    }));
    await assertFails(setDoc(doc(db, 'cashMovement', 'payment-collab-2'), {
      ...movement, operationId: 'payment-collab-2', collaboratorId: 'outro',
    }));
    await assertFails(setDoc(doc(db, 'cashMovement', 'payment-collab-3'), {
      ...movement, operationId: 'payment-collab-3', grossAmount: 111,
    }));
  });

  it('somente admin pode classificar clientes como dados sandbox', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
      await setDoc(doc(db, 'authorizedUsers', 'user-1'), { role: 'USER' });
      await setDoc(doc(db, 'clientes', 'customer-1'), { name: 'Fixture' });
    });
    const user = testEnvironment.authenticatedContext('user-1').firestore();
    const admin = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertFails(updateDoc(doc(user, 'clientes', 'customer-1'), { environment: 'sandbox', testData: true }));
    await assertFails(setDoc(doc(user, 'clientes', 'customer-2'), { name: 'Fixture', environment: 'sandbox', testData: true }));
    await assertSucceeds(updateDoc(doc(admin, 'clientes', 'customer-1'), { environment: 'sandbox', testData: true }));
    await assertSucceeds(updateDoc(doc(user, 'clientes', 'customer-1'), { name: 'Fixture atualizada' }));
  });
  it('bloqueia leitura sem autenticacao', async () => {
    const db = testEnvironment.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, 'loans', 'loan-1')));
  });

  it('bloqueia usuario nao autorizado quando o controle esta ativo', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
      await setDoc(doc(db, 'loans', 'loan-1'), validLoan);
    });

    const unauthorizedDb = testEnvironment.authenticatedContext('user-2').firestore();
    const adminDb = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertFails(getDoc(doc(unauthorizedDb, 'loans', 'loan-1')));
    await assertSucceeds(getDoc(doc(adminDb, 'loans', 'loan-1')));
  });

  it('redistribui multa legada somente para admin com auditoria vinculada e sem movimento de caixa', async () => {
    const paymentId = 'payment-redistribution-1';
    const correctionId = 'late-fee-redistribution-test-1';
    const before = Array.from({ length: 10 }, (_, index) => ({
      id: `${paymentId}-redistributed-${index}`,
      number: index + 1,
      amount: 176.93,
      dueDate: '2027-01-31',
      status: 'PENDENTE',
      carriedLateFee: index === 0 ? 1400.17 : 0,
    }));
    const after = before.map((installment, index) => ({
      ...installment,
      carriedLateFee: index < 7 ? 140.02 : 140.01,
    }));
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
      await setDoc(doc(db, 'authorizedUsers', 'user-1'), { role: 'USER' });
      await setDoc(doc(db, 'loans', 'loan-redistribution'), {
        ...validLoan,
        amount: 1587.50,
        totalToReturn: 1769.30,
        installments: before,
        version: 1,
        hasFinancialHistory: true,
        lastOperationId: paymentId,
        lastOperationType: 'PAYMENT',
      });
    });
    const admin = testEnvironment.authenticatedContext('admin-1').firestore();
    const user = testEnvironment.authenticatedContext('user-1').firestore();
    const loanRef = doc(admin, 'loans', 'loan-redistribution');
    const patch = {
      installments: after,
      version: 2,
      updatedAt: serverTimestamp(),
      lastOperationId: correctionId,
      lastOperationType: 'LATE_FEE_REDISTRIBUTION',
      lastOperationAt: serverTimestamp(),
      lastOperationByUid: 'admin-1',
    };
    const audit = {
      id: correctionId,
      type: 'LATE_FEE_REDISTRIBUTION',
      loanId: 'loan-redistribution',
      originalPaymentOperationId: paymentId,
      previousVersion: 1,
      beforeCarriedLateFees: [1400.17, ...Array(9).fill(0)],
      afterCarriedLateFees: [...Array(7).fill(140.02), ...Array(3).fill(140.01)],
      beforeInstallments: before,
      afterInstallments: after,
      installmentTotals: [...Array(7).fill(316.95), ...Array(3).fill(316.94)],
      totalLateFee: 1400.17,
      totalWithCarriedLateFee: 3169.47,
      actorUid: 'admin-1',
      recordedAt: serverTimestamp(),
    };

    await assertFails(updateDoc(loanRef, patch));
    await assertFails(runTransaction(user, async (tx) => {
      tx.set(doc(user, 'financialAuditEvents', correctionId), { ...audit, actorUid: 'user-1' });
      tx.update(doc(user, 'loans', 'loan-redistribution'), { ...patch, lastOperationByUid: 'user-1' });
    }));
    const unsafeId = 'late-fee-redistribution-unsafe-1';
    const unsafeAfter = after.map((installment, index) => index === 0
      ? { ...installment, amount: 177.93 }
      : installment);
    await assertFails(runTransaction(admin, async (tx) => {
      tx.set(doc(admin, 'financialAuditEvents', unsafeId), {
        ...audit, id: unsafeId, afterInstallments: unsafeAfter,
      });
      tx.update(loanRef, { ...patch, lastOperationId: unsafeId, installments: unsafeAfter });
    }));
    await assertSucceeds(runTransaction(admin, async (tx) => {
      tx.set(doc(admin, 'financialAuditEvents', correctionId), audit);
      tx.update(loanRef, patch);
    }));
    const updated = (await getDoc(loanRef)).data();
    expect(updated?.amount).toBe(1587.50);
    expect(updated?.totalToReturn).toBe(1769.30);
    expect(updated?.installments.map((item: { carriedLateFee: number }) => item.carriedLateFee))
      .toEqual(audit.afterCarriedLateFees);
  });

  it('aceita concessao somente com contrato, caixa, contador e movimento vinculados', async () => {
    const db = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertSucceeds(runTransaction(db, async (tx) => {
      const loanRef = doc(db, 'loans', 'loan-1');
      const movementRef = doc(db, 'cashMovement', 'loan-created-loan-1');
      tx.set(movementRef, {
        type: 'RETIRADA',
        amount: 100,
        value: 100,
        description: 'EMPRESTIMO: CLIENTE TESTE',
        date: '2026-01-01T12:00:00.000Z',
        loanId: loanRef.id,
        operationId: movementRef.id,
        createdByUid: 'admin-1',
        recordedAt: serverTimestamp(),
      });
      tx.set(loanRef, {
        ...validLoan,
          frequency: 'DIARIO',
          dailyChargeDays: [1, 2, 3, 4, 5, 6],
        lastOperationId: movementRef.id,
        lastOperationType: 'LOAN_CREATED',
        lastOperationAt: serverTimestamp(),
        lastOperationByUid: 'admin-1',
      });
      tx.set(doc(db, 'settings', 'caixa'), {
        value: -100,
        lastMovementId: movementRef.id,
        updatedByUid: 'admin-1',
        updatedAt: serverTimestamp(),
      });
      tx.set(doc(db, 'settings', 'contractCounter'), {
        lastNumber: 2026001,
        lastContractNumber: '2026001',
        lastLoanId: loanRef.id,
        updatedByUid: 'admin-1',
        updatedAt: serverTimestamp(),
      });
    }));
  });

  it('permite ao admin excluir contrato direto intacto com retirada e auditoria atomicas', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
      await setDoc(doc(db, 'authorizedUsers', 'user-1'), { role: 'USER' });
      await setDoc(doc(db, 'loans', 'loan-deleteable'), {
        ...validLoan,
        lastOperationId: 'loan-created-loan-deleteable',
        lastOperationType: 'LOAN_CREATED',
      });
      await setDoc(doc(db, 'cashMovement', 'loan-created-loan-deleteable'), {
        type: 'RETIRADA', amount: 100, value: 100,
        description: 'EMPRESTIMO: CLIENTE TESTE', date: '2026-01-01T12:00:00.000Z',
        loanId: 'loan-deleteable', operationId: 'loan-created-loan-deleteable',
        createdByUid: 'admin-1', recordedAt: serverTimestamp(),
      });
      await setDoc(doc(db, 'settings', 'caixa'), { value: -100 });
    });

    const admin = testEnvironment.authenticatedContext('admin-1').firestore();
    const loanRef = doc(admin, 'loans', 'loan-deleteable');
    const originalRef = doc(admin, 'cashMovement', 'loan-created-loan-deleteable');
    const auditRef = doc(admin, 'financialAuditEvents', 'loan-deleted-loan-deleteable');
    const cashRef = doc(admin, 'settings', 'caixa');

    await assertSucceeds(runTransaction(admin, async (tx) => {
      await tx.get(loanRef);
      await tx.get(originalRef);
      await tx.get(cashRef);
      tx.set(cashRef, {
        value: 0, lastMovementId: originalRef.id, lastOperationType: 'LOAN_DELETED', lastLoanId: loanRef.id,
        updatedByUid: 'admin-1', updatedAt: serverTimestamp(),
      }, { merge: true });
      tx.set(auditRef, {
        id: auditRef.id, type: 'LOAN_DELETION', loanId: loanRef.id,
        originalMovementId: originalRef.id, removedMovementIds: [originalRef.id],
        amount: 100, previousCash: -100, newCash: 0,
        actorUid: 'admin-1', recordedAt: serverTimestamp(),
      });
      tx.delete(originalRef);
      tx.delete(loanRef);
    }));

    expect((await getDoc(originalRef)).exists()).toBe(false);
    expect((await getDoc(loanRef)).exists()).toBe(false);
    expect((await getDoc(auditRef)).exists()).toBe(true);
  });

  it('permite ao admin excluir contrato cancelado sem recebimentos com retirada e auditoria atomicas', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
      await setDoc(doc(db, 'loans', 'loan-cancelled-deleteable'), {
        ...validLoan,
        status: 'CANCELADO',
        version: 1,
        lastOperationId: 'cancellation-loan-cancelled-deleteable',
        lastOperationType: 'CANCELLATION',
        cancellationReason: 'Contrato duplicado',
      });
      await setDoc(doc(db, 'cashMovement', 'loan-created-loan-cancelled-deleteable'), {
        type: 'RETIRADA', amount: 100, value: 100,
        description: 'EMPRESTIMO: CLIENTE TESTE', date: '2026-01-01T12:00:00.000Z',
        loanId: 'loan-cancelled-deleteable', operationId: 'loan-created-loan-cancelled-deleteable',
        createdByUid: 'admin-1', recordedAt: serverTimestamp(),
      });
      await setDoc(doc(db, 'settings', 'caixa'), { value: -100 });
    });

    const admin = testEnvironment.authenticatedContext('admin-1').firestore();
    const loanRef = doc(admin, 'loans', 'loan-cancelled-deleteable');
    const originalRef = doc(admin, 'cashMovement', 'loan-created-loan-cancelled-deleteable');
    const auditRef = doc(admin, 'financialAuditEvents', 'loan-deleted-loan-cancelled-deleteable');
    const cashRef = doc(admin, 'settings', 'caixa');

    await assertSucceeds(runTransaction(admin, async (tx) => {
      await tx.get(loanRef);
      await tx.get(originalRef);
      await tx.get(cashRef);
      tx.set(cashRef, {
        value: 0, lastMovementId: originalRef.id, lastOperationType: 'LOAN_DELETED', lastLoanId: loanRef.id,
        updatedByUid: 'admin-1', updatedAt: serverTimestamp(),
      }, { merge: true });
      tx.set(auditRef, {
        id: auditRef.id, type: 'LOAN_DELETION', loanId: loanRef.id,
        originalMovementId: originalRef.id, removedMovementIds: [originalRef.id],
        amount: 100, previousCash: -100, newCash: 0,
        actorUid: 'admin-1', recordedAt: serverTimestamp(),
      });
      tx.delete(originalRef);
      tx.delete(loanRef);
    }));

    expect((await getDoc(originalRef)).exists()).toBe(false);
    expect((await getDoc(loanRef)).exists()).toBe(false);
    expect((await getDoc(auditRef)).exists()).toBe(true);
  });

  it('bloqueia exclusao de contrato direto para usuario sem permissao ADMIN', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
      await setDoc(doc(db, 'authorizedUsers', 'user-1'), { role: 'USER' });
      await setDoc(doc(db, 'loans', 'loan-user-delete'), {
        ...validLoan,
        lastOperationId: 'loan-created-loan-user-delete',
        lastOperationType: 'LOAN_CREATED',
      });
      await setDoc(doc(db, 'cashMovement', 'loan-created-loan-user-delete'), {
        type: 'RETIRADA', amount: 100, loanId: 'loan-user-delete',
        operationId: 'loan-created-loan-user-delete', createdByUid: 'admin-1',
      });
      await setDoc(doc(db, 'settings', 'caixa'), { value: -100 });
    });
    const user = testEnvironment.authenticatedContext('user-1').firestore();
    await assertFails(deleteDoc(doc(user, 'loans', 'loan-user-delete')));
  });

  it('bloqueia exclusao de contrato bancarizado e de contrato com recebimento', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
      await setDoc(doc(db, 'loans', 'loan-bancarized-delete'), {
        ...validLoan,
        formalizationType: 'BANCARIZED', provider: 'CREDIGRUPO',
        lastOperationId: 'loan-created-loan-bancarized-delete', lastOperationType: 'LOAN_CREATED',
      });
      await setDoc(doc(db, 'loans', 'loan-paid-delete'), {
        ...validLoan,
        hasFinancialHistory: true, paidAmount: 10,
        lastOperationId: 'loan-created-loan-paid-delete', lastOperationType: 'LOAN_CREATED',
      });
    });
    const admin = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertFails(deleteDoc(doc(admin, 'loans', 'loan-bancarized-delete')));
    await assertFails(deleteDoc(doc(admin, 'loans', 'loan-paid-delete')));
  });

  it('recusa alteracao financeira sem movimento correspondente', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'loans', 'loan-1'), validLoan);
    });
    const db = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertFails(updateDoc(doc(db, 'loans', 'loan-1'), {
      version: 1,
      hasFinancialHistory: true,
      lastOperationId: 'payment-without-ledger',
      lastOperationType: 'PAYMENT',
      lastOperationAt: serverTimestamp(),
      lastOperationByUid: 'admin-1',
    }));
  });

  it('aceita pagamento atomico em contrato legado sem versao', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      const { version: _version, ...legacyLoan } = validLoan;
      await setDoc(doc(db, 'loans', 'loan-1'), legacyLoan);
      await setDoc(doc(db, 'settings', 'caixa'), { value: 562.5 });
      await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
      await setDoc(doc(db, 'authorizedUsers', 'admin-1'), { role: 'ADMIN' });
    });

    const db = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertSucceeds(runTransaction(db, async (tx) => {
      const loanRef = doc(db, 'loans', 'loan-1');
      const movementRef = doc(db, 'cashMovement', 'payment-loan-1');
      const cashRef = doc(db, 'settings', 'caixa');
      const feesRef = doc(db, 'settings', 'fees');
      await tx.get(loanRef);
      await tx.get(movementRef);
      await tx.get(feesRef);
      await tx.get(cashRef);

      tx.set(movementRef, {
        type: 'PAGAMENTO',
        amount: 520,
        value: 520,
        description: 'PAGAMENTO: CLIENTE TESTE',
        date: '2026-08-20T17:18:40.000Z',
        loanId: loanRef.id,
        operationId: movementRef.id,
        createdByUid: 'admin-1',
        recordedAt: serverTimestamp(),
      });
      tx.set(cashRef, {
        value: 1082.5,
        lastMovementId: movementRef.id,
        updatedByUid: 'admin-1',
        updatedAt: serverTimestamp(),
      }, { merge: true });
      tx.update(loanRef, {
        installments: [{
          number: 1,
          amount: 520,
          dueDate: '2026-08-29',
          status: 'PAGO',
          paidAmount: 520,
        }],
        installmentsCount: 1,
        installmentCount: 1,
        totalToReturn: 520,
        status: 'QUITADO',
        version: 1,
        hasFinancialHistory: true,
        lastOperationId: movementRef.id,
        lastOperationType: 'PAYMENT',
        lastOperationAt: serverTimestamp(),
        lastOperationByUid: 'admin-1',
      });
    }));
  });

  it('impede exclusao fisica de clientes e movimentos', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'clientes', 'customer-1'), { name: 'Cliente Teste' });
      await setDoc(doc(db, 'cashMovement', 'movement-1'), { type: 'APORTE', amount: 10 });
    });
    const db = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertFails(deleteDoc(doc(db, 'clientes', 'customer-1')));
    await assertFails(deleteDoc(doc(db, 'cashMovement', 'movement-1')));
  });

  it('impede que o navegador crie um contrato bancarizado', async () => {
    const db = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertFails(runTransaction(db, async (tx) => {
      const loanRef = doc(db, 'loans', 'loan-bancarized');
      const movementRef = doc(db, 'cashMovement', 'loan-created-bancarized');
      tx.set(movementRef, {
        type: 'RETIRADA',
        amount: 100,
        description: 'EMPRESTIMO BANCARIZADO: CLIENTE TESTE',
        date: '2026-01-01T12:00:00.000Z',
        loanId: loanRef.id,
        operationId: movementRef.id,
        createdByUid: 'admin-1',
        recordedAt: serverTimestamp(),
      });
      tx.set(loanRef, {
        ...validLoan,
        formalizationType: 'BANCARIZED',
        provider: 'CREDIGRUPO',
        lastOperationId: movementRef.id,
        lastOperationType: 'LOAN_CREATED',
        lastOperationAt: serverTimestamp(),
        lastOperationByUid: 'admin-1',
      });
    }));
  });

  it('impede que o navegador altere um contrato bancarizado existente', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'loans', 'loan-bancarized'), {
        ...validLoan,
        formalizationType: 'BANCARIZED',
        provider: 'CREDIGRUPO',
        funding: { source: 'GR', investorId: 'investor-1', investorName: 'GR Solutions' },
      });
    });

    const db = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertFails(updateDoc(doc(db, 'loans', 'loan-bancarized'), {
      status: 'QUITADO',
      version: 1,
      lastOperationId: 'client-forged-operation',
      lastOperationType: 'PAYMENT',
      lastOperationAt: serverTimestamp(),
      lastOperationByUid: 'admin-1',
    }));
  });

  it('mantem as colecoes Credigrupo acessiveis somente pelo backend', async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'creditOperations', 'operation-1'), { status: 'FUNDED' });
      await setDoc(doc(context.firestore(), 'creditInvestors', 'investor-1'), { active: true });
      await setDoc(doc(context.firestore(), 'creditProviderSettings', 'credigrupo'), { grInvestorConfigured: true });
    });

    const db = testEnvironment.authenticatedContext('admin-1').firestore();
    await assertFails(getDoc(doc(db, 'creditOperations', 'operation-1')));
    await assertFails(getDoc(doc(db, 'creditInvestors', 'investor-1')));
    await assertFails(getDoc(doc(db, 'creditProviderSettings', 'credigrupo')));
    await assertFails(setDoc(doc(db, 'creditInvestors', 'investor-2'), { active: true }));
    await assertFails(setDoc(doc(db, 'creditProviderSettings', 'credigrupo'), { grInvestorConfigured: false }));
    await assertFails(setDoc(doc(db, 'creditInvestorLedger', 'ledger-1'), { amount: 100 }));
  });
});
