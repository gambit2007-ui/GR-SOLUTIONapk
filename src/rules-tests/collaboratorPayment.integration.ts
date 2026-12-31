import { reversalOperationId } from '../utils/reversalIdentity';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, type Firestore } from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown as Firestore }));
vi.mock('../firebase', () => ({ get db() { return state.db; }, auth: { currentUser: null } }));

let environment: RulesTestEnvironment;
let service: typeof import('../services/loanService');

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('FIRESTORE_EMULATOR_REQUIRED');
  environment = await initializeTestEnvironment({ projectId: 'demo-gr-collaborator-payment',
    firestore: { rules: readFileSync('firestore.rules', 'utf8') } });
  state.db = environment.authenticatedContext('admin').firestore() as unknown as Firestore;
  service = await import('../services/loanService');
});

beforeEach(async () => {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
    await setDoc(doc(db, 'authorizedUsers', 'admin'), { role: 'ADMIN' });
    await setDoc(doc(db, 'settings', 'caixa'), { value: 500 });
    await setDoc(doc(db, 'settings', 'fees'), { dailyLateFeeRate: 0 });
    await setDoc(doc(db, 'loans', 'loan-collab'), {
      customerId: 'customer-1', customerName: 'Cliente Teste', amount: 1000,
      interestRate: 30, frequency: 'MENSAL', interestType: 'SIMPLES', startDate: '2026-11-01',
      status: 'ATIVO', formalizationType: 'DIRECT', provider: 'GR', version: 0,
      collaboratorId: 'joao', collaboratorName: 'Joao', collaboratorCommissionPercent: 30,
      hasFinancialHistory: false, paidAmount: 0, contractNumber: '2026001',
      lastOperationId: 'loan-created-loan-collab', lastOperationType: 'LOAN_CREATED',
      installments: [{ number: 1, amount: 1300, expectedPrincipal: 1000, expectedInterest: 300,
        dueDate: '2099-11-27', status: 'PENDENTE', paidAmount: 0 }],
    });
  });
});

afterAll(async () => { await environment?.cleanup(); });

describe('pagamento da carteira de colaborador', () => {
  it('reconcilia oito clientes, duas parcelas parciais por contrato e taxas distintas no caixa', async () => {
    const rates = [5, 10, 12.5, 17.5, 30, 33.3, 50, 75];
    await environment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      for (let index = 0; index < rates.length; index += 1) {
        await setDoc(doc(db, 'loans', `loan-matrix-${index}`), {
          customerId: `customer-${index}`, customerName: `Cliente ${index}`, amount: 1000,
          interestRate: 30, interestType: 'PRICE', frequency: 'MENSAL', startDate: '2026-11-01',
          status: 'ATIVO', formalizationType: 'DIRECT', provider: 'GR', version: 0,
          collaboratorId: `collaborator-${index % 3}`, collaboratorName: `Colaborador ${index % 3}`,
          collaboratorCommissionPercent: rates[index], hasFinancialHistory: false, paidAmount: 0,
          contractNumber: `2026${String(index + 1).padStart(3, '0')}`,
          lastOperationId: `loan-created-matrix-${index}`, lastOperationType: 'LOAN_CREATED',
          installments: [0, 1].map((installmentIndex) => ({ number: installmentIndex + 1,
            amount: 650, expectedPrincipal: 500, expectedInterest: 150,
            dueDate: `2099-${installmentIndex === 0 ? '11' : '12'}-27`, status: 'PENDENTE', paidAmount: 0 })),
        });
      }
    });

    let cashReceived = 0;
    let commissions = 0;
    for (let index = 0; index < rates.length; index += 1) {
      const loanId = `loan-matrix-${index}`;
      let contractCommission = 0;
      for (let installmentIndex = 0; installmentIndex < 2; installmentIndex += 1) {
        for (const [partIndex, amount] of [100, 550].entries()) {
          const operationId = `matrix-${index}-${installmentIndex}-${partIndex}`;
          const result = await service.applyLoanPayment(loanId, { operationId, amount,
            installmentIndex, applyMode: 'INSTALLMENTS', processedAt: new Date().toISOString(),
          }, { uid: 'admin' });
          const movement = (await getDoc(doc(state.db, 'cashMovement', operationId))).data();
          expect(result.appliedAmount).toBe(amount);
          expect(Number(result.cashReceived || 0) + Number(result.collaboratorCommissionPaid || 0)).toBe(amount);
          expect(movement).toMatchObject({ loanId, collaboratorId: `collaborator-${index % 3}`,
            amount: result.cashReceived });
          cashReceived += Number(result.cashReceived || 0);
          commissions += Number(result.collaboratorCommissionPaid || 0);
          contractCommission += Number(result.collaboratorCommissionPaid || 0);
        }
      }
      expect(Number(contractCommission.toFixed(2))).toBe(Number((2 * Number((150 * rates[index] / 100).toFixed(2))).toFixed(2)));
      expect((await getDoc(doc(state.db, 'loans', loanId))).data()?.status).toBe('QUITADO');
    }
    expect(Number((cashReceived + commissions).toFixed(2))).toBe(8 * 1300);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(Number((500 + cashReceived).toFixed(2)));
  });

  it('registra bruto na parcela, liquido no caixa e reverte ambos sem apagar historico', async () => {
    const actor = { uid: 'admin' };
    const partial = await service.applyLoanPayment('loan-collab', {
      operationId: 'collab-partial-1', amount: 150, installmentIndex: 0,
      applyMode: 'INSTALLMENTS', processedAt: new Date().toISOString(),
    }, actor);
    const partialCommission = Number(partial.collaboratorCommissionPaid || 0);
    const partialCash = Number(partial.cashReceived || 0);
    expect(partial.appliedAmount).toBe(150);
    expect(partialCommission).toBeGreaterThan(0);
    expect(partialCash + partialCommission).toBe(150);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(500 + partialCash);
    expect((await getDoc(doc(state.db, 'cashMovement', 'collab-partial-1'))).data()).toMatchObject({
      amount: partialCash, grossAmount: 150, collaboratorCommissionPaid: partialCommission, collaboratorId: 'joao',
    });

    const final = await service.applyLoanPayment('loan-collab', {
      operationId: 'collab-final-1', amount: 1150, installmentIndex: 0,
      applyMode: 'INSTALLMENTS', processedAt: new Date().toISOString(),
    }, actor);
    expect(final.appliedAmount).toBe(1150);
    expect(Number(final.collaboratorCommissionPaid || 0) + partialCommission).toBe(90);
    expect(Number(final.cashReceived || 0) + partialCash).toBe(1210);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(1710);
    const paidLoan = (await getDoc(doc(state.db, 'loans', 'loan-collab'))).data();
    expect(paidLoan?.status).toBe('QUITADO');
    expect(paidLoan?.installments[0].paymentEntries).toHaveLength(2);

    const expectedPaymentId = 'collab-final-1-installment-0';
    const reversalId = await reversalOperationId('loan-collab', 0, expectedPaymentId);
    const request = { operationId: reversalId, installmentIndex: 0, expectedPaymentId };
    const results = await Promise.all([service.reverseLoanPayment('loan-collab', request, actor),
      service.reverseLoanPayment('loan-collab', request, actor)]);
    expect(results.filter(item => item.duplicate)).toHaveLength(1);
    expect((await service.reverseLoanPayment('loan-collab', request, actor)).duplicate).toBe(true);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(500 + partialCash);
    expect((await getDoc(doc(state.db, 'cashMovement', reversalId))).data()).toMatchObject({
      type: 'ESTORNO', amount: final.cashReceived, grossAmount: 1150,
      collaboratorCommissionPaid: final.collaboratorCommissionPaid,
    });
    expect((await getDoc(doc(state.db, 'loans', 'loan-collab'))).data()?.installments[0].paymentEntries).toHaveLength(3);
    const previousId = paidLoan?.installments[0].paymentEntries[0].id;
    await service.reverseLoanPayment('loan-collab', {
      installmentIndex: 0, expectedPaymentId: previousId,
      operationId: await reversalOperationId('loan-collab', 0, previousId),
    }, actor);
    expect((await getDoc(doc(state.db, 'settings', 'caixa'))).data()?.value).toBe(500);
  });
});
