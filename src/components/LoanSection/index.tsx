import React, { useState } from 'react';
import {
  CreatedLoanResult,
  Customer,
  Loan,
  LoanDraft,
  Installment,
  LoanPaymentRequest,
  LoanPaymentResult,
  LoanPaymentReversalRequest,
  LoanPaymentReversalResult,
  LateFeeRedistributionRequest,
  LateFeeRedistributionResult,
  PaymentApplyMode,
  DataLoadStatus,
} from '../../types';
import { Plus, Calculator, Calendar, User, Percent, MessageCircle, CheckCircle, RotateCcw, XCircle, DollarSign, Loader2, Search, Pencil, Ban, FileDown, ExternalLink, ShieldCheck, Trash2 } from 'lucide-react';
import {
  effectiveLoanStatus,
  installmentAmount,
  installmentPaidAmount,
  loanInstallmentsCount,
  normalizeInstallmentStatus,
  normalizeLoanStatus,
} from '../../utils/loanCompat';
import { buildInstallmentDueDate, getLocalISODate } from '../../utils/dateTime';
import { calculateInstallmentLateFee } from '../../utils/lateFee';
import { reversalOperationId } from '../../utils/reversalIdentity';
import { normalizeSearchText } from '../../utils/search';
import { toEditableLoanTerms } from '../../utils/loanEditPayload';
import { buildOverdueCustomerCards } from '../../utils/overdueCustomers';
import {
  buildEarlySettlementQuote,
  buildLegacyLateFeeRedistributionQuote,
  EarlySettlementQuote,
  LegacyLateFeeRedistributionQuote,
  getInstallmentBaseRemaining as calculateInstallmentBaseRemaining,
  getInstallmentOutstanding,
  getLatestReversiblePayment,
} from '../../utils/financialEngine';
import {
  calculateInterestOnlyRenewalAmount,
  getCurrentContractDueDate,
  getNextMonthlyDueDate,
  shiftPendingInstallmentsToNewDueDate,
} from '../../utils/interestOnlyRenewal';
import BancarizationFields, {
  BancarizationDraft,
  createDefaultBancarizationDraft,
} from './BancarizationFields';
import BancarizationOperations from './BancarizationOperations';
import BancarizedInstallmentActions from './BancarizedInstallmentActions';
import { createBancarizedLoan, getCredigrupoStatus, reconcileCredigrupoOperation } from '../../services/credigrupoService';
import { listLoansByCustomer } from '../../services/loanService';
import { formatCredigrupoFormalizationStatus } from '../../lib/creditProviders/loanStatus';

interface LoanSectionProps {
  customers: Customer[];
  collaborators?: Customer[];
  loans: Loan[];
  isLoadingCustomers?: boolean;
  loansLoadStatus?: DataLoadStatus;
  isLoadingMoreLoans?: boolean;
  totalLoans?: number;
  hasMoreLoans?: boolean;
  onLoadMoreLoans?: () => void;
  onLoadAllLoans?: () => Promise<void> | void;
  onAddLoan: (draft: LoanDraft) => Promise<CreatedLoanResult>;
  onUpdateLoan: (loanId: string, newData: Partial<Loan>) => Promise<void>;
  onCancelLoan: (loanId: string, reason: string) => Promise<void>;
  onDeletePristineDirectLoan: (loanId: string) => Promise<void>;
  isAdmin?: boolean;
  showToast: (msg: string, type?: 'success' | 'error') => void;
  initialExpandedLoanId?: string | null;
  currentActor?: {
    uid?: string | null;
    email?: string | null;
    displayName?: string | null;
  };
  dailyLateFeeRate?: number;
  onUpdateLoanAndAddTransaction: (
    loanId: string,
    newData: Partial<Loan>,
    type: 'PAGAMENTO' | 'ESTORNO',
    amount: number,
    description: string
  ) => Promise<void>;
  onApplyLoanPayment: (loanId: string, request: LoanPaymentRequest) => Promise<LoanPaymentResult>;
  onReverseLoanPayment: (
    loanId: string,
    request: LoanPaymentReversalRequest,
  ) => Promise<LoanPaymentReversalResult>;
  onRedistributeLegacyLateFee: (
    loanId: string,
    request: LateFeeRedistributionRequest,
  ) => Promise<LateFeeRedistributionResult>;
}

interface PaymentModalState {
  discount?: string;
  isOpen: boolean;
  loanId: string;
  installmentIndex: number;
  amount: string;
  applyMode: PaymentApplyMode;
  redistributionStartDate: string;
  redistributionInstallmentsCount: string;
}

interface InterestOnlyRenewalModalState {
  isOpen: boolean;
  loanId: string;
  principalAmount: number;
  interestAmount: number;
  lateFeeAmount: number;
  payLateFee: boolean;
  previousDueDate: string;
  newDueDate: string;
  notes: string;
}

type ContractPdfGenerator = typeof import('../../utils/contractGenerator').generateContractPDF;

const isStaleAssetError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error || '');
  return /dynamically imported module|importing a module script|loading chunk|failed to fetch/i.test(message);
};

const hasRecordedFinancialHistory = (loan: Loan): boolean => (
  loan.hasFinancialHistory === true ||
  Number(loan.paidAmount || 0) > 0 ||
  Number(loan.renewCount || 0) > 0 ||
  Boolean(loan.fiscalPaymentEntries?.length || loan.renewalHistory?.length) ||
  loan.installments.some((installment) => (
    installmentPaidAmount(installment) > 0 ||
    normalizeInstallmentStatus(installment.status) === 'PAID' ||
    Boolean(installment.paymentBreakdown) ||
    Boolean(installment.paymentEntries?.length)
  ))
);

const describeCredigrupoConfigurationIssues = (issues?: readonly string[]) => {
  if (!issues?.length) return '';
  const descriptions: Record<string, string> = {
    CREDIGRUPO_API_KEY_MISSING: 'Chave da API ausente.',
    CREDIGRUPO_SANDBOX_KEY_REQUIRED: 'A chave da API deve iniciar com wl_test_ no sandbox.',
    CREDIGRUPO_LIVE_KEY_REQUIRED: 'A chave da API deve iniciar com wl_live_ em producao.',
    CREDIGRUPO_ENV_INVALID: 'Ambiente Credigrupo invalido.',
    CREDIGRUPO_ACCOUNT_MODE_INVALID: 'Modo da conta deve ser OWN_INVESTOR_KEY.',
    CREDIGRUPO_WEBHOOK_SECRET_MISSING: 'Segredo do webhook ausente.',
  };
  return issues.map((issue) => descriptions[issue] || 'Configuracao Credigrupo invalida.').join(' ');
};

const LoanSection: React.FC<LoanSectionProps> = ({ 
  customers, 
  collaborators = [],
  loans, 
  isLoadingCustomers = false,
  loansLoadStatus = 'ready',
  isLoadingMoreLoans = false,
  totalLoans,
  hasMoreLoans = false,
  onLoadMoreLoans,
  onLoadAllLoans,
  onAddLoan, 
  onUpdateLoan,
  onCancelLoan,
  onDeletePristineDirectLoan,
  isAdmin = false,
  showToast, 
  initialExpandedLoanId,
  currentActor,
  dailyLateFeeRate,
  onUpdateLoanAndAddTransaction,
  onApplyLoanPayment,
  onReverseLoanPayment,
  onRedistributeLegacyLateFee,
}) => {
  const buildDefaultFormData = () => ({
    customerId: '',
    collaboratorId: '',
    collaboratorCommissionPercent: '',
    amount: '',
    interestRate: '',
    monthlyPaidInterestRate: '',
    monthlyAccruedInterestRate: '',
    interestType: 'SIMPLE' as 'SIMPLE' | 'PRICE' | 'SPLIT',
    frequency: 'MONTHLY' as 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY',
    dailyChargeDays: [1, 2, 3, 4, 5, 6],
    installmentsCount: '',
    startDate: getLocalISODate(),
    formalizationType: 'DIRECT' as 'DIRECT' | 'BANCARIZED',
  });

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingLoanId, setEditingLoanId] = useState<string | null>(null);
  const [expandedLoanId, setExpandedLoanId] = useState<string | null>(initialExpandedLoanId || null);
  const [processingPayment, setProcessingPayment] = useState<string | null>(null);
  const [redistributingLateFeeId, setRedistributingLateFeeId] = useState<string | null>(null);
  const [redistributedLateFeeLoanIds, setRedistributedLateFeeLoanIds] = useState<Set<string>>(() => new Set());
  const redistributingLateFeeGuardRef = React.useRef<string | null>(null);
  const processingPaymentGuardRef = React.useRef<string | null>(null);
  const pendingPaymentOperationIdsRef = React.useRef<Record<string, string>>({});
  const pendingReversalRef = React.useRef<Record<string, { expectedPaymentId: string; amount: number }>>({});
  const [paymentModal, setPaymentModal] = useState<PaymentModalState | null>(null);
  const [settlementModal, setSettlementModal] = useState<EarlySettlementQuote | null>(null);
  const [renewalModal, setRenewalModal] = useState<InterestOnlyRenewalModalState | null>(null);
  const [processingRenewal, setProcessingRenewal] = useState<string | null>(null);
  const [generatingContractPdfId, setGeneratingContractPdfId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [lastCompleteSearchKey, setLastCompleteSearchKey] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'COMPLETED' | 'OVERDUE' | 'CANCELLED'>('ALL');
  const [formalizationFilter, setFormalizationFilter] = useState<'ALL' | 'DIRECT' | 'BANCARIZED'>('ALL');
  const [currentPage, setCurrentPage] = useState(1);
  const [credigrupoEnabled, setCredigrupoEnabled] = useState(false);
  const [credigrupoStatusLoaded, setCredigrupoStatusLoaded] = useState(false);
  const [credigrupoStatusMessage, setCredigrupoStatusMessage] = useState('');
  const [credigrupoIsAdmin, setCredigrupoIsAdmin] = useState(false);
  const [credigrupoEnvironment, setCredigrupoEnvironment] = useState<'sandbox' | 'production'>('sandbox');
  const [hasCredigrupoOperations, setHasCredigrupoOperations] = useState(false);
  const [bancarizationDraft, setBancarizationDraft] = useState<BancarizationDraft>(() => createDefaultBancarizationDraft());
  const [creatingBancarized, setCreatingBancarized] = useState(false);
  const [creatingDirect, setCreatingDirect] = useState(false);
  const [deletingLoanId, setDeletingLoanId] = useState<string | null>(null);
  const [bancarizationRefreshKey, setBancarizationRefreshKey] = useState(0);
  const pendingBancarizationOperationIdsRef = React.useRef<Record<string, string>>({});
  const contractPdfGeneratorRef = React.useRef<ContractPdfGenerator | null>(null);

  const loadContractPdfGenerator = async (): Promise<ContractPdfGenerator> => {
    if (contractPdfGeneratorRef.current) return contractPdfGeneratorRef.current;

    try {
      const { generateContractPDF } = await import('../../utils/contractGenerator');
      contractPdfGeneratorRef.current = generateContractPDF;
      sessionStorage.removeItem('gr-contract-pdf-stale-assets');
      return generateContractPDF;
    } catch (error) {
      if (isStaleAssetError(error) && !sessionStorage.getItem('gr-contract-pdf-stale-assets')) {
        sessionStorage.setItem('gr-contract-pdf-stale-assets', '1');
        showToast('O aplicativo foi atualizado. Recarregando para gerar o PDF.');
        window.setTimeout(() => window.location.reload(), 150);
      }
      throw error;
    }
  };

  React.useEffect(() => {
    void loadContractPdfGenerator().catch(() => undefined);
  }, []);

  React.useEffect(() => {
    let active = true;
    void getCredigrupoStatus()
      .then((status) => {
        if (!active) return;
        setCredigrupoEnabled(status.enabled);
        setHasCredigrupoOperations(Boolean(status.hasExistingOperations));
        setCredigrupoIsAdmin(Boolean(status.isAdmin));
        setCredigrupoEnvironment(status.environment);
        const configurationMessage = describeCredigrupoConfigurationIssues(status.configurationIssues);
        setCredigrupoStatusMessage(status.enabled ? '' : (configurationMessage || status.message || 'Integracao Credigrupo indisponivel.'));
        setCredigrupoStatusLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setCredigrupoEnabled(false);
        setCredigrupoStatusMessage('Nao foi possivel verificar a integracao Credigrupo.');
        setCredigrupoStatusLoaded(true);
      });
    return () => { active = false; };
  }, []);

  const fromLegacyInterestType = (value: unknown): 'SIMPLE' | 'PRICE' | 'SPLIT' => {
    const normalized = String(value || '').toUpperCase();
    if (normalized === 'PRICE') return 'PRICE';
    if (normalized === 'SPLIT') return 'SPLIT';
    return 'SIMPLE';
  };

  const toLegacyInterestType = (value: 'SIMPLE' | 'PRICE' | 'SPLIT'): 'SIMPLES' | 'PRICE' | 'SPLIT' => {
    if (value === 'PRICE') return 'PRICE';
    if (value === 'SPLIT') return 'SPLIT';
    return 'SIMPLES';
  };

  const fromLegacyFrequency = (value: unknown): 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' => {
    const normalized = String(value || '').toUpperCase();
    if (normalized === 'DAILY' || normalized === 'DIARIO') return 'DAILY';
    if (normalized === 'WEEKLY' || normalized === 'SEMANAL') return 'WEEKLY';
    if (normalized === 'BIWEEKLY' || normalized === 'QUINZENAL') return 'BIWEEKLY';
    return 'MONTHLY';
  };

  const toLegacyFrequency = (value: 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY'): 'DIARIO' | 'SEMANAL' | 'QUINZENAL' | 'MENSAL' => {
    if (value === 'DAILY') return 'DIARIO';
    if (value === 'WEEKLY') return 'SEMANAL';
    if (value === 'BIWEEKLY') return 'QUINZENAL';
    return 'MENSAL';
  };

  const getNextContractNumber = () => {
    const base = 2026001;
    if (!Array.isArray(loans) || loans.length === 0) return String(base);
    const values = loans
      .map((loan) => Number(loan.contractNumber || 0))
      .filter((value) => Number.isFinite(value) && value > 0);
    const max = values.length > 0 ? Math.max(...values) : base;
    return String(max + 1);
  };

  const calculateLateFee = (installment: Installment | null | undefined) =>
    calculateInstallmentLateFee(installment, new Date(), dailyLateFeeRate);

  const roundMoney = (value: number) => Number((Number.isFinite(value) ? value : 0).toFixed(2));

  const getPaymentOperationId = (fingerprint: string): string => {
    const existing = pendingPaymentOperationIdsRef.current[fingerprint];
    if (existing) return existing;
    const generated = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `payment-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    pendingPaymentOperationIdsRef.current[fingerprint] = generated;
    return generated;
  };

  const clearPaymentOperationId = (fingerprint: string) => {
    delete pendingPaymentOperationIdsRef.current[fingerprint];
  };

  const buildDueDateFromOffset = (
    baseDate: Date,
    offset: number,
    frequency: 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY',
  ): string => {
    return buildInstallmentDueDate(baseDate, offset, frequency) || getLocalISODate(baseDate);
  };

  const getInstallmentBaseRemaining = (inst: Installment | null | undefined): number => {
    return calculateInstallmentBaseRemaining(inst);
  };

  const getOutstandingFromInstallmentIndex = (
    installments: Installment[],
    startIndex: number,
    includeLateFee: boolean,
  ): number =>
    roundMoney(
      installments.reduce((sum, installment, index) => {
        if (index < startIndex) return sum;
        const installmentOutstanding = includeLateFee
          ? getRemainingInstallmentValue(installment)
          : getInstallmentBaseRemaining(installment);
        return sum + installmentOutstanding;
      }, 0),
    );

  const getPendingInstallmentIndexes = (installments: Installment[], startIndex: number): number[] =>
    installments.reduce<number[]>((acc, installment, index) => {
      if (index < startIndex) return acc;
      if (getRemainingInstallmentValue(installment) > 0) {
        acc.push(index);
      }
      return acc;
    }, []);

  const parseMoneyInput = (value: string | number | undefined): number => {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : Number.NaN;
    }

    const raw = String(value ?? '').trim();
    if (!raw) return Number.NaN;

    let normalized = raw
      .replace(/\s/g, '')
      .replace(/R\$/gi, '')
      .replace(/[^\d,.-]/g, '');

    if (!normalized) return Number.NaN;

    const hasComma = normalized.includes(',');
    const hasDot = normalized.includes('.');

    if (hasComma && hasDot) {
      const lastComma = normalized.lastIndexOf(',');
      const lastDot = normalized.lastIndexOf('.');
      if (lastComma > lastDot) {
        // Ex.: 1.234,56 (pt-BR)
        normalized = normalized.replace(/\./g, '').replace(',', '.');
      } else {
        // Ex.: 1,234.56 (en-US)
        normalized = normalized.replace(/,/g, '');
      }
    } else if (hasComma) {
      normalized = normalized.replace(/\./g, '').replace(',', '.');
    } else {
      normalized = normalized.replace(/,/g, '');
    }

    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  };

  const splitAmountEvenly = (total: number, count: number) => {
    const safeCount = Math.max(0, Math.trunc(count));
    if (safeCount === 0) return [] as number[];

    const totalCents = Math.max(0, Math.round(roundMoney(total) * 100));
    const baseCents = Math.floor(totalCents / safeCount);
    let remainder = totalCents - baseCents * safeCount;

    return Array.from({ length: safeCount }, () => {
      const valueCents = baseCents + (remainder > 0 ? 1 : 0);
      if (remainder > 0) remainder -= 1;
      return Number((valueCents / 100).toFixed(2));
    });
  };

  const getRemainingInstallmentValue = (inst: Installment | null | undefined) => {
    return getInstallmentOutstanding(inst, new Date(), dailyLateFeeRate).total;
  };

  const resolveLoanTotalReceivable = (loan: Loan): number => {
    const installmentsTotal = (Array.isArray(loan.installments) ? loan.installments : [])
      .reduce((sum, installment) => sum + installmentAmount(installment), 0);
    return roundMoney(
      installmentsTotal || Number(loan.totalToReturn || 0) || Number(loan.amount || 0),
    );
  };

  const normalizedSearchTerm = normalizeSearchText(searchTerm);
  const filteredLoans = loans.filter(loan => {
    const matchesSearch = normalizeSearchText(loan.customerName).includes(normalizedSearchTerm) ||
      normalizeSearchText(loan.id).includes(normalizedSearchTerm) ||
      normalizeSearchText(loan.contractNumber).includes(normalizedSearchTerm);
    const installments = Array.isArray(loan.installments) ? loan.installments : [];
    const loanStatus = effectiveLoanStatus(loan);
    const loanFormalization = loan.formalizationType === 'BANCARIZED' ? 'BANCARIZED' : 'DIRECT';
    const matchesFormalization = formalizationFilter === 'ALL' || formalizationFilter === loanFormalization;
    
    const isOverdue = loanStatus === 'ACTIVE' && installments.some(inst => {
      if (!inst?.dueDate || normalizeInstallmentStatus(inst.status) === 'PAID') return false;
      const dueDate = new Date(inst.dueDate + 'T00:00:00');
      if (Number.isNaN(dueDate.getTime())) return false;
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      return dueDate < today;
    });

    if (statusFilter === 'ALL') return matchesSearch && matchesFormalization;
    if (statusFilter === 'ACTIVE') return matchesSearch && matchesFormalization && loanStatus === 'ACTIVE' && !isOverdue;
    if (statusFilter === 'COMPLETED') return matchesSearch && matchesFormalization && loanStatus === 'COMPLETED';
    if (statusFilter === 'CANCELLED') return matchesSearch && matchesFormalization && loanStatus === 'CANCELLED';
    if (statusFilter === 'OVERDUE') return matchesSearch && matchesFormalization && isOverdue;
    return matchesSearch && matchesFormalization;
  });

  const LOANS_PER_PAGE = 10;
  const totalPages = Math.max(1, Math.ceil(filteredLoans.length / LOANS_PER_PAGE));
  const currentPageSafe = Math.min(currentPage, totalPages);
  const paginatedLoans = filteredLoans.slice(
    (currentPageSafe - 1) * LOANS_PER_PAGE,
    currentPageSafe * LOANS_PER_PAGE,
  );
  const completeSearchKey = `${normalizedSearchTerm}|${statusFilter}|${formalizationFilter}`;
  const requiresCompleteList = normalizedSearchTerm.length > 0 || statusFilter !== 'ALL' || formalizationFilter !== 'ALL';
  const isCompletingLoanSearch = requiresCompleteList && (
    isLoadingMoreLoans ||
    (hasMoreLoans && lastCompleteSearchKey !== completeSearchKey)
  );

  React.useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, statusFilter, formalizationFilter]);

  React.useEffect(() => {
    if (!requiresCompleteList) {
      setLastCompleteSearchKey('');
      return;
    }
    if (
      !hasMoreLoans ||
      isLoadingMoreLoans ||
      !onLoadAllLoans ||
      lastCompleteSearchKey === completeSearchKey
    ) return;
    setLastCompleteSearchKey(completeSearchKey);
    void onLoadAllLoans();
  }, [completeSearchKey, hasMoreLoans, isLoadingMoreLoans, lastCompleteSearchKey, onLoadAllLoans, requiresCompleteList]);

  React.useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  const paymentModalLoan = paymentModal ? loans.find((loan) => loan.id === paymentModal.loanId) : null;
  const paymentModalOutstandingTotal = paymentModalLoan
    ? getOutstandingFromInstallmentIndex(
        Array.isArray(paymentModalLoan.installments) ? paymentModalLoan.installments : [],
        paymentModal?.installmentIndex ?? 0,
        true,
      )
    : 0;

  React.useEffect(() => {
    if (initialExpandedLoanId) {
      setStatusFilter('ALL');
      setSearchTerm(initialExpandedLoanId);
      setCurrentPage(1);
      setExpandedLoanId(initialExpandedLoanId);
      // Scroll to the element if needed
      setTimeout(() => {
        const element = document.getElementById(`loan-${initialExpandedLoanId}`);
        if (element) {
          element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 100);
    }
  }, [initialExpandedLoanId]);
  const [formData, setFormData] = useState(buildDefaultFormData);

  React.useEffect(() => {
    if (!bancarizationDraft.simulation) return;
    setBancarizationDraft((current) => ({ ...current, simulation: undefined }));
  }, [
    formData.amount,
    formData.installmentsCount,
    formData.interestRate,
    formData.startDate,
    formData.frequency,
    formData.interestType,
  ]);

  const calculateInstallments = () => {
    const amount = Number(formData.amount);
    const rate = Number(formData.interestRate) / 100;
    const monthlyPaidRate = Number(formData.monthlyPaidInterestRate) / 100;
    const monthlyAccruedRate = Number(formData.monthlyAccruedInterestRate) / 100;
    const count = Number(formData.installmentsCount);
    if (!amount || !count) return [];

    const installments: Installment[] = [];
    const baseDate = new Date(formData.startDate + 'T12:00:00'); // Use noon to avoid timezone shifts
    const effectiveFrequency = formData.interestType === 'SPLIT' ? 'MONTHLY' : formData.frequency;

    if (effectiveFrequency === 'DAILY' && formData.dailyChargeDays.length === 0) return [];

    const buildDueDate = (index: number) => {
      return buildInstallmentDueDate(baseDate, index, effectiveFrequency, formData.dailyChargeDays) || getLocalISODate(baseDate);
    };

    if (formData.interestType === 'SPLIT') {
      if (!Number.isFinite(monthlyPaidRate) || !Number.isFinite(monthlyAccruedRate) || monthlyPaidRate < 0 || monthlyAccruedRate < 0) {
        return [];
      }

      const monthlyPaidAmount = amount * monthlyPaidRate;
      const accruedTotalAmount = amount * monthlyAccruedRate * count;

      for (let i = 1; i <= count; i++) {
        let installmentAmount = monthlyPaidAmount;
        if (i === count) {
          installmentAmount += amount + accruedTotalAmount;
        }

        installments.push({
          number: i,
          dueDate: buildDueDate(i),
          amount: Number(installmentAmount.toFixed(2)),
          expectedPrincipal: i === count ? Number(amount.toFixed(2)) : 0,
          expectedInterest: Number((installmentAmount - (i === count ? amount : 0)).toFixed(2)),
          paidAmount: 0,
          status: 'PENDENTE'
        });
      }

      return installments;
    }

    let installmentValue = 0;
    if (formData.interestType === 'SIMPLE') {
      // Juros simples sobre o total
      const totalWithInterest = amount * (1 + rate);
      installmentValue = totalWithInterest / count;
    } else {
      // Tabela Price
      // PMT = P * [i(1+i)^n] / [(1+i)^n - 1]
      if (rate === 0) {
        installmentValue = amount / count;
      } else {
        installmentValue = amount * (rate * Math.pow(1 + rate, count)) / (Math.pow(1 + rate, count) - 1);
      }
    }

    for (let i = 1; i <= count; i++) {
      installments.push({
        number: i,
        dueDate: buildDueDate(i),
        amount: Number(installmentValue.toFixed(2)),
        paidAmount: 0,
        status: 'PENDENTE'
      });
    }
    return installments;
  };

  const resetLoanForm = () => {
    setFormData(buildDefaultFormData());
    setBancarizationDraft(createDefaultBancarizationDraft());
    setEditingLoanId(null);
  };

  const openNewLoanModal = () => {
    resetLoanForm();
    setIsModalOpen(true);
  };

  const openEditLoanModal = (loan: Loan) => {
    if (loan.formalizationType === 'BANCARIZED') {
      showToast('Contratos bancarizados sao atualizados pela Credigrupo', 'error');
      return;
    }
    if (hasRecordedFinancialHistory(loan)) {
      showToast('Nao e possivel editar contrato com pagamentos ou historico financeiro', 'error');
      return;
    }

    setEditingLoanId(loan.id);
    setFormData({
      customerId: loan.customerId,
      collaboratorId: loan.collaboratorId || '',
      collaboratorCommissionPercent: loan.collaboratorCommissionPercent == null ? '' : String(loan.collaboratorCommissionPercent),
      amount: String(loan.amount ?? ''),
      interestRate: String(loan.interestRate ?? ''),
      monthlyPaidInterestRate: String(loan.monthlyPaidInterestRate ?? ''),
      monthlyAccruedInterestRate: String(loan.monthlyAccruedInterestRate ?? ''),
      interestType: fromLegacyInterestType(loan.interestType),
      frequency: fromLegacyFrequency(loan.frequency),
      dailyChargeDays: loan.dailyChargeDays?.length ? loan.dailyChargeDays : [1, 2, 3, 4, 5, 6],
      installmentsCount: String(loanInstallmentsCount(loan)),
      startDate: loan.startDate || getLocalISODate(),
      formalizationType: 'DIRECT',
    });
    setIsModalOpen(true);
  };

  const handleDownloadContract = async (loan: Loan) => {
    if (generatingContractPdfId) return;

    const customer = customers.find((item) => item.id === loan.customerId);
    if (!customer) {
      showToast('Cliente nao encontrado para gerar o contrato', 'error');
      return;
    }

    setGeneratingContractPdfId(loan.id);
    try {
      const generateContractPDF = contractPdfGeneratorRef.current;
      if (!generateContractPDF) {
        void loadContractPdfGenerator().catch(() => undefined);
        showToast('Preparando gerador de PDF. Tente novamente em instantes.');
        return;
      }
      generateContractPDF(customer, loan, { dailyLateFeeRate });
      showToast('Contrato atualizado gerado em PDF!', 'success');
    } catch (error) {
      console.error('Falha ao gerar o contrato em PDF:', error);
      if (!isStaleAssetError(error)) {
        showToast('Nao foi possivel gerar o contrato em PDF.', 'error');
      }
    } finally {
      setGeneratingContractPdfId(null);
    }
  };

  const handleCancelLoan = async (loan: Loan) => {
    if (normalizeLoanStatus(loan.status) === 'CANCELLED') {
      showToast('Contrato ja esta cancelado', 'error');
      return;
    }
    if (effectiveLoanStatus(loan) === 'COMPLETED') {
      showToast('Contrato quitado nao pode ser cancelado', 'error');
      return;
    }
    const reason = window.prompt(
      `Informe o motivo do cancelamento do contrato ${loan.contractNumber || loan.id}:`,
      'Cancelamento solicitado pelo usuario',
    );
    if (reason === null) return;
    if (!reason.trim()) {
      showToast('Informe o motivo do cancelamento', 'error');
      return;
    }
    if (!window.confirm('Confirmar cancelamento? O historico financeiro sera preservado.')) return;

    try {
      await onCancelLoan(loan.id, reason.trim());
    } catch (error) {
      showToast('Erro ao cancelar contrato', 'error');
    }
  };

  const handleDeletePristineDirectLoan = async (loan: Loan) => {
    if (deletingLoanId) return;
    const label = loan.contractNumber || loan.id;
    const confirmed = window.confirm(
      `Excluir definitivamente o contrato ${label}?\n\n` +
      'Permitido somente porque ele nao possui recebimentos, renovacoes ou outras movimentacoes financeiras. ' +
      'O contrato e sua retirada inicial serao excluidos juntos, e o saldo do caixa sera recomposto. ' +
      'Nao sera criado estorno no livro caixa. O registro da exclusao permanecera na auditoria.',
    );
    if (!confirmed) return;

    setDeletingLoanId(loan.id);
    try {
      await onDeletePristineDirectLoan(loan.id);
    } finally {
      setDeletingLoanId(null);
    }
  };

  const openEarlySettlementModal = (loan: Loan) => {
    const quote = buildEarlySettlementQuote(loan, new Date(), dailyLateFeeRate);
    if (!quote) {
      showToast('Quitacao antecipada disponivel somente para contratos PRICE com saldo pendente', 'error');
      return;
    }
    setSettlementModal(quote);
  };

  const canLoanRenewWithInterestOnly = (loan: Loan): boolean => {
    if (loan.allowInterestOnlyRenewal === false) return false;
    if (normalizeLoanStatus(loan.status) === 'CANCELLED') return false;
    if (effectiveLoanStatus(loan) !== 'ACTIVE') return false;
    return calculateInterestOnlyRenewalAmount(loan) > 0;
  };

  const openInterestOnlyRenewalModal = (loan: Loan) => {
    if (!canLoanRenewWithInterestOnly(loan)) {
      showToast('Contrato nao elegivel para renovacao por juros', 'error');
      return;
    }

    const principalAmount = roundMoney(Number(loan.amount || 0));
    const interestAmount = roundMoney(calculateInterestOnlyRenewalAmount(loan));
    const previousDueDate = getCurrentContractDueDate(loan);
    const currentInstallment = (Array.isArray(loan.installments) ? loan.installments : []).find(
      (installment) => normalizeInstallmentStatus(installment.status) !== 'PAID',
    );

    if (!previousDueDate) {
      showToast('Contrato sem vencimento valido para renovacao', 'error');
      return;
    }

    if (principalAmount <= 0 || interestAmount <= 0) {
      showToast('Nao foi possivel calcular os juros da renovacao', 'error');
      return;
    }

    const newDueDate = getNextMonthlyDueDate(previousDueDate);
    if (!newDueDate) {
      showToast('Nao foi possivel calcular o vencimento do mes seguinte', 'error');
      return;
    }

    const lateFeeAmount = roundMoney(
      Math.max(
        calculateLateFee(currentInstallment),
        0,
      ),
    );

    setRenewalModal({
      isOpen: true,
      loanId: loan.id,
      principalAmount,
      interestAmount,
      lateFeeAmount,
      payLateFee: lateFeeAmount > 0,
      previousDueDate,
      newDueDate,
      notes: '',
    });
  };

  const closeInterestOnlyRenewalModal = () => {
    if (processingRenewal) return;
    setRenewalModal(null);
  };

  const handleConfirmEarlySettlement = async () => {
    if (!settlementModal) return;

    const loan = loans.find((item) => item.id === settlementModal.loanId);
    if (!loan) {
      showToast('Contrato nao encontrado para quitacao', 'error');
      return;
    }

    if (!Array.isArray(loan.installments) || loan.installments.length === 0 || settlementModal.entries.length === 0) {
      showToast('Nao ha parcelas pendentes para quitacao', 'error');
      return;
    }

    const fingerprint = `settlement:${loan.id}:${settlementModal.payoffAmount}`;
    setProcessingPayment(`${loan.id}-early`);
    try {
      const result = await onApplyLoanPayment(loan.id, {
        operationId: getPaymentOperationId(fingerprint),
        installmentIndex: settlementModal.entries[0].installmentIndex,
        applyMode: 'EARLY_SETTLEMENT',
        processedAt: new Date().toISOString(),
      });
      clearPaymentOperationId(fingerprint);
      const discountLabel = result.discountApplied.toLocaleString('pt-BR', { minimumFractionDigits: 2 });

      showToast(
        `${result.duplicate ? 'Quitacao ja registrada.' : 'Quitacao registrada!'} Desconto: R$ ${discountLabel} | Total pago: R$ ${result.appliedAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`,
        'success'
      );
      setSettlementModal(null);
    } catch (error) {
      showToast('Erro ao processar quitacao antecipada', 'error');
    } finally {
      setProcessingPayment(null);
    }
  };

  const handleConfirmInterestOnlyRenewal = async () => {
    if (!renewalModal) return;

    const loan = loans.find((item) => item.id === renewalModal.loanId);
    if (!loan) {
      showToast('Contrato nao encontrado para renovacao', 'error');
      return;
    }

    if (!canLoanRenewWithInterestOnly(loan)) {
      showToast('Contrato nao elegivel para renovacao por juros', 'error');
      return;
    }

    const newDueDate = String(renewalModal.newDueDate || '').trim();
    if (!newDueDate) {
      showToast('Informe a nova data de vencimento', 'error');
      return;
    }

    const dueDateShift = shiftPendingInstallmentsToNewDueDate(loan, newDueDate);
    if (!dueDateShift) {
      showToast('Nova data de vencimento invalida para renovacao', 'error');
      return;
    }

    const calculatedInterest = roundMoney(calculateInterestOnlyRenewalAmount(loan));
    if (!Number.isFinite(calculatedInterest) || calculatedInterest <= 0) {
      showToast('Juros de renovacao invalido', 'error');
      return;
    }

    const expectedInterest = roundMoney(renewalModal.interestAmount);
    if (Math.abs(expectedInterest - calculatedInterest) > 0.01) {
      showToast('Valor de juros desatualizado. Reabra a renovacao.', 'error');
      return;
    }

    const pendingInstallmentIndex = (Array.isArray(loan.installments) ? loan.installments : []).findIndex(
      (installment) => normalizeInstallmentStatus(installment.status) !== 'PAID',
    );
    if (pendingInstallmentIndex < 0) {
      showToast('Contrato sem parcela pendente para renovacao', 'error');
      return;
    }

    const currentInstallment = loan.installments[pendingInstallmentIndex];
    const calculatedLateFee = roundMoney(
      Math.max(
        calculateLateFee(currentInstallment),
        0,
      ),
    );
    if (Math.abs(renewalModal.lateFeeAmount - calculatedLateFee) > 0.01) {
      showToast('Valor da multa desatualizado. Reabra a renovacao.', 'error');
      return;
    }

    const lateFeePaid = renewalModal.payLateFee ? calculatedLateFee : 0;
    const lateFeeCarried = renewalModal.payLateFee ? 0 : calculatedLateFee;
    const totalPayment = roundMoney(calculatedInterest + lateFeePaid);
    const renewedInstallments = dueDateShift.installments.map((installment, index) =>
      index === pendingInstallmentIndex
        ? {
            ...installment,
            carriedLateFee: lateFeeCarried > 0 ? lateFeeCarried : undefined,
          }
        : installment,
    );

    setProcessingRenewal(loan.id);
    try {
      const renewalNow = new Date().toISOString();
      const nextRenewCount = Math.max(0, Math.trunc(Number(loan.renewCount || 0))) + 1;
      const renewalRecordId = `ior-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
      const renewalHistory = Array.isArray(loan.renewalHistory) ? [...loan.renewalHistory] : [];
      renewalHistory.push({
        id: renewalRecordId,
        type: 'interest_only_renewal',
        amount: calculatedInterest,
        interestPaid: calculatedInterest,
        lateFeePaid: lateFeePaid > 0 ? lateFeePaid : undefined,
        lateFeeCarried: lateFeeCarried > 0 ? lateFeeCarried : undefined,
        totalPaid: totalPayment,
        paymentDate: renewalNow,
        previousDueDate: dueDateShift.previousDueDate,
        newDueDate: dueDateShift.newDueDate,
        notes: renewalModal.notes?.trim() || undefined,
        principalUnchanged: roundMoney(Number(loan.amount || 0)),
        performedByUid: currentActor?.uid || undefined,
        performedByEmail: currentActor?.email || undefined,
        performedByName: currentActor?.displayName || undefined,
      });

      await onUpdateLoanAndAddTransaction(
        loan.id,
        {
          installments: renewedInstallments,
          dueDate: dueDateShift.contractDueDate,
          status: 'ATIVO',
          renewCount: nextRenewCount,
          lastRenewAt: renewalNow,
          renewalHistory,
        },
        'PAGAMENTO',
        totalPayment,
        lateFeePaid > 0
          ? `RENOVACAO JUROS + MULTA (SEM AMORTIZACAO): ${loan.customerName}`
          : `RENOVACAO JUROS (SEM AMORTIZACAO): ${loan.customerName}`
      );

      showToast(
        lateFeePaid > 0
          ? `Renovacao registrada: juros e multa pagos. Total R$ ${totalPayment.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}.`
          : lateFeeCarried > 0
            ? 'Renovacao registrada. A multa foi mantida em aberto para o proximo ciclo.'
            : 'Renovacao registrada com pagamento de juros!',
        'success',
      );
      setRenewalModal(null);
    } catch (error) {
      showToast('Erro ao renovar contrato por juros', 'error');
    } finally {
      setProcessingRenewal(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const customer = customers.find(c => c.id === formData.customerId);
    if (!customer) return showToast('Selecione um cliente', 'error');

    if (formData.formalizationType === 'BANCARIZED') {
      if (customer.collaboratorId) return showToast('Cliente vinculado a colaborador aceita apenas contrato GR DIRETO', 'error');
      if (editingLoanId) return showToast('Bancarizacao nao pode ser aplicada por edicao', 'error');
      if (!credigrupoEnabled) return showToast('Integracao Credigrupo desativada', 'error');
      if (!bancarizationDraft.simulation) return showToast('Realize e confirme a simulacao oficial', 'error');
      if (creatingBancarized) return;

      const simulationId = bancarizationDraft.simulation.simulationId;
      const operationId = pendingBancarizationOperationIdsRef.current[simulationId]
        || (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `bancarization-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`);
      pendingBancarizationOperationIdsRef.current[simulationId] = operationId;
      setCreatingBancarized(true);
      try {
        await createBancarizedLoan({
          operationId,
          simulationId,
          fundingSource: 'GR',
        });
        delete pendingBancarizationOperationIdsRef.current[simulationId];
        setIsModalOpen(false);
        resetLoanForm();
        setHasCredigrupoOperations(true);
        setBancarizationRefreshKey((current) => current + 1);
        showToast('Proposta criada. Aguardando PIX de funding.', 'success');
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Falha ao criar proposta bancarizada', 'error');
      } finally {
        setCreatingBancarized(false);
      }
      return;
    }

    if (creatingDirect) return;

    if (formData.interestType === 'SPLIT') {
      const totalMonthlyRate = Number(formData.interestRate);
      const paidMonthlyRate = Number(formData.monthlyPaidInterestRate);
      const accruedMonthlyRate = Number(formData.monthlyAccruedInterestRate);

      if (!Number.isFinite(totalMonthlyRate) || totalMonthlyRate < 0 || !Number.isFinite(paidMonthlyRate) || paidMonthlyRate < 0 || !Number.isFinite(accruedMonthlyRate) || accruedMonthlyRate < 0) {
        showToast('Preencha os percentuais do contrato de juros divididos', 'error');
        return;
      }

      const expectedTotal = Number((paidMonthlyRate + accruedMonthlyRate).toFixed(4));
      const informedTotal = Number(totalMonthlyRate.toFixed(4));
      if (Math.abs(expectedTotal - informedTotal) > 0.0001) {
        showToast('A soma de % pago mensal + % acumulado deve ser igual ao juros total mensal', 'error');
        return;
      }
    }

    if (formData.frequency === 'DAILY' && formData.dailyChargeDays.length === 0) {
      showToast('Selecione ao menos um dia de cobranca para o contrato diario.', 'error');
      return;
    }

    if (formData.collaboratorId && (
      !Number.isFinite(Number(formData.collaboratorCommissionPercent)) ||
      Number(formData.collaboratorCommissionPercent) <= 0 ||
      Number(formData.collaboratorCommissionPercent) >= 100
    )) {
      showToast('Informe a comissao do colaborador entre 0 e 100%', 'error');
      return;
    }

    const installments = calculateInstallments();
    if (!installments.length) {
      showToast('Nao foi possivel calcular as parcelas. Revise os dados.', 'error');
      return;
    }

    const isSplitContract = formData.interestType === 'SPLIT';
    const totalToReturn = installments.reduce((acc, curr) => acc + installmentAmount(curr), 0);
    const installmentValue = installmentAmount(installments[0]);
    const dueDate = installments[installments.length - 1]?.dueDate || formData.startDate;
    const payload: Partial<Loan> = {
      customerId: customer.id,
      customerName: customer.name,
      amount: Number(formData.amount),
      interestRate: Number(formData.interestRate),
      customerPhone: customer.phone || '',
      collaboratorId: formData.collaboratorId || undefined,
      collaboratorName: collaborators.find((item) => item.id === formData.collaboratorId)?.name,
      collaboratorCommissionPercent: formData.collaboratorId ? Number(formData.collaboratorCommissionPercent) : undefined,
      interestType: toLegacyInterestType(formData.interestType),
      monthlyPaidInterestRate: isSplitContract ? Number(formData.monthlyPaidInterestRate) : undefined,
      monthlyAccruedInterestRate: isSplitContract ? Number(formData.monthlyAccruedInterestRate) : undefined,
      frequency: isSplitContract ? 'MENSAL' : toLegacyFrequency(formData.frequency),
      dailyChargeDays: !isSplitContract && formData.frequency === 'DAILY' ? formData.dailyChargeDays : undefined,
      installmentCount: Number(formData.installmentsCount),
      installmentsCount: Number(formData.installmentsCount),
      totalToReturn,
      installmentValue,
      dueDate,
      startDate: formData.startDate,
      paidAmount: 0,
      installments,
      formalizationType: 'DIRECT',
      provider: 'GR',
      fundingSource: 'GR',
      investorInternalId: 'GR-SOLUTION',
      funding: {
        source: 'GR',
        investorId: 'GR-SOLUTION',
        investorName: 'GR Solutions',
      },
    };

    setCreatingDirect(true);
    try {
      if (editingLoanId) {
        const currentLoan = loans.find(l => l.id === editingLoanId);
        if (!currentLoan) {
          showToast('Contrato nao encontrado para atualizacao', 'error');
          return;
        }
        if (hasRecordedFinancialHistory(currentLoan)) {
          showToast(
            'Contrato com pagamentos nao pode ter as condicoes financeiras alteradas. Gere o PDF atualizado sem editar o cronograma.',
            'error',
          );
          return;
        }

        const updatedPayload = toEditableLoanTerms(payload);
        await onUpdateLoan(editingLoanId, updatedPayload);

        try {
          const updatedLoan: Loan = {
            ...currentLoan,
            ...updatedPayload,
            id: editingLoanId,
            installments: updatedPayload.installments || currentLoan.installments,
          };
          const generateContractPDF = await loadContractPdfGenerator();
          generateContractPDF(customer, updatedLoan, { dailyLateFeeRate });
          showToast('Contrato atualizado e novo PDF gerado!', 'success');
        } catch (pdfError) {
          console.error('Contrato atualizado, mas falhou ao gerar o novo PDF:', pdfError);
          showToast('Contrato atualizado, mas falhou ao gerar o novo PDF.', 'error');
        }
      } else {
        const newLoan: LoanDraft = {
          contractNumber: getNextContractNumber(),
          customerId: payload.customerId || customer.id,
          customerName: payload.customerName || customer.name,
          customerPhone: customer.phone || '',
          collaboratorId: formData.collaboratorId || undefined,
          collaboratorName: collaborators.find((item) => item.id === formData.collaboratorId)?.name,
          collaboratorCommissionPercent: formData.collaboratorId ? Number(formData.collaboratorCommissionPercent) : undefined,
          amount: Number(payload.amount || 0),
          interestRate: Number(payload.interestRate || 0),
          interestType: payload.interestType || 'SIMPLES',
          monthlyPaidInterestRate: payload.monthlyPaidInterestRate,
          monthlyAccruedInterestRate: payload.monthlyAccruedInterestRate,
          frequency: payload.frequency || 'MENSAL',
          dailyChargeDays: payload.dailyChargeDays,
          installmentCount: Number(payload.installmentCount || payload.installmentsCount || 0),
          installmentsCount: Number(payload.installmentsCount || payload.installmentCount || 0),
          totalToReturn: Number(totalToReturn.toFixed(2)),
          installmentValue: Number(installmentValue.toFixed(2)),
          startDate: payload.startDate || getLocalISODate(),
          dueDate,
          status: 'ATIVO',
          paidAmount: 0,
          notes: '',
          installments: payload.installments || [],
        };
        const createdLoan = await onAddLoan(newLoan);
        try {
          const loanForPdf: Loan = {
            ...newLoan,
            id: createdLoan?.id || String(newLoan.contractNumber || Date.now()),
            contractNumber: createdLoan?.contractNumber || newLoan.contractNumber,
            createdAt: Date.now(),
          };
          const generateContractPDF = await loadContractPdfGenerator();
          generateContractPDF(customer, loanForPdf, { dailyLateFeeRate });
          showToast('Contrato efetivado e PDF gerado!', 'success');
        } catch (pdfError) {
          console.error('Contrato salvo, mas falhou ao gerar PDF:', pdfError);
          showToast('Contrato salvo, mas falhou ao gerar PDF.', 'error');
        }
      }

      setIsModalOpen(false);
      resetLoanForm();
    } catch (error) {
      if (editingLoanId) {
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        showToast(error instanceof Error && error.message === 'VALOR_PRINCIPAL_IMUTAVEL'
          ? 'O principal do contrato existente nao pode ser alterado.' : `Erro ao atualizar contrato${code ? ` (${code})` : ''}`, 'error');
      }
    } finally {
      setCreatingDirect(false);
    }
  };

  const handlePayment = async (
    amount?: string | React.MouseEvent,
    directLoanId?: string,
    directInstIdx?: number,
    directApplyMode?: PaymentApplyMode,
  ) => {
    const overrideAmount = typeof amount === 'string' ? amount : undefined;
    const activeModal = paymentModal;
    if (!activeModal && !overrideAmount) return;

    const loanId = directLoanId || activeModal?.loanId;
    const installmentIndex = directInstIdx !== undefined ? directInstIdx : activeModal?.installmentIndex;
    if (!loanId || installmentIndex === undefined) return;

    const loan = loans.find((item) => item.id === loanId);
    if (!loan || !loan.installments[installmentIndex]) {
      showToast('Parcela invalida para pagamento', 'error');
      return;
    }

    const parsedAmount = parseMoneyInput(overrideAmount ?? activeModal?.amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      showToast('Valor invalido', 'error');
      return;
    }

    const applyMode: PaymentApplyMode = directApplyMode || activeModal?.applyMode || 'INSTALLMENTS';
    if (loan.collaboratorId && applyMode === 'REDISTRIBUTE_BALANCE') {
      showToast('Redivisao ainda nao disponivel para contratos de colaborador', 'error');
      return;
    }
    // A direct full payment must not inherit discount from another open modal.
    const parsedDiscount = overrideAmount !== undefined ? 0 : parseMoneyInput(activeModal?.discount || '0');
    if (!Number.isFinite(parsedDiscount) || parsedDiscount < 0) {
      showToast('Desconto invalido', 'error');
      return;
    }
    if (parsedDiscount > 0 && (loan.formalizationType === 'BANCARIZED' || loan.provider === 'CREDIGRUPO')) {
      showToast('Desconto disponivel somente para contratos GR DIRETO', 'error');
      return;
    }
    const redistributionInstallmentsCount = applyMode === 'REDISTRIBUTE_BALANCE'
      ? Number.parseInt(String(activeModal?.redistributionInstallmentsCount || ''), 10)
      : undefined;
    const redistributionStartDate = applyMode === 'REDISTRIBUTE_BALANCE'
      ? String(activeModal?.redistributionStartDate || '').trim()
      : undefined;

    if (
      applyMode === 'REDISTRIBUTE_BALANCE' &&
      (!Number.isInteger(redistributionInstallmentsCount) || Number(redistributionInstallmentsCount) <= 0)
    ) {
      showToast('Informe um numero valido de parcelas para redividir', 'error');
      return;
    }
    if (applyMode === 'REDISTRIBUTE_BALANCE' && (!redistributionStartDate || redistributionStartDate < getLocalISODate())) {
      showToast('Data de inicio da cobranca deve ser hoje ou futura', 'error');
      return;
    }

    const processingKey = `${loanId}-${installmentIndex}`;
    if (processingPaymentGuardRef.current) return;
    processingPaymentGuardRef.current = processingKey;
    const fingerprint = [
      loanId,
      installmentIndex,
      applyMode,
      roundMoney(parsedAmount),
      roundMoney(parsedDiscount),
      redistributionStartDate || '',
      redistributionInstallmentsCount || '',
    ].join(':');

    setProcessingPayment(processingKey);
    try {
      const result = await onApplyLoanPayment(loanId, {
        operationId: getPaymentOperationId(fingerprint),
        amount: roundMoney(parsedAmount),
        discountApplied: roundMoney(parsedDiscount),
        installmentIndex,
        applyMode,
        processedAt: new Date().toISOString(),
        redistributionStartDate,
        redistributionInstallmentsCount,
      });
      clearPaymentOperationId(fingerprint);

      if (Number(result.collaboratorCommissionPaid || 0) > 0 && !result.duplicate) {
        showToast(`Pagamento registrado: R$ ${Number(result.cashReceived || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} no caixa GR; R$ ${Number(result.collaboratorCommissionPaid || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} de comissao retida.`, 'success');
      } else if (result.unappliedAmount > 0.000001) {
        showToast(
          `Pagamento aplicado: R$ ${result.appliedAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}. Excedente nao aplicado: R$ ${result.unappliedAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}.`,
          'success',
        );
      } else {
        showToast(result.duplicate ? 'Pagamento ja estava processado.' : 'Pagamento processado!', 'success');
      }
      setPaymentModal(null);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : '';
      const safeDetail = message && message !== 'Error' ? ` (${message})` : '';
      showToast(message === 'HISTORICO_PAGAMENTO_REQUER_REVISAO'
        ? 'Pagamento anterior sem historico completo. Confira na Auditoria antes de registrar novo pagamento.'
        : `Erro ao processar pagamento${safeDetail}`, 'error');
      console.error('Falha ao processar pagamento:', error);
    } finally {
      if (processingPaymentGuardRef.current === processingKey) {
        processingPaymentGuardRef.current = null;
      }
      setProcessingPayment(null);
    }
  };

  const handleReverseInstallment = async (loan: Loan, index: number) => {
    if (processingPaymentGuardRef.current) return;
    const processingKey = `reversal-${loan.id}-${index}`;
    const storageKey = 'gr-pending-' + processingKey;
    let intent = pendingReversalRef.current[processingKey];
    if (!intent) {
      try {
        const stored = sessionStorage.getItem(storageKey);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (typeof parsed.expectedPaymentId === 'string' && Number.isFinite(parsed.amount) && parsed.amount > 0) intent = parsed;
        }
      } catch { /* deterministic key also protects retries of the same payment */ }
    }
    const retry = Boolean(intent);
    if (!intent) {
      try {
        const target = getLatestReversiblePayment(loan.installments[index]);
        intent = { expectedPaymentId: target.id, amount: target.totalPaid };
      } catch {
        showToast('Estorno bloqueado: confira o historico antigo na Auditoria.', 'error');
        return;
      }
    }
    if (!window.confirm(retry
      ? `Conferir a tentativa anterior de estorno de R$ ${intent.amount.toFixed(2)}? Nenhum outro pagamento sera estornado.`
      : `Estornar somente o pagamento de R$ ${intent.amount.toFixed(2)} desta parcela?`)) return;
    const clearIntent = () => {
      delete pendingReversalRef.current[processingKey];
      try { sessionStorage.removeItem(storageKey); } catch { /* no storage */ }
    };
    processingPaymentGuardRef.current = processingKey;
    pendingReversalRef.current[processingKey] = intent;
    try { sessionStorage.setItem(storageKey, JSON.stringify(intent)); } catch { /* in-memory fallback */ }
    setProcessingPayment(processingKey);
    try {
      const operationId = await reversalOperationId(loan.id, index, intent.expectedPaymentId);
      const result = await onReverseLoanPayment(loan.id, { operationId, installmentIndex: index, expectedPaymentId: intent.expectedPaymentId });
      clearIntent();
      showToast(result.duplicate ? 'Estorno anterior confirmado. Nenhum outro pagamento foi alterado.' : 'Pagamento estornado!', 'success');
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      if (detail === 'ESTORNO_ALVO_DESATUALIZADO' || detail === 'HISTORICO_PAGAMENTO_REQUER_REVISAO' || detail === 'ESTORNO_ALVO_INVALIDO') {
        clearIntent();
        showToast(detail === 'ESTORNO_ALVO_DESATUALIZADO'
          ? 'O historico mudou. Confira a parcela antes de confirmar novo estorno.'
          : 'Estorno bloqueado: confira o historico na Auditoria.', 'error');
      } else {
        showToast('Nao foi possivel confirmar o estorno. Tente novamente para conferir a mesma operacao.', 'error');
      }
    } finally {
      if (processingPaymentGuardRef.current === processingKey) processingPaymentGuardRef.current = null;
      setProcessingPayment(null);
    }
  };

  const handleRedistributeLegacyLateFee = async (
    loan: Loan,
    quote: LegacyLateFeeRedistributionQuote,
  ) => {
    if (redistributingLateFeeGuardRef.current) return;
    const amount = quote.totalWithCarriedLateFee.toLocaleString('pt-BR', { minimumFractionDigits: 2 });
    if (!window.confirm(
      `Distribuir R$ ${quote.totalLateFee.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} de multa ` +
      `nas ${quote.after.length} parcelas do contrato ${loan.id}?\n\n` +
      `Saldo total: R$ ${amount}. Pagamentos anteriores, vencimentos e caixa nao serao alterados.`,
    )) return;

    const operationId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `late-fee-redistribution-${crypto.randomUUID()}`
      : `late-fee-redistribution-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    redistributingLateFeeGuardRef.current = loan.id;
    setRedistributingLateFeeId(loan.id);
    try {
      const result = await onRedistributeLegacyLateFee(loan.id, {
        operationId,
        expectedVersion: Number(loan.version || 0),
      });
      setRedistributedLateFeeLoanIds((current) => new Set(current).add(loan.id));
      showToast(result.duplicate
        ? 'A multa ja estava distribuida. Nenhum valor foi cobrado novamente.'
        : 'Multa distribuida nas parcelas. Pagamento e caixa preservados.', 'success');
    } catch (error) {
      console.error('Falha ao distribuir multa do contrato:', error);
    } finally {
      redistributingLateFeeGuardRef.current = null;
      setRedistributingLateFeeId(null);
    }
  };

  const handleWhatsApp = async (loan: Loan) => {
    if (effectiveLoanStatus(loan) !== 'ACTIVE') {
      showToast('Contrato concluido/cancelado. Cobranca indisponivel.', 'error');
      return;
    }
    const fallbackPhone = String(loan.customerPhone || '').trim();
    const customer = customers.find(c => c.id === loan.customerId);
    const phoneValue = customer?.phone || fallbackPhone;
    const customerName = customer?.name || loan.customerName;
    if (!phoneValue) {
      return showToast('Cliente sem telefone cadastrado', 'error');
    }
    const whatsappWindow = window.open('about:blank', '_blank');
    if (!whatsappWindow) {
      showToast('Permita a abertura de nova aba para enviar a cobranca', 'error');
      return;
    }
    whatsappWindow.opener = null;
    let customerLoans: Loan[];
    try {
      customerLoans = await listLoansByCustomer(loan.customerId);
    } catch {
      whatsappWindow.close();
      showToast('Nao foi possivel consolidar os contratos do cliente para cobranca', 'error');
      return;
    }
    const overdueSummary = buildOverdueCustomerCards(customerLoans, new Date(), dailyLateFeeRate)
      .find((card) => card.customerId === loan.customerId);
    const targetInstallment = (Array.isArray(loan.installments) ? loan.installments : []).find(
      (installment) => getRemainingInstallmentValue(installment) > 0,
    );
    if (!targetInstallment && !overdueSummary) {
      whatsappWindow.close();
      return showToast('Contrato sem parcela pendente para cobranca', 'error');
    }

    const installmentValue = targetInstallment ? getRemainingInstallmentValue(targetInstallment) : 0;
    const dueDate = targetInstallment?.dueDate
      ? new Date(`${targetInstallment.dueDate}T12:00:00`).toLocaleDateString('pt-BR')
      : 'Nao informada';
    const paymentReminder = overdueSummary
      ? `Identificamos ${overdueSummary.overdueInstallmentCount} ${overdueSummary.overdueInstallmentCount === 1 ? 'parcela em atraso' : 'parcelas em atraso'}, com valor total atualizado de R$ ${overdueSummary.overdueAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}.\n\n` +
        `O vencimento mais antigo foi em ${overdueSummary.oldestOverdueDate ? new Date(`${overdueSummary.oldestOverdueDate}T12:00:00`).toLocaleDateString('pt-BR') : 'data nao informada'}.\n\n`
      : `Estou entrando em contato para lembrar sobre sua parcela no valor de R$ ${installmentValue.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}, com vencimento em ${dueDate}.\n\n`;
    const phone = phoneValue.replace(/\D/g, '');
    const text = encodeURIComponent(
      `Ol\u00e1, ${customerName}. Tudo bem?\n\n` +
      `Aqui \u00e9 da GR SOLUTION.\n\n` +
      paymentReminder +
      `Caso j\u00e1 tenha realizado o pagamento, por favor envie o comprovante para darmos baixa em nosso sistema.\n\n` +
      `Qualquer d\u00favida, estou \u00e0 disposi\u00e7\u00e3o.\n\n` +
      `Atenciosamente,\n` +
      `GR SOLUTION`
    );
    whatsappWindow.location.replace(`https://wa.me/55${phone}?text=${text}`);
  };

  const openCredigrupoUrl = (value?: string) => {
    if (!value) return;
    try {
      const url = new URL(value);
      const allowedHosts = new Set(['app.zapsign.com.br', 'sandbox.app.zapsign.com.br', 'storage.supabase.co']);
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHosts.has(url.hostname.toLowerCase())) {
        showToast('Link externo bloqueado por seguranca', 'error');
        return;
      }
      window.open(url.toString(), '_blank', 'noopener,noreferrer');
    } catch {
      showToast('Link externo invalido', 'error');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
        <h2 className="text-xs font-black gold-text uppercase tracking-[0.2em]">Gestao de Contratos</h2>
        <div className="flex flex-wrap items-center gap-3 w-full lg:w-auto">
          <div className="relative flex-1 lg:w-64">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" size={14} />
            <input
              type="text"
              placeholder="BUSCAR CONTRATO..."
              className="w-full bg-[#050505] border border-zinc-900 rounded-xl py-3 pl-10 pr-4 text-[10px] text-white outline-none focus:border-[#BF953F] transition-all"
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
            />
          </div>
          <div className="flex bg-[#050505] border border-zinc-900 rounded-xl p-1 overflow-x-auto max-w-full">
            {(['ALL', 'ACTIVE', 'OVERDUE', 'COMPLETED', 'CANCELLED'] as const).map(f => (
              <button
                key={f}
                onClick={() => setStatusFilter(f)}
                className={`px-4 py-2 rounded-lg text-[8px] font-black uppercase tracking-widest transition-all whitespace-nowrap ${
                  statusFilter === f ? 'gold-gradient text-black' : 'text-zinc-500 hover:text-white'
                }`}
              >
                {f === 'ALL' ? 'Todos' : f === 'ACTIVE' ? 'Ativos' : f === 'OVERDUE' ? 'Atrasados' : f === 'COMPLETED' ? 'Concluidos' : 'Cancelados'}
              </button>
            ))}
          </div>
          {(credigrupoEnabled || loans.some((loan) => loan.formalizationType === 'BANCARIZED')) && (
            <div className="flex bg-[#050505] border border-zinc-900 rounded-xl p-1 overflow-x-auto max-w-full">
              {(['ALL', 'DIRECT', 'BANCARIZED'] as const).map((filter) => (
                <button
                  key={filter}
                  type="button"
                  onClick={() => setFormalizationFilter(filter)}
                  className={`px-3 py-2 rounded-lg text-[8px] font-black uppercase tracking-widest transition-all whitespace-nowrap ${
                    formalizationFilter === filter ? 'bg-[#BF953F]/15 text-[#F5D77B]' : 'text-zinc-600 hover:text-white'
                  }`}
                >
                  {filter === 'ALL' ? 'Todos tipos' : filter === 'DIRECT' ? 'GR Direto' : 'Bancarizados'}
                </button>
              ))}
            </div>
          )}
          <button
            onClick={openNewLoanModal}
            className="px-6 py-3 gold-gradient text-black rounded-xl font-black text-[10px] tracking-widest uppercase flex items-center gap-2 whitespace-nowrap"
          >
            <Plus size={16} /> Novo Contrato
          </button>
        </div>
      </div>

      {isLoadingCustomers && (
        <div className="bg-[#050505] border border-zinc-900 rounded-2xl px-4 py-3 flex items-center gap-3">
          <div className="h-4 w-4 rounded-full border-2 border-zinc-800 border-t-[#BF953F] animate-spin" />
          <span className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
            Carregando clientes para novos contratos...
          </span>
        </div>
      )}

      <BancarizationOperations
        enabled={credigrupoEnabled || hasCredigrupoOperations}
        refreshKey={bancarizationRefreshKey}
        isAdmin={credigrupoIsAdmin}
        isSandbox={credigrupoEnvironment === 'sandbox'}
        showToast={showToast}
        onOpenLoan={(loanId) => {
          setExpandedLoanId(loanId);
          window.setTimeout(() => document.getElementById(`loan-${loanId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
        }}
      />

      <div className="space-y-4">
        {(loansLoadStatus === 'idle' || loansLoadStatus === 'loading') && loans.length === 0 ? (
          <div role="status" aria-live="polite" className="bg-[#050505] border border-zinc-900 rounded-[2rem] p-8 flex items-center justify-center gap-3">
            <Loader2 size={16} className="animate-spin text-[#BF953F]" />
            <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">
              Carregando contratos...
            </p>
          </div>
        ) : isCompletingLoanSearch && filteredLoans.length === 0 ? (
          <div role="status" aria-live="polite" className="bg-[#050505] border border-zinc-900 rounded-[2rem] p-8 flex items-center justify-center gap-3">
            <Loader2 size={16} className="animate-spin text-[#BF953F]" />
            <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">
              Procurando contratos...
            </p>
          </div>
        ) : loansLoadStatus === 'error' && loans.length === 0 ? (
          <div role="alert" className="bg-[#050505] border border-red-500/30 rounded-[2rem] p-8 text-center">
            <p className="text-[10px] font-black text-red-500 uppercase tracking-widest">
              Nao foi possivel carregar os contratos
            </p>
          </div>
        ) : filteredLoans.length === 0 ? (
          <div className="bg-[#050505] border border-zinc-900 rounded-[2rem] p-8 text-center">
            <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">
              Nenhum contrato encontrado
            </p>
          </div>
        ) : paginatedLoans.map(loan => {
          const loanInstallments = Array.isArray(loan.installments) ? loan.installments : [];
          const isBancarized = loan.formalizationType === 'BANCARIZED' || loan.provider === 'CREDIGRUPO';
          const resolvedLoanStatus = effectiveLoanStatus(loan);
          const paidInstallmentsCount = loanInstallments.filter((inst) => normalizeInstallmentStatus(inst.status) === 'PAID').length;
          const hasFinancialHistory = hasRecordedFinancialHistory(loan);
          const totalInstallmentsCount = loanInstallmentsCount(loan);
          const totalReceivableAmount = resolveLoanTotalReceivable(loan);
          const hasRedistributedLateFee = loanInstallments.some((inst) => Number(inst.carriedLateFee || 0) > 0);
          const legacyLateFeeQuote = isAdmin && !redistributedLateFeeLoanIds.has(loan.id)
            ? buildLegacyLateFeeRedistributionQuote(loan) : null;
          const remainingBaseAmount = hasRedistributedLateFee
            ? Number(loanInstallments.reduce((sum, inst) => sum + getInstallmentBaseRemaining(inst), 0).toFixed(2))
            : totalReceivableAmount;
          const outstandingLateFee = hasRedistributedLateFee
            ? Number(loanInstallments.reduce((sum, inst) => (
                sum + getInstallmentOutstanding(inst, new Date(), dailyLateFeeRate).lateFee
              ), 0).toFixed(2))
            : 0;
          const totalRemainingLoanAmount = Number(
            loanInstallments
              .reduce((sum, inst) => sum + getRemainingInstallmentValue(inst), 0)
              .toFixed(2)
          );
          const todayIso = getLocalISODate();
          const overdueInstallments = loanInstallments.filter((inst) => (
            !!inst?.dueDate &&
            normalizeInstallmentStatus(inst.status) !== 'PAID' &&
            inst.dueDate < todayIso &&
            getRemainingInstallmentValue(inst) > 0
          ));
          const overdueLoanAmount = Number(
            overdueInstallments
              .reduce((sum, inst) => sum + getRemainingInstallmentValue(inst), 0)
              .toFixed(2)
          );
          const isOverdue = resolvedLoanStatus === 'ACTIVE' && overdueInstallments.length > 0;
          const showOverdueLoanAmount = isOverdue && overdueLoanAmount > 0;
          const showRemainingLoanAmount =
            resolvedLoanStatus === 'ACTIVE' &&
            (paidInstallmentsCount > 0 || hasRedistributedLateFee) &&
            totalRemainingLoanAmount > 0 &&
            !showOverdueLoanAmount;
          const showTotalRemainingLoanAmount =
            showOverdueLoanAmount &&
            totalRemainingLoanAmount > overdueLoanAmount + 0.009;
          const canEarlySettle =
            !isBancarized &&
            resolvedLoanStatus === 'ACTIVE' &&
            fromLegacyInterestType(loan.interestType) === 'PRICE' &&
            loanInstallments.some((inst) => getRemainingInstallmentValue(inst) > 0);
          const canInterestOnlyRenew = !isBancarized && canLoanRenewWithInterestOnly(loan);
          const canChargeLoan = resolvedLoanStatus === 'ACTIVE' && totalRemainingLoanAmount > 0;
          const isActiveDirectLoanWithoutFinancialHistory =
            resolvedLoanStatus === 'ACTIVE' &&
            ((Number(loan.version || 0) === 0 &&
              loan.lastOperationType === 'LOAN_CREATED' &&
              loan.lastOperationId === `loan-created-${loan.id}`) ||
             (Number(loan.version || 0) > 0 && loan.lastOperationType === 'CONTRACT_EDIT'));
          const isCancelledDirectLoan = resolvedLoanStatus === 'CANCELLED' &&
            Number(loan.version || 0) >= 1 && loan.lastOperationType === 'CANCELLATION' &&
            Boolean(loan.cancellationReason?.trim());
          const canDeletePristineDirectLoan = isAdmin &&
            !isBancarized &&
            (isActiveDirectLoanWithoutFinancialHistory || isCancelledDirectLoan) &&
            !loan.hasFinancialHistory &&
            Number(loan.paidAmount || 0) === 0 &&
            (!Array.isArray(loan.fiscalPaymentEntries) || loan.fiscalPaymentEntries.length === 0) &&
            (!Array.isArray(loan.renewalHistory) || loan.renewalHistory.length === 0) &&
            Number(loan.renewCount || 0) === 0 &&
            Number(loan.maxHistoricalOverdueDays || 0) === 0 &&
            !hasFinancialHistory;

          return (
            <div key={loan.id} id={`loan-${loan.id}`} className={`bg-[#050505] border rounded-[2rem] overflow-hidden transition-all ${
              isOverdue ? 'border-red-500/30 shadow-[0_0_20px_rgba(239,68,68,0.05)]' : 'border-zinc-900'
            }`}>
              <div
                onClick={() => setExpandedLoanId(expandedLoanId === loan.id ? null : loan.id)}
                className="w-full p-4 sm:p-6 flex flex-wrap items-center justify-between gap-3 sm:gap-4 hover:bg-zinc-900/30 transition-colors text-left cursor-pointer"
              >
                <div className="flex-1 min-w-[200px]">
                   <div className="flex items-center gap-2">
                     <p className="text-[10px] font-black text-white uppercase break-words">{loan.customerName}</p>
                     <span className={`text-[7px] font-black uppercase px-2 py-0.5 rounded-full ${isBancarized ? 'bg-blue-500/10 text-blue-400' : 'bg-[#BF953F]/10 text-[#F5D77B]'}`}>
                       {isBancarized
                         ? `Bancarizado • ${(loan.funding?.source || loan.fundingSource) === 'EXTERNAL' ? 'Investidor Externo' : 'Capital GR'}`
                         : 'GR'}
                     </span>
                   </div>
                  <p className="text-[9px] text-zinc-500 uppercase tracking-widest break-all">Contrato: {loan.id}</p>
                  {loan.collaboratorId && <p className="mt-1 text-[9px] text-[#F5D77B] break-words">
                    Carteira: {loan.collaboratorName || 'Colaborador'} · comissao {loan.collaboratorCommissionPercent}% dos juros recebidos
                  </p>}
                </div>
              <div className="flex-1 min-w-[160px]">
                <p className="text-[9px] font-black text-zinc-500 uppercase tracking-widest mb-1">Valor Emprestado</p>
                <p className="text-[11px] font-black text-white">R$ {(loan.amount || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</p>
                <p className="text-[8px] font-black text-[#BF953F] mt-1 uppercase tracking-widest">
                  {hasRedistributedLateFee ? 'Saldo base (sem multas)' : 'Total a pagar'}: R$ {remainingBaseAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                </p>
                {outstandingLateFee > 0 && (
                  <p className="text-[8px] font-black text-red-500 mt-1">
                    Multas em aberto: R$ {outstandingLateFee.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                  </p>
                )}
                {showOverdueLoanAmount && (
                  <p className="text-[9px] font-black text-red-500 mt-1">
                    Em atraso: R$ {overdueLoanAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                  </p>
                )}
                {showTotalRemainingLoanAmount && (
                  <p className="text-[8px] font-black text-emerald-500 mt-1">
                    {hasRedistributedLateFee ? 'Saldo total com multas' : 'Saldo total'}: R$ {totalRemainingLoanAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                  </p>
                )}
                {showRemainingLoanAmount && (
                  <p className="text-[9px] font-black text-emerald-500 mt-1">
                    {hasRedistributedLateFee ? 'Restante com multas' : 'Restante'}: R$ {totalRemainingLoanAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                  </p>
                )}
              </div>
              <div className="flex-1 min-w-[100px]">
                <p className="text-[9px] font-black text-zinc-500 uppercase tracking-widest mb-1">Parcelas</p>
                <p className="text-[11px] font-black text-white">
                  {paidInstallmentsCount} / {totalInstallmentsCount}
                </p>
              </div>
              <div className="w-full sm:w-auto flex flex-wrap items-center justify-start sm:justify-end gap-2 sm:ml-auto">
                {canEarlySettle && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      openEarlySettlementModal(loan);
                    }}
                    className="min-h-[42px] px-3 py-2 bg-emerald-500/10 text-emerald-400 rounded-xl hover:bg-emerald-500 hover:text-black transition-all text-[8px] font-black uppercase tracking-widest whitespace-nowrap"
                    title="Calcular e registrar quitacao antecipada"
                  >
                    Quitar Restante
                  </button>
                )}
                {canInterestOnlyRenew && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      openInterestOnlyRenewalModal(loan);
                    }}
                    className="min-h-[42px] px-3 py-2 bg-[#BF953F]/10 text-[#BF953F] rounded-xl hover:bg-[#BF953F] hover:text-black transition-all text-[8px] font-black uppercase tracking-widest whitespace-nowrap"
                    title="Renovar pagando apenas os juros"
                  >
                    Renovar Juros
                  </button>
                )}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleWhatsApp(loan);
                  }}
                  className={`h-[42px] w-[42px] shrink-0 rounded-xl transition-all flex items-center justify-center ${
                    canChargeLoan
                      ? 'bg-emerald-500/10 text-emerald-500 hover:bg-emerald-500 hover:text-black'
                      : 'bg-zinc-900 text-zinc-700 cursor-not-allowed'
                  }`}
                  title={canChargeLoan ? 'WhatsApp' : 'Contrato sem cobranca pendente'}
                  disabled={!canChargeLoan}
                >
                  <MessageCircle size={18} />
                </button>
                {isBancarized ? (
                  <button
                    onClick={(e) => { e.stopPropagation(); openCredigrupoUrl(loan.credigrupo?.ccbUrl); }}
                    disabled={!loan.credigrupo?.ccbUrl}
                    className="h-[42px] w-[42px] shrink-0 bg-blue-500/10 text-blue-400 rounded-xl hover:bg-blue-500 hover:text-black transition-all flex items-center justify-center disabled:bg-zinc-900 disabled:text-zinc-700 disabled:cursor-not-allowed"
                    title={loan.credigrupo?.ccbUrl ? 'Abrir CCB assinada' : 'CCB ainda indisponivel'}
                  >
                    <ExternalLink size={16} />
                  </button>
                ) : (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDownloadContract(loan);
                    }}
                    disabled={generatingContractPdfId !== null}
                    className="h-[42px] w-[42px] shrink-0 bg-[#BF953F]/10 text-[#BF953F] rounded-xl hover:bg-[#BF953F] hover:text-black transition-all flex items-center justify-center disabled:opacity-50 disabled:cursor-not-allowed"
                    title="Baixar contrato atualizado em PDF"
                    aria-label="Baixar contrato atualizado em PDF"
                  >
                    {generatingContractPdfId === loan.id ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <FileDown size={16} />
                    )}
                  </button>
                )}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    openEditLoanModal(loan);
                  }}
                  disabled={hasFinancialHistory || isBancarized}
                  className="h-[42px] w-[42px] shrink-0 bg-blue-500/10 text-blue-500 rounded-xl hover:bg-blue-500 hover:text-black transition-all flex items-center justify-center disabled:bg-zinc-900 disabled:text-zinc-700 disabled:cursor-not-allowed"
                  title={isBancarized ? 'Contrato gerenciado pela Credigrupo' : hasFinancialHistory ? 'Condicoes financeiras bloqueadas apos o primeiro pagamento' : 'Editar contrato'}
                >
                  <Pencil size={16} />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCancelLoan(loan);
                  }}
                  className={`h-[42px] w-[42px] shrink-0 rounded-xl transition-all flex items-center justify-center ${
                    resolvedLoanStatus !== 'ACTIVE' || isBancarized
                      ? 'bg-zinc-800 text-zinc-500 cursor-not-allowed'
                      : 'bg-amber-500/10 text-amber-500 hover:bg-amber-500 hover:text-black'
                  }`}
                  title={isBancarized ? 'Cancelamento gerenciado pela Credigrupo' : resolvedLoanStatus === 'COMPLETED' ? 'Contrato quitado nao pode ser cancelado' : 'Cancelar contrato'}
                  disabled={resolvedLoanStatus !== 'ACTIVE' || isBancarized}
                >
                  <Ban size={16} />
                </button>
                {isAdmin && !isBancarized && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!canDeletePristineDirectLoan) {
                        showToast('Exclusao disponivel apenas para contrato sem pagamentos ou historico financeiro.', 'error');
                        return;
                      }
                      void handleDeletePristineDirectLoan(loan);
                    }}
                    disabled={deletingLoanId !== null}
                    className={`h-[42px] w-[42px] shrink-0 rounded-xl transition-all flex items-center justify-center disabled:bg-zinc-900 disabled:text-zinc-700 disabled:cursor-not-allowed ${canDeletePristineDirectLoan ? 'bg-red-500/10 text-red-500 hover:bg-red-500 hover:text-black' : 'bg-zinc-900 text-zinc-500'}`}
                    title={canDeletePristineDirectLoan ? 'Excluir contrato direto sem recebimentos' : 'Exclusao bloqueada: contrato nao atende aos criterios de seguranca'}
                    aria-label="Excluir contrato direto sem recebimentos"
                  >
                    {deletingLoanId === loan.id ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                  </button>
                )}
                <span className={`text-[8px] font-black px-3 py-1 rounded-full uppercase ${
                  resolvedLoanStatus === 'ACTIVE' 
                    ? (isOverdue ? 'bg-red-500/10 text-red-500' : 'bg-emerald-500/10 text-emerald-500') 
                    : resolvedLoanStatus === 'COMPLETED' 
                      ? 'bg-blue-500/10 text-blue-500' 
                      : 'bg-zinc-800 text-zinc-500'
                }`}>
                  {resolvedLoanStatus === 'ACTIVE' && isOverdue ? 'Atrasado' : 
                   resolvedLoanStatus === 'ACTIVE' ? 'Ativo' : 
                   resolvedLoanStatus === 'COMPLETED' ? 'Concluido' : 'Cancelado'}
                </span>
                <Plus size={16} className={`text-[#BF953F] transition-transform ${expandedLoanId === loan.id ? 'rotate-45' : ''}`} />
              </div>
            </div>

            {expandedLoanId === loan.id && Array.isArray(loan.installments) && (
              <div className="px-6 pb-6 border-t border-zinc-900 animate-in slide-in-from-top duration-300">
                {legacyLateFeeQuote && (
                  <div className="mt-6 rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4">
                    <p className="text-[10px] font-black uppercase tracking-widest text-amber-400">Multa concentrada na primeira parcela</p>
                    <p className="mt-2 text-xs leading-relaxed text-zinc-300">
                      A multa de R$ {legacyLateFeeQuote.totalLateFee.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                      {' '}sera distribuida entre {legacyLateFeeQuote.after.length} parcelas. O saldo base e a multa somam
                      {' '}R$ {legacyLateFeeQuote.totalWithCarriedLateFee.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}.
                      {' '}Nenhum pagamento ou valor do caixa sera alterado.
                    </p>
                    <p className="mt-2 text-[11px] text-zinc-400">
                      Novas parcelas: {legacyLateFeeQuote.installmentTotals.map((value) =>
                        `R$ ${value.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`).join(' | ')}
                    </p>
                    <button
                      type="button"
                      onClick={() => { void handleRedistributeLegacyLateFee(loan, legacyLateFeeQuote); }}
                      disabled={redistributingLateFeeId !== null}
                      className="mt-4 rounded-xl border border-amber-500/40 px-4 py-3 text-[10px] font-black uppercase tracking-wider text-amber-300 disabled:opacity-50"
                    >
                      {redistributingLateFeeId === loan.id ? 'Distribuindo...' : 'Distribuir multa nas parcelas'}
                    </button>
                  </div>
                )}
                {resolvedLoanStatus === 'CANCELLED' && loan.cancellationReason && (
                  <div className="mt-6 rounded-2xl border border-amber-500/20 bg-amber-500/5 px-4 py-3">
                    <p className="text-[8px] font-black uppercase tracking-widest text-amber-500">Cancelamento auditado</p>
                    <p className="mt-1 text-[9px] text-zinc-400">
                      {loan.cancellationReason}{loan.canceledByName ? ` - ${loan.canceledByName}` : ''}
                    </p>
                  </div>
                )}
                {isBancarized && (
                  <div className="mt-6 rounded-2xl border border-blue-500/20 bg-blue-500/5 p-4">
                    <div className="flex items-center gap-2 mb-3"><ShieldCheck size={15} className="text-blue-400" /><p className="text-[8px] font-black text-blue-400 uppercase tracking-widest">Bancarizacao</p></div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-[8px]">
                      <p className="text-zinc-500">Investidor<br /><strong className="text-white">{loan.funding?.investorName || 'Nao informado'}</strong></p>
                      <p className="text-zinc-500">Capital<br /><strong className="text-white">{loan.funding?.source === 'EXTERNAL' ? 'Externo' : 'GR Solution'}</strong></p>
                      <p className="text-zinc-500">Status Credigrupo<br /><strong className="text-white">{loan.credigrupo?.status || loan.credigrupo?.externalStatus || 'funded'}</strong></p>
                      <p className="text-zinc-500">Formalizacao<br /><strong className="text-white">{formatCredigrupoFormalizationStatus(loan.credigrupo?.formalizationStatus || 'completed')}</strong></p>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {loan.credigrupo?.borrowerSignUrl && <button type="button" onClick={() => openCredigrupoUrl(loan.credigrupo?.borrowerSignUrl)} className="px-3 py-2 rounded-xl bg-blue-500/10 text-blue-400 text-[7px] font-black uppercase">Assinatura cliente</button>}
                      {loan.credigrupo?.investorSignUrl && <button type="button" onClick={() => openCredigrupoUrl(loan.credigrupo?.investorSignUrl)} className="px-3 py-2 rounded-xl bg-emerald-500/10 text-emerald-400 text-[7px] font-black uppercase">Assinatura investidor</button>}
                    </div>
                    {credigrupoIsAdmin && credigrupoEnvironment === 'sandbox' && loan.credigrupo?.operationId && (
                      <div className="mt-3 pt-3 border-t border-blue-500/10 flex items-center justify-between gap-3">
                        <div><p className="text-[7px] font-black uppercase tracking-widest text-amber-400">Ferramentas Sandbox</p><p className="text-[7px] text-zinc-600 uppercase mt-1">Consulta sem alterar valores locais</p></div>
                        <button type="button" onClick={() => {
                          void reconcileCredigrupoOperation(loan.credigrupo?.operationId || '')
                            .then(() => showToast('Operacao reconciliada com a Credigrupo', 'success'))
                            .catch((error) => showToast(error instanceof Error ? error.message : 'Falha na reconciliacao', 'error'));
                        }} className="px-3 py-2 rounded-xl border border-amber-500/20 text-amber-400 text-[7px] font-black uppercase">Consultar e reconciliar</button>
                      </div>
                    )}
                    <p className="mt-3 text-[7px] text-zinc-600 uppercase">Pagamentos e alteracoes financeiras sao sincronizados automaticamente pelos webhooks.</p>
                  </div>
                )}
                <div className="pt-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {loan.installments.map((inst, idx) => {
                    if (!inst) return null;
                    const isLocked =
                      idx > 0 &&
                      normalizeInstallmentStatus(loan.installments[idx - 1]?.status) !== 'PAID';
                    const lateFee = calculateLateFee(inst);
                    const totalWithFee = installmentAmount(inst) + lateFee;
                    const remaining = totalWithFee - installmentPaidAmount(inst);
                    const isPartialPending =
                      normalizeInstallmentStatus(inst.status) !== 'PAID' &&
                      installmentPaidAmount(inst) > 0 &&
                      remaining > 0;
                    const totalOutstandingFromCurrent = getOutstandingFromInstallmentIndex(loanInstallments, idx, true);
                    const overdueDisplayAmount = isPartialPending ? totalOutstandingFromCurrent : remaining;
                    const dueDate = inst.dueDate ? new Date(inst.dueDate + 'T12:00:00') : null;
                    
                    return (
                      <div key={idx} className={`bg-[#000000] border border-zinc-900 p-4 rounded-2xl flex flex-col gap-4 ${isLocked ? 'opacity-50' : ''} ${lateFee > 0 ? 'border-red-500/30' : ''}`}>
                        <div className="flex items-center justify-between">
                          <div>
                            <p className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">Parcela {inst.number}</p>
                            <div className="flex flex-col">
                              <p className="text-[10px] font-black text-white">R$ {installmentAmount(inst).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</p>
                              {lateFee > 0 && (
                                <p className="text-[8px] font-black text-red-500">
                                  + R$ {lateFee.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} (Multa)
                                </p>
                              )}
                            </div>
                            <p className="text-[8px] text-zinc-600 uppercase mt-1">
                              Venc: {dueDate && !isNaN(dueDate.getTime()) ? dueDate.toLocaleDateString('pt-BR') : '---'}
                            </p>
                          </div>
                          <div className="text-right">
                            <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest">Pago</p>
                            <p className={`text-[10px] font-black ${installmentPaidAmount(inst) > 0 ? 'text-emerald-500' : 'text-zinc-700'}`}>
                              R$ {installmentPaidAmount(inst).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                            </p>
                            {remaining > 0 && (
                              <div className="mt-1 pt-1 border-t border-zinc-900/50">
                                <p className="text-[7px] font-black text-red-500/70 uppercase tracking-widest">
                                  {isPartialPending ? 'Em atraso' : 'Falta'}
                                </p>
                                <p className="text-[9px] font-black text-red-500">
                                  R$ {overdueDisplayAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                                </p>
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-col gap-2">
                          {isBancarized && (
                            <BancarizedInstallmentActions
                              contractId={loan.id}
                              installment={inst}
                              isAdmin={credigrupoIsAdmin}
                              isSandbox={credigrupoEnvironment === 'sandbox'}
                              showToast={showToast}
                            />
                          )}
                          {normalizeInstallmentStatus(inst.status) !== 'PAID' && !isBancarized && (
                            <div className="flex gap-2">
                              <button
                                disabled={isLocked || !!processingPayment}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  // Direct full payment including late fee
                                  handlePayment(Math.max(remaining, 0).toFixed(2), loan.id, idx);
                                }}
                                className={`flex-1 py-2 rounded-xl text-[7px] font-black uppercase tracking-widest flex items-center justify-center gap-1 transition-all ${
                                  isLocked || !!processingPayment
                                    ? 'bg-zinc-900 text-zinc-700 cursor-not-allowed' 
                                    : 'bg-emerald-500 text-black hover:bg-emerald-400 shadow-lg shadow-emerald-500/10'
                                }`}
                                title="Pagar valor total da parcela agora (incluindo multa se houver)"
                              >
                                {processingPayment === `${loan.id}-${idx}` ? (
                                  <Loader2 size={10} className="animate-spin" />
                                ) : (
                                  <CheckCircle size={10} />
                                )}
                                {processingPayment === `${loan.id}-${idx}` ? 'Processando' : 'Quitar'}
                              </button>
                              
                              <button
                                disabled={isLocked || !!processingPayment}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const pendingCountFromCurrent = getPendingInstallmentIndexes(loanInstallments, idx).length;
                                  setPaymentModal({
                                    isOpen: true,
                                    loanId: loan.id,
                                    installmentIndex: idx,
                                    amount: Math.max(remaining, 0).toFixed(2),
                                    applyMode: 'INSTALLMENTS',
                                    redistributionStartDate: getLocalISODate(),
                                    redistributionInstallmentsCount: String(Math.max(pendingCountFromCurrent, 1)),
                                  });
                                }}
                                className={`flex-1 py-2 rounded-xl text-[7px] font-black uppercase tracking-widest flex items-center justify-center gap-1 transition-all ${
                                  isLocked || !!processingPayment
                                    ? 'bg-zinc-900 text-zinc-700 cursor-not-allowed' 
                                    : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
                                }`}
                                title="Registrar pagamento parcial ou com desconto"
                              >
                                <DollarSign size={10} /> Pagar / desconto
                              </button>
                            </div>
                          )}
                          
                          {installmentPaidAmount(inst) > 0 && !isBancarized && (
                            <button
                              disabled={!!processingPayment}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleReverseInstallment(loan, idx);
                              }}
                              className="w-full py-2 rounded-xl text-[7px] font-black uppercase tracking-widest flex items-center justify-center gap-1 border border-red-500/30 text-red-500 hover:bg-red-500/10 transition-all disabled:opacity-50"
                            >
                              <RotateCcw size={10} /> Estornar
                            </button>
                          )}
                        </div>
                        
                        {isLocked && (
                          <p className="text-[7px] text-zinc-600 uppercase text-center italic">Aguardando parcela anterior</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          );
        })}

        {filteredLoans.length > 0 && (totalPages > 1 || hasMoreLoans) && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-[#050505] border border-zinc-900 rounded-2xl px-4 py-3">
            <p className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
              Pagina {currentPageSafe} de {totalPages}  •  {filteredLoans.length} de {totalLoans ?? filteredLoans.length} contratos
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCurrentPage((previous) => Math.max(previous - 1, 1))}
                disabled={currentPageSafe === 1}
                className="px-4 py-2 bg-zinc-900 text-zinc-400 rounded-xl text-[9px] font-black uppercase tracking-widest disabled:opacity-40 disabled:cursor-not-allowed hover:bg-zinc-800"
              >
                Anterior
              </button>
              <button
                type="button"
                onClick={() => setCurrentPage((previous) => Math.min(previous + 1, totalPages))}
                disabled={currentPageSafe === totalPages}
                className="px-4 py-2 bg-zinc-900 text-zinc-400 rounded-xl text-[9px] font-black uppercase tracking-widest disabled:opacity-40 disabled:cursor-not-allowed hover:bg-zinc-800"
              >
                Proxima
              </button>
            </div>
            {hasMoreLoans && onLoadMoreLoans && (
              <button
                type="button"
                onClick={onLoadMoreLoans}
                disabled={isLoadingMoreLoans}
                className="px-4 py-2 border border-[#BF953F]/30 text-[#BF953F] rounded-xl text-[9px] font-black uppercase tracking-widest hover:bg-[#BF953F]/10 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
              >
                {isLoadingMoreLoans && <Loader2 size={12} className="animate-spin" />}
                {isLoadingMoreLoans ? 'Carregando...' : 'Carregar mais'}
              </button>
            )}
          </div>
        )}
      </div>

      {/* MODAL DE RENOVACAO POR JUROS */}
      {renewalModal?.isOpen && (
        <div className="fixed inset-0 z-[300] flex items-start sm:items-center justify-center p-3 sm:p-4 bg-[#000000]/90 backdrop-blur-md overflow-y-auto">
          <div className="bg-[#050505] border border-zinc-900 w-full max-w-xl rounded-[2rem] sm:rounded-[2.5rem] p-5 sm:p-8 relative shadow-2xl max-h-[calc(100vh-1.5rem)] sm:max-h-[calc(100vh-2rem)] overflow-y-auto">
            <button
              onClick={closeInterestOnlyRenewalModal}
              className="absolute top-4 right-4 sm:top-6 sm:right-6 text-zinc-500 hover:text-white disabled:opacity-50"
              disabled={processingRenewal === renewalModal.loanId}
            >
              <XCircle size={22} />
            </button>

            <div className="flex items-start sm:items-center gap-3 mb-5 sm:mb-6 pr-10 sm:pr-12">
              <div className="p-3 bg-[#BF953F]/10 rounded-2xl shrink-0">
                <Percent size={24} className="text-[#BF953F]" />
              </div>
              <div className="min-w-0">
                <h2 className="text-[11px] sm:text-sm font-black text-white uppercase tracking-[0.22em] leading-snug">
                  Renovar Pagando Apenas Juros
                </h2>
                <p className="text-[9px] text-zinc-500 uppercase tracking-[0.18em] mt-1 leading-relaxed">
                  Principal permanece em aberto
                </p>
              </div>
            </div>

            {(() => {
              const loan = loans.find((item) => item.id === renewalModal.loanId);
              if (!loan) {
                return (
                  <div className="rounded-2xl border border-red-500/30 bg-red-500/5 px-4 py-3 text-[10px] font-black uppercase tracking-widest text-red-400">
                    Contrato nao encontrado para renovacao.
                  </div>
                );
              }

              return (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="bg-[#000000] border border-zinc-900 rounded-2xl p-4">
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Cliente</p>
                      <p className="text-[11px] sm:text-xs font-black text-white break-words leading-relaxed">{loan.customerName}</p>
                    </div>
                    <div className="bg-[#000000] border border-zinc-900 rounded-2xl p-4">
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Contrato</p>
                      <p className="text-[11px] sm:text-xs font-black text-white break-all leading-relaxed">{loan.id}</p>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="bg-[#000000] border border-zinc-900 rounded-2xl p-4">
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Principal Atual</p>
                      <p className="text-[11px] font-black text-white">
                        R$ {renewalModal.principalAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                      </p>
                    </div>
                    <div className="bg-[#000000] border border-zinc-900 rounded-2xl p-4">
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Taxa de Juros</p>
                      <p className="text-[11px] font-black text-white">{Number(loan.interestRate || 0).toFixed(2)}%</p>
                    </div>
                    <div className="bg-[#000000] border border-zinc-900 rounded-2xl p-4">
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Tipo de Juros</p>
                      <p className="text-[11px] font-black text-white">{String(loan.interestType || 'SIMPLES')}</p>
                    </div>
                  </div>

                  <div className="bg-[#000000] border border-[#BF953F]/20 rounded-2xl p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Juros da Renovacao</p>
                      <p className="text-[8px] text-zinc-600 uppercase tracking-widest leading-relaxed">
                        Sem amortizacao do principal
                      </p>
                    </div>
                    <p className="text-base sm:text-lg font-black text-[#BF953F] break-words">
                      R$ {renewalModal.interestAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                    </p>
                  </div>

                  {renewalModal.lateFeeAmount > 0 && (
                    <button
                      type="button"
                      aria-pressed={renewalModal.payLateFee}
                      onClick={() =>
                        setRenewalModal((previous) =>
                          previous
                            ? {
                                ...previous,
                                payLateFee: !previous.payLateFee,
                              }
                            : previous,
                        )
                      }
                      disabled={processingRenewal === renewalModal.loanId}
                      className={`w-full rounded-2xl border p-4 flex items-center justify-between gap-4 text-left transition-colors disabled:opacity-60 ${
                        renewalModal.payLateFee
                          ? 'bg-red-500/10 border-red-500/40'
                          : 'bg-[#000000] border-zinc-800'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-6 h-6 rounded-lg border flex items-center justify-center shrink-0 ${
                            renewalModal.payLateFee
                              ? 'bg-red-500 border-red-400 text-black'
                              : 'border-zinc-700 text-transparent'
                          }`}
                        >
                          <CheckCircle size={15} />
                        </div>
                        <div className="min-w-0">
                          <p className="text-[9px] font-black text-white uppercase tracking-widest">
                            Pagar multa junto
                          </p>
                          <p className="text-[8px] text-zinc-500 uppercase tracking-widest mt-1 leading-relaxed">
                            {renewalModal.payLateFee
                              ? 'A multa sera quitada nesta renovacao'
                              : 'A multa permanecera separada e em aberto'}
                          </p>
                        </div>
                      </div>
                      <p className="text-sm font-black text-red-400 shrink-0">
                        R$ {renewalModal.lateFeeAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                      </p>
                    </button>
                  )}

                  <div className="bg-[#000000] border border-emerald-500/30 rounded-2xl p-4 flex items-center justify-between gap-4">
                    <p className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
                      Total a pagar agora
                    </p>
                    <p className="text-lg font-black text-emerald-400">
                      R$ {roundMoney(
                        renewalModal.interestAmount +
                        (renewalModal.payLateFee ? renewalModal.lateFeeAmount : 0),
                      ).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-2">
                      <label className="text-[8px] font-black text-zinc-500 uppercase tracking-widest ml-1">
                        Vencimento Atual
                      </label>
                      <input
                        type="date"
                        className="w-full min-h-[52px] bg-[#000000] border border-zinc-800 rounded-2xl px-4 py-3 text-white outline-none text-xs"
                        value={renewalModal.previousDueDate}
                        disabled
                      />
                    </div>
                    <div className="space-y-2">
                      <label className="text-[8px] font-black text-zinc-500 uppercase tracking-widest ml-1">
                        Novo Vencimento (mes seguinte)
                      </label>
                      <input
                        type="date"
                        className="w-full min-h-[52px] bg-[#000000] border border-zinc-800 rounded-2xl px-4 py-3 text-white outline-none focus:border-[#BF953F] text-xs"
                        value={renewalModal.newDueDate}
                        onChange={(event) =>
                          setRenewalModal((previous) =>
                            previous
                              ? {
                                  ...previous,
                                  newDueDate: event.target.value,
                                }
                              : previous,
                          )
                        }
                        disabled={processingRenewal === renewalModal.loanId}
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label className="text-[8px] font-black text-zinc-500 uppercase tracking-widest ml-1">
                      Observacao (opcional)
                    </label>
                    <textarea
                      className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs min-h-[110px] resize-none"
                      value={renewalModal.notes}
                      onChange={(event) =>
                        setRenewalModal((previous) =>
                          previous
                            ? {
                                ...previous,
                                notes: event.target.value,
                              }
                            : previous,
                        )
                      }
                      disabled={processingRenewal === renewalModal.loanId}
                      placeholder="Motivo ou observacao adicional"
                    />
                  </div>

                  <div className="flex flex-col-reverse sm:flex-row gap-3 pt-2">
                    <button
                      onClick={closeInterestOnlyRenewalModal}
                      disabled={processingRenewal === renewalModal.loanId}
                      className="w-full sm:flex-1 min-h-[52px] py-4 bg-zinc-900 text-zinc-500 rounded-2xl font-black uppercase text-[10px] tracking-widest hover:bg-zinc-800 transition-all disabled:opacity-50"
                    >
                      Cancelar
                    </button>
                    <button
                      onClick={handleConfirmInterestOnlyRenewal}
                      disabled={processingRenewal === renewalModal.loanId}
                      className="w-full sm:flex-1 min-h-[52px] py-4 gold-gradient text-black rounded-2xl font-black uppercase text-[10px] tracking-widest hover:opacity-90 transition-all disabled:opacity-70 flex items-center justify-center gap-2"
                    >
                      {processingRenewal === renewalModal.loanId ? (
                        <>
                          <Loader2 size={12} className="animate-spin" /> Processando
                        </>
                      ) : (
                        'Confirmar Renovacao'
                      )}
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* MODAL DE PAGAMENTO */}
      {paymentModal?.isOpen && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center p-4 bg-[#000000]/90 backdrop-blur-md">
          <div className="bg-[#050505] border border-zinc-900 w-full max-w-sm max-h-[90dvh] overflow-y-auto rounded-[2.5rem] p-8 relative shadow-2xl">
            <button onClick={() => setPaymentModal(null)} className="absolute top-6 right-6 text-zinc-500 hover:text-white">
              <XCircle size={24} />
            </button>
            
            <div className="flex items-center gap-3 mb-6">
              <div className="p-3 bg-emerald-500/10 rounded-2xl">
                <DollarSign size={24} className="text-emerald-500" />
              </div>
              <div>
                <h2 className="text-sm font-black text-white uppercase tracking-widest">Registrar Pagamento</h2>
                <p className="text-[9px] text-zinc-500 uppercase tracking-widest mt-1">Informe o valor recebido</p>
              </div>
            </div>

            <div className="space-y-6">
              <div className="space-y-2">
                <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Valor recebido</label>
                <div className="relative">
                  <span className="absolute left-4 top-1/2 -translate-y-1/2 text-zinc-500 font-black text-xs">R$</span>
                  <input
                    autoFocus
                    type="text"
                    inputMode="decimal"
                    placeholder="0,00"
                    className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 pl-10 text-white outline-none focus:border-emerald-500 text-sm font-black"
                    value={paymentModal.amount}
                    onChange={e => setPaymentModal({ ...paymentModal, amount: e.target.value.replace(/[^\d,.-]/g, '') })}
                  />
                </div>
                <p className="text-[8px] text-zinc-600 uppercase italic ml-1">
                  * Valores maiores que a parcela podem ser distribuidos em outras parcelas.
                </p>
                <p className="text-[8px] text-red-500/80 uppercase ml-1">
                  Valor em atraso (total faltante): R$ {paymentModalOutstandingTotal.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                </p>
              </div>

              {paymentModalLoan && paymentModalLoan.formalizationType !== 'BANCARIZED' && paymentModalLoan.provider !== 'CREDIGRUPO' && (
                <div className="space-y-2">
                  <label htmlFor="payment-discount" className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Desconto concedido (opcional)</label>
                  <input id="payment-discount" type="text" inputMode="decimal" placeholder="0,00"
                    className="w-full bg-black border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-amber-400 text-sm font-black"
                    value={paymentModal.discount || ''}
                    onChange={event => setPaymentModal({ ...paymentModal, discount: event.target.value.replace(/[^\d,.-]/g, '') })} />
                  <p className="text-[9px] text-zinc-400">Nao entra no caixa. Abate principal e juros; multas continuam devidas. Para quitar uma parcela, informe o valor recebido e a diferenca como desconto.</p>
                </div>
              )}
              <div className="space-y-2">
                <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Forma de Abatimento</label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setPaymentModal({ ...paymentModal, applyMode: 'INSTALLMENTS' })}
                    className={`py-3 rounded-xl text-[8px] font-black uppercase tracking-widest border transition-all ${
                      paymentModal.applyMode === 'INSTALLMENTS'
                        ? 'bg-emerald-500 text-black border-emerald-400'
                        : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:border-zinc-700'
                    }`}
                  >
                    Em Parcelas
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaymentModal({ ...paymentModal, applyMode: 'TOTAL_BALANCE' })}
                    className={`py-3 rounded-xl text-[8px] font-black uppercase tracking-widest border transition-all ${
                      paymentModal.applyMode === 'TOTAL_BALANCE'
                        ? 'bg-[#BF953F] text-black border-[#BF953F]'
                        : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:border-zinc-700'
                    }`}
                  >
                    No Saldo Total
                  </button>
                  {!paymentModalLoan?.collaboratorId && <button
                    type="button"
                    onClick={() => {
                      const pendingCountFromCurrent = paymentModalLoan
                        ? getPendingInstallmentIndexes(
                            Array.isArray(paymentModalLoan.installments) ? paymentModalLoan.installments : [],
                            paymentModal.installmentIndex,
                          ).length
                        : 0;
                      setPaymentModal({
                        ...paymentModal,
                        applyMode: 'REDISTRIBUTE_BALANCE',
                        redistributionStartDate: paymentModal.redistributionStartDate || getLocalISODate(),
                        redistributionInstallmentsCount:
                          paymentModal.redistributionInstallmentsCount || String(Math.max(pendingCountFromCurrent, 1)),
                      });
                    }}
                    className={`py-3 rounded-xl text-[8px] font-black uppercase tracking-widest border transition-all ${
                      paymentModal.applyMode === 'REDISTRIBUTE_BALANCE'
                        ? 'bg-blue-500 text-black border-blue-400'
                      : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:border-zinc-700'
                    }`}
                  >
                    Redividir
                  </button>}
                </div>
                {paymentModal.applyMode === 'REDISTRIBUTE_BALANCE' && (
                  <div className="space-y-2 pt-1">
                    <label className="text-[8px] font-black text-zinc-500 uppercase tracking-widest ml-1">
                      Início da nova cobrança
                    </label>
                    <input
                      type="date"
                      className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-blue-400 text-xs"
                      value={paymentModal.redistributionStartDate}
                      min={getLocalISODate()}
                      onChange={(event) =>
                        setPaymentModal({
                          ...paymentModal,
                          redistributionStartDate: event.target.value,
                        })
                      }
                    />
                    <label className="text-[8px] font-black text-zinc-500 uppercase tracking-widest ml-1 pt-1 block">
                      Novo número de parcelas
                    </label>
                    <input
                      type="number"
                      min={1}
                      step={1}
                      className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-blue-400 text-xs"
                      value={paymentModal.redistributionInstallmentsCount}
                      onChange={(event) =>
                        setPaymentModal({
                          ...paymentModal,
                          redistributionInstallmentsCount: event.target.value.replace(/[^\d]/g, ''),
                        })
                      }
                    />
                  </div>
                )}
                <p className="text-[8px] text-zinc-600 uppercase italic ml-1">
                  {paymentModal.applyMode === 'TOTAL_BALANCE'
                    ? '* Abate do fim para o inicio das parcelas pendentes.'
                    : paymentModal.applyMode === 'REDISTRIBUTE_BALANCE'
                      ? '* Abate, soma saldo+multas, redefine quantidade de parcelas e novos vencimentos.'
                      : '* Abate em sequencia: parcela atual e, se sobrar, parcelas seguintes.'}
                </p>
              </div>

              <div className="flex gap-3">
                <button
                  disabled={!!processingPayment}
                  onClick={() => setPaymentModal(null)}
                  className="flex-1 py-4 bg-zinc-900 text-zinc-500 rounded-2xl font-black uppercase text-[10px] tracking-widest hover:bg-zinc-800 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Cancelar
                </button>
                <button
                  disabled={!!processingPayment}
                  onClick={handlePayment}
                  className="flex-1 py-4 bg-emerald-500 text-black rounded-2xl font-black uppercase text-[10px] tracking-widest hover:bg-emerald-400 transition-all shadow-lg shadow-emerald-500/20 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {processingPayment ? 'Processando...' : 'Confirmar'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DE QUITACAO ANTECIPADA */}
      {settlementModal && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center p-4 bg-[#000000]/90 backdrop-blur-md">
          <div className="bg-[#050505] border border-zinc-900 w-full max-w-md rounded-[2.5rem] p-8 relative shadow-2xl">
            <button
              onClick={() => setSettlementModal(null)}
              className="absolute top-6 right-6 text-zinc-500 hover:text-white"
              disabled={processingPayment === `${settlementModal.loanId}-early`}
            >
              <XCircle size={24} />
            </button>

            <div className="flex items-center gap-3 mb-6">
              <div className="p-3 bg-emerald-500/10 rounded-2xl">
                <Calculator size={24} className="text-emerald-500" />
              </div>
              <div>
                <h2 className="text-sm font-black text-white uppercase tracking-widest">Quitacao Antecipada</h2>
                <p className="text-[9px] text-zinc-500 uppercase tracking-widest mt-1">Calculo de desconto para contrato PRICE</p>
              </div>
            </div>

            <div className="space-y-3">
              <div className="bg-[#000000] border border-zinc-900 rounded-2xl p-4 flex items-center justify-between">
                <span className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">Saldo em aberto</span>
                <span className="text-sm font-black text-white">
                  R$ {settlementModal.totalOutstanding.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                </span>
              </div>

              <div className="bg-[#000000] border border-emerald-500/20 rounded-2xl p-4 flex items-center justify-between">
                <span className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">Desconto calculado</span>
                <span className="text-sm font-black text-emerald-500">
                  R$ {settlementModal.discount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                </span>
              </div>

              <div className="bg-[#000000] border border-[#BF953F]/30 rounded-2xl p-4 flex items-center justify-between">
                <span className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">Total para quitar hoje</span>
                <span className="text-lg font-black text-[#BF953F]">
                  R$ {settlementModal.payoffAmount.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                </span>
              </div>
            </div>

            <p className="mt-4 text-[8px] text-zinc-600 uppercase tracking-widest">
              O valor considera desconto de juros futuros nas parcelas pendentes.
            </p>

            <div className="mt-6 flex gap-3">
              <button
                onClick={() => setSettlementModal(null)}
                disabled={processingPayment === `${settlementModal.loanId}-early`}
                className="flex-1 py-4 bg-zinc-900 text-zinc-500 rounded-2xl font-black uppercase text-[10px] tracking-widest hover:bg-zinc-800 transition-all disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                onClick={handleConfirmEarlySettlement}
                disabled={processingPayment === `${settlementModal.loanId}-early`}
                className="flex-1 py-4 bg-emerald-500 text-black rounded-2xl font-black uppercase text-[10px] tracking-widest hover:bg-emerald-400 transition-all shadow-lg shadow-emerald-500/20 disabled:opacity-70 flex items-center justify-center gap-2"
              >
                {processingPayment === `${settlementModal.loanId}-early` ? (
                  <>
                    <Loader2 size={12} className="animate-spin" /> Processando
                  </>
                ) : (
                  'Confirmar Quitacao'
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {isModalOpen && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center p-3 sm:p-4 bg-[#000000]/80 backdrop-blur-sm overflow-y-auto">
          <div className="bg-[#050505] border border-zinc-900 w-full max-w-lg rounded-[2.5rem] p-5 sm:p-8 relative max-h-[92dvh] overflow-y-auto">
            <button
              onClick={() => {
                setIsModalOpen(false);
                resetLoanForm();
              }}
              className="absolute top-6 right-6 text-zinc-500 hover:text-white"
            >
              <Plus className="rotate-45" size={24} />
            </button>
            <h2 className="text-xl font-black gold-text uppercase tracking-tighter mb-8">{editingLoanId ? 'Editar Contrato' : 'Novo Emprestimo'}</h2>
            <form onSubmit={handleSubmit} className="space-y-4">
              {!editingLoanId && (
                <div className="space-y-1">
                  <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Forma de formalizacao</label>
                  <select
                    value={formData.formalizationType}
                    onChange={(event) => {
                      const formalizationType = event.target.value as 'DIRECT' | 'BANCARIZED';
                      setFormData((current) => ({
                        ...current,
                        formalizationType,
                        interestType: formalizationType === 'BANCARIZED' && current.interestType === 'SPLIT' ? 'SIMPLE' : current.interestType,
                        frequency: formalizationType === 'BANCARIZED' && !['MONTHLY', 'WEEKLY'].includes(current.frequency) ? 'MONTHLY' : current.frequency,
                      }));
                      const selectedCustomer = customers.find((item) => item.id === formData.customerId);
                      setBancarizationDraft(createDefaultBancarizationDraft(selectedCustomer));
                    }}
                    className="w-full bg-black border border-[#BF953F]/30 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs appearance-none"
                  >
                    <option value="DIRECT">GR SOLUTION - CONTRATO PROPRIO</option>
                    <option value="BANCARIZED" disabled={!credigrupoEnabled}>
                      CREDIGRUPO - BANCARIZADO{!credigrupoStatusLoaded ? ' (VERIFICANDO...)' : !credigrupoEnabled ? ' (INDISPONIVEL)' : ''}
                    </option>
                  </select>
                  {!credigrupoStatusLoaded && (
                    <p className="px-1 text-[8px] font-bold uppercase tracking-wider text-zinc-600">Verificando integracao Credigrupo...</p>
                  )}
                  {credigrupoStatusLoaded && !credigrupoEnabled && (
                    <p className="px-1 text-[8px] font-bold uppercase tracking-wider text-amber-500">{credigrupoStatusMessage}</p>
                  )}
                </div>
              )}
              <div className="space-y-1">
                <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Cliente</label>
                <select
                  required
                  disabled={Boolean(editingLoanId)}
                  className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs appearance-none"
                  value={formData.customerId}
                  onChange={e => {
                    const customerId = e.target.value;
                    const selectedCustomer = customers.find((item) => item.id === customerId);
                    setFormData({ ...formData, customerId, collaboratorId: selectedCustomer?.collaboratorId || '', collaboratorCommissionPercent: '' });
                    setBancarizationDraft(createDefaultBancarizationDraft(selectedCustomer));
                  }}
                >
                  <option value="">
                    {isLoadingCustomers ? 'CARREGANDO CLIENTES...' : 'SELECIONE O CLIENTE'}
                  </option>
                  {customers.map(c => <option key={c.id} value={c.id}>{c.name.toUpperCase()}</option>)}
                </select>
              </div>
              {formData.formalizationType === 'DIRECT' && (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="ml-1 text-[9px] font-black uppercase tracking-widest text-zinc-500">Carteira do colaborador</span>
                    <select className="w-full rounded-2xl border border-zinc-800 bg-black p-4 text-xs text-white"
                      value={formData.collaboratorId}
                      disabled={Boolean(customers.find((item) => item.id === formData.customerId)?.collaboratorId) || Boolean(editingLoanId)}
                      onChange={(event) => setFormData({ ...formData, collaboratorId: event.target.value, collaboratorCommissionPercent: '' })}>
                      <option value="">SEM COLABORADOR</option>
                      {collaborators.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                  </label>
                  {formData.collaboratorId && (
                    <label className="space-y-1">
                      <span className="ml-1 text-[9px] font-black uppercase tracking-widest text-zinc-500">Comissao sobre juros (%)</span>
                      <input className="w-full rounded-2xl border border-zinc-800 bg-black p-4 text-xs text-white"
                        type="number" min="0.01" max="99.99" step="0.01" required
                        disabled={Boolean(editingLoanId)} value={formData.collaboratorCommissionPercent}
                        onChange={(event) => setFormData({ ...formData, collaboratorCommissionPercent: event.target.value })} />
                    </label>
                  )}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Tipo de Juros</label>
                  <select
                    className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs appearance-none"
                    value={formData.interestType}
                    onChange={e => {
                      const nextInterestType = e.target.value as 'SIMPLE' | 'PRICE' | 'SPLIT';
                      setFormData({
                        ...formData,
                        interestType: nextInterestType,
                        frequency: nextInterestType === 'SPLIT' ? 'MONTHLY' : formData.frequency
                      });
                    }}
                  >
                    <option value="SIMPLE">JUROS SIMPLES (TOTAL)</option>
                    <option value="PRICE">TABELA PRICE (MENSAL)</option>
                    {formData.formalizationType === 'DIRECT' && <option value="SPLIT">JUROS DIVIDIDOS (PAGO + ACUMULADO)</option>}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Frequencia</label>
                  <select
                    className={`w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs appearance-none ${formData.interestType === 'SPLIT' ? 'opacity-60 cursor-not-allowed' : ''}`}
                    value={formData.frequency}
                    onChange={e => setFormData({ ...formData, frequency: e.target.value as 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' })}
                    disabled={formData.interestType === 'SPLIT'}
                  >
                    {formData.formalizationType === 'DIRECT' && <option value="DAILY">DIARIO</option>}
                    <option value="WEEKLY">SEMANAL</option>
                    {formData.formalizationType === 'DIRECT' && <option value="BIWEEKLY">QUINZENAL</option>}
                    <option value="MONTHLY">MENSAL</option>
                  </select>
                  {formData.interestType === 'SPLIT' && (
                    <p className="text-[8px] text-zinc-600 uppercase mt-1">No contrato dividido, a frequencia e mensal.</p>
                  )}
                </div>
              </div>
              {formData.formalizationType === 'DIRECT' && formData.interestType !== 'SPLIT' && formData.frequency === 'DAILY' && (
                <fieldset className="rounded-2xl border border-zinc-800 bg-zinc-950/40 p-4">
                  <legend className="px-1 text-[9px] font-black text-zinc-500 uppercase tracking-widest">Dias de cobranca</legend>
                  <p className="mb-3 text-[10px] text-zinc-400">Selecione os dias em que cada parcela diaria podera vencer.</p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {[
                      { value: 0, label: 'DOM' }, { value: 1, label: 'SEG' }, { value: 2, label: 'TER' },
                      { value: 3, label: 'QUA' }, { value: 4, label: 'QUI' }, { value: 5, label: 'SEX' }, { value: 6, label: 'SAB' },
                    ].map((day) => {
                      const selected = formData.dailyChargeDays.includes(day.value);
                      return (
                        <label key={day.value} className={`flex cursor-pointer items-center justify-between rounded-xl border px-3 py-2 text-[10px] font-black tracking-wider ${selected ? 'border-[#BF953F] bg-[#BF953F]/15 text-[#E5C46A]' : 'border-zinc-800 text-zinc-500'}`}>
                          <span>{day.label}</span>
                          <input
                            type="checkbox"
                            className="accent-[#BF953F]"
                            checked={selected}
                            onChange={() => setFormData((current) => ({
                              ...current,
                              dailyChargeDays: selected
                                ? current.dailyChargeDays.filter((value) => value !== day.value)
                                : [...current.dailyChargeDays, day.value].sort((a, b) => a - b),
                            }))}
                          />
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Valor</label>
                  <input
                    type="number" placeholder="0.00" required
                    disabled={Boolean(editingLoanId)}
                    className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs disabled:opacity-50 disabled:cursor-not-allowed"
                    value={formData.amount}
                    onChange={e => setFormData({ ...formData, amount: e.target.value })}
                  />
                  {editingLoanId && (
                    <p className="text-[8px] text-zinc-600 uppercase mt-1">O principal e imutavel para preservar o caixa.</p>
                  )}
                </div>
                <div className="space-y-1">
                  <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">
                    {formData.interestType === 'SPLIT' ? 'Juros Total Mensal (%)' : 'Taxa (%)'}
                  </label>
                  <input
                    type="number" placeholder="0" required
                    className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs"
                    value={formData.interestRate}
                    onChange={e => setFormData({ ...formData, interestRate: e.target.value })}
                  />
                </div>
              </div>
              {formData.interestType === 'SPLIT' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">% Pago Mensal</label>
                    <input
                      type="number"
                      placeholder="0"
                      required
                      className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs"
                      value={formData.monthlyPaidInterestRate}
                      onChange={e => setFormData({ ...formData, monthlyPaidInterestRate: e.target.value })}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">% Acumulado para Final</label>
                    <input
                      type="number"
                      placeholder="0"
                      required
                      className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs"
                      value={formData.monthlyAccruedInterestRate}
                      onChange={e => setFormData({ ...formData, monthlyAccruedInterestRate: e.target.value })}
                    />
                  </div>
                  <div className="sm:col-span-2 rounded-2xl border border-zinc-800 bg-[#000000]/60 px-4 py-3">
                    <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest">
                      Soma configurada: {(Number(formData.monthlyPaidInterestRate || 0) + Number(formData.monthlyAccruedInterestRate || 0)).toFixed(2)}%
                    </p>
                    <p className="text-[8px] text-zinc-600 uppercase mt-1">
                      Regra: % pago mensal + % acumulado = juros total mensal.
                    </p>
                  </div>
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Parcelas</label>
                  <input
                    type="number" placeholder="1" required
                    className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs"
                    value={formData.installmentsCount}
                    onChange={e => setFormData({ ...formData, installmentsCount: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[9px] font-black text-zinc-500 uppercase tracking-widest ml-1">Data Inicio</label>
                  <input
                    type="date" required
                    className="w-full bg-[#000000] border border-zinc-800 rounded-2xl p-4 text-white outline-none focus:border-[#BF953F] text-xs"
                    value={formData.startDate}
                    onChange={e => setFormData({ ...formData, startDate: e.target.value })}
                  />
                </div>
              </div>

              {/* RESUMO DO CALCULO */}
              {formData.formalizationType === 'DIRECT' && formData.amount && formData.installmentsCount && (
                <div className="space-y-3 p-6 bg-zinc-900/50 border border-zinc-800 rounded-2xl">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Valor da Parcela</p>
                      <p className="text-sm font-black text-white">
                        R$ {(calculateInstallments()[0]?.amount || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                      </p>
                      {formData.interestType === 'SPLIT' && (
                        <p className="text-[8px] text-zinc-500 mt-2 uppercase">
                          Parcela Final: R$ {(calculateInstallments()[Math.max(calculateInstallments().length - 1, 0)]?.amount || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                        </p>
                      )}
                    </div>
                    <div className="text-right">
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Total de Juros</p>
                      <p className="text-sm font-black text-[#BF953F]">
                        R$ {(calculateInstallments().reduce((acc, curr) => acc + installmentAmount(curr), 0) - Number(formData.amount)).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                      </p>
                    </div>
                  </div>
                  <div className="pt-3 border-t border-zinc-800">
                    <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Total a Pagar</p>
                    <p className="text-lg font-black text-emerald-500">
                      R$ {calculateInstallments().reduce((acc, curr) => acc + installmentAmount(curr), 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                    </p>
                  </div>
                </div>
              )}

              {formData.formalizationType === 'BANCARIZED' && (
                <BancarizationFields
                  customer={customers.find((item) => item.id === formData.customerId)}
                  terms={{
                    amount: formData.amount,
                    installments: formData.installmentsCount,
                    interestRate: formData.interestRate,
                    firstPaymentDate: formData.startDate,
                    frequency: formData.frequency,
                    interestType: formData.interestType,
                  }}
                  value={bancarizationDraft}
                  onChange={setBancarizationDraft}
                  showToast={showToast}
                  environment={credigrupoEnvironment}
                  isAdmin={credigrupoIsAdmin}
                />
              )}

              <button disabled={creatingDirect || creatingBancarized || (formData.formalizationType === 'BANCARIZED' && !bancarizationDraft.simulation)} className="w-full py-5 gold-gradient text-black rounded-2xl font-black uppercase text-[10px] tracking-widest mt-4 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2">
                {(creatingDirect || creatingBancarized) && <Loader2 size={13} className="animate-spin" />}
                {editingLoanId ? 'Salvar Alteracoes' : formData.formalizationType === 'BANCARIZED' ? 'Confirmar Bancarizacao' : 'Efetivar Contrato'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default LoanSection;












