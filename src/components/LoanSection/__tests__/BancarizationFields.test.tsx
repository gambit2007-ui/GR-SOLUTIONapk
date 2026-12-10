import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../services/credigrupoService', () => ({
  CredigrupoServiceError: class extends Error {},
  ensureCredigrupoBorrower: vi.fn(),
  getStoredCredigrupoBorrower: vi.fn(),
  simulateCredigrupoLoan: vi.fn(),
  uploadCredigrupoBorrowerDocuments: vi.fn(),
}));
import BancarizationFields, { createDefaultBancarizationDraft } from '../BancarizationFields';

const render = (draft = createDefaultBancarizationDraft()) => renderToStaticMarkup(
  <BancarizationFields value={draft} onChange={() => {}} showToast={() => {}}
    environment="production" isAdmin={true}
    terms={{ amount: '100', installments: '1', interestRate: '1', firstPaymentDate: '2026-12-20', frequency: 'MONTHLY', interestType: 'SIMPLE' }} />,
);

describe('cadastro CCB', () => {
  it('exibe UF de emissao sem solicitar conjuge para solteiro', () => {
    const html = render();
    expect(html).toContain('UF DE EMISSAO');
    expect(html).not.toContain('NOME DO CONJUGE');
  });
  it('oferece campos de conjuge para casado', () => {
    const draft = createDefaultBancarizationDraft();
    draft.kycData.maritalStatus = 'MARRIED';
    const html = render(draft);
    expect(html).toContain('NOME DO CONJUGE');
    expect(html).toContain('CPF DO CONJUGE');
  });
  it('nao apresenta consulta como atualizacao cadastral', () => {
    const draft = createDefaultBancarizationDraft();
    draft.borrower = { borrowerId: 'test', kycStatus: 'approved', ccbEligible: false, eligibilityErrors: [], eligibilityCachedAt: null };
    expect(render(draft)).toContain('A sincronizacao envia o nome da mae salvo em Clientes');
    expect(render(draft)).toContain('KYC aprovado nao garante elegibilidade para CCB');
  });
});
