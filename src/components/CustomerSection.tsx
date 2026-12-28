import React, { useState } from 'react';
import { ArrowLeft, Plus, Search, User, UserPlus, Trash2, Edit2, Camera, FileText, X, Paperclip, Star, AlertTriangle } from 'lucide-react';
import { getDownloadURL, ref, uploadBytes, type FirebaseStorage } from 'firebase/storage';
import { FirebaseError } from 'firebase/app';
import { Customer, Loan, CashMovement, CustomerDocument, type DataLoadStatus } from '../types';
import { calculateCollaboratorPortfolio } from '../utils/collaboratorPortfolio';
import {
  effectiveLoanStatus,
  loanInstallmentsCount,
  normalizeInstallmentStatus,
} from '../utils/loanCompat';
import { calculateCustomerFinancialSummary } from '../utils/customerFinancialSummary';
import { normalizeSearchText } from '../utils/search';
import { assertCustomerAttachmentSize } from '../utils/customerAttachmentSize';
import { auth } from '../firebase';
import { storage, storageAppspotFallback, storageFirebasestorageFallback } from '../firebaseStorage';

interface CustomerSectionProps {
  customers: Customer[];
  collaborators?: Customer[];
  mode?: 'CUSTOMER' | 'COLLABORATOR';
  cashMovements?: CashMovement[];
  loans: Loan[];
  isLoadingCustomers?: boolean;
  customersLoadStatus?: DataLoadStatus;
  totalCustomers?: number;
  hasMoreCustomers?: boolean;
  isLoadingMoreCustomers?: boolean;
  onLoadMoreCustomers?: () => Promise<void> | void;
  onLoadAllCustomers?: () => Promise<void> | void;
  dailyLateFeeRate?: number;
  canManageCollaborators?: boolean;
  onAddCustomer: (c: Customer) => Promise<void> | void;
  onUpdateCustomer: (c: Customer) => Promise<void> | void;
  onDeleteCustomer: (id: string) => Promise<void> | void;
}

const customerInputClass = 'w-full rounded-xl border border-zinc-800 bg-black px-4 py-3 text-[10px] text-white outline-none transition-colors placeholder:text-zinc-700 focus:border-[#BF953F]';
const customerLabelClass = 'mb-1.5 block text-[8px] font-black uppercase tracking-[0.18em] text-zinc-500';

const addressFields = [
  'addressStreet',
  'addressNumber',
  'addressNeighborhood',
  'addressCity',
  'addressState',
  'addressZipCode',
] as const;

const buildAddress = (customer: Partial<Customer>) => {
  const street = String(customer.addressStreet || '').trim();
  const number = String(customer.addressNumber || '').trim();
  const neighborhood = String(customer.addressNeighborhood || '').trim();
  const city = String(customer.addressCity || '').trim();
  const state = String(customer.addressState || '').trim().toUpperCase();
  const zipCode = String(customer.addressZipCode || '').replace(/\D/g, '');

  const firstLine = [street, number].filter(Boolean).join(', ');
  const cityAndState = [city, state].filter(Boolean).join('/');
  const secondLine = [neighborhood, cityAndState].filter(Boolean).join(', ');
  const formattedZipCode = zipCode.length === 8 ? `${zipCode.slice(0, 5)}-${zipCode.slice(5)}` : zipCode;

  return [firstLine, secondLine, formattedZipCode ? `CEP ${formattedZipCode}` : '']
    .filter(Boolean)
    .join(' - ');
};

const CustomerSection: React.FC<CustomerSectionProps> = ({
  customers,
  collaborators = [],
  mode = 'CUSTOMER',
  cashMovements = [],
  loans,
  isLoadingCustomers = false,
  customersLoadStatus = 'ready',
  totalCustomers,
  hasMoreCustomers = false,
  isLoadingMoreCustomers = false,
  onLoadMoreCustomers,
  onLoadAllCustomers,
  dailyLateFeeRate,
  canManageCollaborators = false,
  onAddCustomer,
  onUpdateCustomer,
  onDeleteCustomer,
}) => {
  const isCollaboratorMode = mode === 'COLLABORATOR';
  const [portfolioMonth, setPortfolioMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [lastCompleteSearchKey, setLastCompleteSearchKey] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [formData, setFormData] = useState<Partial<Customer>>({});
  const [isUploading, setIsUploading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [viewingDetails, setViewingDetails] = useState<Customer | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState<string | null>(null);

  const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024;
  const MAX_DOCUMENT_SIZE_BYTES = 10 * 1024 * 1024;
  const MAX_INLINE_FALLBACK_BYTES = 700 * 1024;
  const ALLOWED_DOCUMENT_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png'];
  const DEFAULT_AVATAR_DATA_URL =
    "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='128' height='128' viewBox='0 0 128 128'%3E%3Crect width='128' height='128' rx='24' fill='%23121212'/%3E%3Ccircle cx='64' cy='48' r='19' fill='%23BF953F' fill-opacity='0.85'/%3E%3Cpath d='M28 104c5-16 19-26 36-26s31 10 36 26' fill='none' stroke='%23BF953F' stroke-opacity='0.85' stroke-width='10' stroke-linecap='round'/%3E%3C/svg%3E";

  const viewingFinancialSummary = React.useMemo(
    () =>
      viewingDetails && !isCollaboratorMode
        ? calculateCustomerFinancialSummary(viewingDetails.id, loans, dailyLateFeeRate)
        : null,
    [dailyLateFeeRate, isCollaboratorMode, loans, viewingDetails],
  );

  const formatCurrency = (value: number) =>
    value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

  const formatCount = (value: number) => value.toLocaleString('pt-BR');

  const getFileExtension = (fileName: string) => {
    const dotIndex = fileName.lastIndexOf('.');
    if (dotIndex < 0) return '';
    return fileName.slice(dotIndex).toLowerCase();
  };

  const buildStorageFileName = (fileName: string) => {
    const safeBaseName = String(fileName || 'arquivo')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\w.-]/g, '_');
    return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safeBaseName}`;
  };

  const readFileAsDataUrl = (file: File) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Erro ao ler arquivo no fallback'));
      reader.readAsDataURL(file);
    });

  const buildPreviewDataUrl = async (file: File, maxSide = 320): Promise<string> => {
    if (!file.type.startsWith('image/')) {
      return readFileAsDataUrl(file);
    }

    const sourceDataUrl = await readFileAsDataUrl(file);

    return new Promise<string>((resolve) => {
      const image = new Image();
      image.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
        const width = Math.max(1, Math.round(image.width * scale));
        const height = Math.max(1, Math.round(image.height * scale));

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        if (!context) {
          resolve(sourceDataUrl);
          return;
        }

        context.drawImage(image, 0, 0, width, height);
        try {
          resolve(canvas.toDataURL('image/jpeg', 0.78));
        } catch {
          resolve(sourceDataUrl);
        }
      };

      image.onerror = () => resolve(sourceDataUrl);
      image.src = sourceDataUrl;
    });
  };

  const dataUrlToBlob = (dataUrl: string): Blob | null => {
    try {
      const [header, payload] = dataUrl.split(',', 2);
      if (!header || !payload) return null;

      const mimeType = header.match(/data:([^;]+)/i)?.[1] || 'application/octet-stream';
      const isBase64 = header.includes(';base64');

      if (isBase64) {
        const binary = atob(payload);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        return new Blob([bytes], { type: mimeType });
      }

      return new Blob([decodeURIComponent(payload)], { type: mimeType });
    } catch {
      return null;
    }
  };

  const openDocument = (doc: CustomerDocument) => {
    const inlineData = typeof doc.data === 'string' ? doc.data.trim() : '';
    const remoteUrl = typeof doc.url === 'string' ? doc.url.trim() : '';

    const openUrlInNewTab = (value: string): boolean => {
      try {
        const parsed = new URL(value, window.location.href);
        const protocol = parsed.protocol.toLowerCase();
        const isAbsoluteHttp = /^https?:\/\//i.test(value);
        const isBlob = protocol === 'blob:';
        if (!(isBlob || (isAbsoluteHttp && (protocol === 'https:' || protocol === 'http:')))) {
          return false;
        }
        window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
        return true;
      } catch {
        return false;
      }
    };

    if (/^data:/i.test(inlineData)) {
      const blob = dataUrlToBlob(inlineData);
      if (blob) {
        const blobUrl = URL.createObjectURL(blob);
        window.open(blobUrl, '_blank', 'noopener,noreferrer');
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        return;
      }

      alert('Documento indisponivel para visualizacao.');
      return;
    }

    if (remoteUrl && openUrlInNewTab(remoteUrl)) {
      return;
    }

    if (inlineData && openUrlInNewTab(inlineData)) {
      return;
    }

    alert('Documento indisponivel para visualizacao.');
  };

  const handleImageLoadError = (
    event: React.SyntheticEvent<HTMLImageElement>,
    fallbackSrc?: string,
  ) => {
    const target = event.currentTarget;
    if (fallbackSrc && target.dataset.fallbackApplied !== '1') {
      target.dataset.fallbackApplied = '1';
      target.src = fallbackSrc;
      return;
    }

    if (target.src !== DEFAULT_AVATAR_DATA_URL) {
      target.src = DEFAULT_AVATAR_DATA_URL;
    }
  };

  const extractStorageErrorCode = (error: unknown): string => {
    if (error instanceof FirebaseError) {
      return error.code || '';
    }
    if (typeof error === 'object' && error && 'code' in error) {
      const code = (error as { code?: unknown }).code;
      return typeof code === 'string' ? code : '';
    }
    return '';
  };

  const uploadFileAndGetUrl = async (
    targetStorage: FirebaseStorage,
    path: string,
    file: File,
  ): Promise<string> => {
    const storageRef = ref(targetStorage, path);
    await uploadBytes(storageRef, file, { contentType: file.type || undefined });
    return getDownloadURL(storageRef);
  };

  const uploadWithBucketFallbacks = async (path: string, file: File): Promise<string> => {
    const triedBuckets = new Set<string>();
    const candidates = [storage, storageAppspotFallback, storageFirebasestorageFallback];
    let lastError: unknown = null;

    for (const targetStorage of candidates) {
      const bucket = targetStorage.app.options.storageBucket || '';
      if (bucket && triedBuckets.has(bucket)) continue;
      if (bucket) triedBuckets.add(bucket);

      try {
        return await uploadFileAndGetUrl(targetStorage, path, file);
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError || new Error('FALHA_UPLOAD_STORAGE');
  };

  const calculateScore = (customerId: string) => {
    const customerLoans = loans.filter(l => l.customerId === customerId);
    if (customerLoans.length === 0) return 50;

    let score = 50;
    customerLoans.forEach(loan => {
      if (effectiveLoanStatus(loan) === 'COMPLETED') score += 15;
      loan.installments.forEach(inst => {
        const normalizedStatus = normalizeInstallmentStatus(inst.status);
        if (normalizedStatus === 'PAID') score += 2;
        if (normalizedStatus === 'OVERDUE') score -= 10;
        
        // Verifica pendencia vencida
        const dueDate = new Date(inst.dueDate + 'T00:00:00');
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (normalizedStatus !== 'PAID' && dueDate < today) {
          score -= 15;
        }
      });
    });

    return Math.min(100, Math.max(0, score));
  };

  const handleFileUpload = async (file: File, type: 'PHOTO' | 'DOCUMENT') => {
    setIsUploading(true);
    try {
      const maxSize = type === 'PHOTO' ? MAX_PHOTO_SIZE_BYTES : MAX_DOCUMENT_SIZE_BYTES;
      if (file.size > maxSize) {
        const maxSizeMb = type === 'PHOTO' ? 5 : 10;
        alert(`Arquivo muito grande. Limite de ${maxSizeMb}MB.`);
        return;
      }

      if (type === 'DOCUMENT') {
        const extension = getFileExtension(file.name);
        if (!ALLOWED_DOCUMENT_EXTENSIONS.includes(extension)) {
          alert('Formato invalido. Envie PDF, JPG ou PNG.');
          return;
        }
      }

      const customerToken = editingCustomer?.id || String(formData.cpf || 'novo').replace(/\W/g, '') || 'novo';
      const folder = type === 'PHOTO' ? 'photos' : 'documents';
      const fileName = buildStorageFileName(file.name);
      const storagePath = `${isCollaboratorMode ? 'colaboradores' : 'clientes'}/${customerToken}/${folder}/${fileName}`;

      if (!auth.currentUser) {
        alert('Sessao expirada. Entre novamente para enviar arquivos.');
        return;
      }
      await auth.currentUser.getIdToken();
      const downloadUrl = await uploadWithBucketFallbacks(storagePath, file);

      if (type === 'PHOTO') {
        const previewDataUrl = await buildPreviewDataUrl(file);
        setFormData((prev) => ({ ...prev, photoUrl: downloadUrl, avatar: previewDataUrl || downloadUrl } as Partial<Customer>));
      } else {
        const previewDataUrl = file.type.startsWith('image/') ? await buildPreviewDataUrl(file) : undefined;
        const newDoc: CustomerDocument & { id?: string; url?: string; uploadedAt?: string } = {
          id: Math.random().toString(36).substr(2, 9),
          name: file.name,
          url: downloadUrl,
          type: file.type || 'application/octet-stream',
          data: previewDataUrl,
          uploadedAt: new Date().toISOString(),
        };
        setFormData(prev => ({
          ...prev,
          documents: [...((prev.documents || []) as any[]), newDoc]
        }));
      }
    } catch (error) {
      console.error('Falha no upload', error);
      const errorCode = extractStorageErrorCode(error);
      const canFallbackToInline = Boolean(auth.currentUser) && errorCode !== 'storage/unauthorized'
        && (file.size <= MAX_INLINE_FALLBACK_BYTES || (type === 'PHOTO' && file.type.startsWith('image/')));

      if (canFallbackToInline) {
        try {
          const dataUrl = type === 'PHOTO' ? await buildPreviewDataUrl(file, 960) : await readFileAsDataUrl(file);
          if (type === 'PHOTO') {
            assertCustomerAttachmentSize({ ...formData, photoUrl: dataUrl, avatar: dataUrl });
            setFormData((prev) => ({ ...prev, photoUrl: dataUrl, avatar: dataUrl } as Partial<Customer>));
          } else {
            const fallbackDoc: CustomerDocument & { id?: string; uploadedAt?: string } = {
              id: Math.random().toString(36).substr(2, 9),
              name: file.name,
              type: file.type || 'application/octet-stream',
              data: dataUrl,
              uploadedAt: new Date().toISOString(),
            };
            assertCustomerAttachmentSize({ ...formData, documents: [...(formData.documents || []), fallbackDoc] });
            setFormData((prev) => ({
              ...prev,
              documents: [...((prev.documents || []) as any[]), fallbackDoc],
            }));
          }

          alert(`Arquivo preparado sem Storage. Clique em Salvar ${isCollaboratorMode ? 'colaborador' : 'cliente'} para concluir. Fotos de perfil podem ser reduzidas; documentos sao preservados.`);
          return;
        } catch (fallbackError) {
          console.error('Falha no fallback de upload local', fallbackError);
          alert(fallbackError instanceof Error ? fallbackError.message : 'Nao foi possivel preparar o arquivo.');
          return;
        }
      }

      const detail = errorCode ? ` (${errorCode})` : '';
      if (errorCode === 'storage/unauthorized') {
        alert(`Falha ao enviar arquivo${detail}. Sem permissao no Firebase Storage para este usuario.`);
      } else if (errorCode === 'storage/bucket-not-found' || errorCode === 'storage/no-default-bucket') {
        alert(`Falha ao enviar arquivo${detail}. Bucket do Firebase Storage nao encontrado/configurado.`);
      } else {
        alert(`Storage indisponivel${detail}. Sem Storage, documentos devem ser pequenos (ate 700 KB) e caber no cadastro. Use um arquivo menor; os anexos existentes nao foram alterados.`);
      }
    } finally {
      setIsUploading(false);
    }
  };

  const removeDocument = (id: string) => {
    setFormData(prev => ({
      ...prev,
      documents: ((prev.documents || []) as any[]).filter((d: any) => d.id !== id && d.name !== id)
    }));
  };

  const normalizedSearchTerm = normalizeSearchText(searchTerm);
  const numericSearchTerm = searchTerm.replace(/\D/g, '');
  const filteredCustomers = [...customers]
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR', { sensitivity: 'base' }))
    .filter(c =>
      normalizeSearchText(c.name).includes(normalizedSearchTerm) ||
      normalizeSearchText(c.email).includes(normalizedSearchTerm) ||
      (numericSearchTerm.length > 0 && (c.cpf || '').replace(/\D/g, '').includes(numericSearchTerm)) ||
      (numericSearchTerm.length > 0 && (c.phone || '').replace(/\D/g, '').includes(numericSearchTerm))
    );

  const CUSTOMERS_PER_PAGE = 12;
  const totalPages = Math.max(1, Math.ceil(filteredCustomers.length / CUSTOMERS_PER_PAGE));
  const currentPageSafe = Math.min(currentPage, totalPages);
  const paginatedCustomers = filteredCustomers.slice(
    (currentPageSafe - 1) * CUSTOMERS_PER_PAGE,
    currentPageSafe * CUSTOMERS_PER_PAGE,
  );
  const isCompletingCustomerSearch = normalizedSearchTerm.length > 0 && (
    isLoadingMoreCustomers ||
    (hasMoreCustomers && lastCompleteSearchKey !== normalizedSearchTerm)
  );

  React.useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm]);

  React.useEffect(() => {
    if (!normalizedSearchTerm) {
      setLastCompleteSearchKey('');
      return;
    }
    if (
      !hasMoreCustomers ||
      isLoadingMoreCustomers ||
      !onLoadAllCustomers ||
      lastCompleteSearchKey === normalizedSearchTerm
    ) return;
    setLastCompleteSearchKey(normalizedSearchTerm);
    void onLoadAllCustomers();
  }, [hasMoreCustomers, isLoadingMoreCustomers, lastCompleteSearchKey, normalizedSearchTerm, onLoadAllCustomers]);

  React.useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  const isCustomerOverdue = (customerId: string) => {
    return loans.some(loan => 
      (isCollaboratorMode ? loan.collaboratorId === customerId : loan.customerId === customerId) &&
      effectiveLoanStatus(loan) === 'ACTIVE' && 
      loan.installments.some(inst => {
        const dueDate = new Date(inst.dueDate + 'T00:00:00');
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        return normalizeInstallmentStatus(inst.status) !== 'PAID' && dueDate < today;
      })
    );
  };

  const loanStatusLabel: Record<string, string> = {
    ACTIVE: 'Ativo',
    COMPLETED: 'Concluido',
    CANCELLED: 'Cancelado',
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving || isUploading) return;

    // Validacao de CPF/CNPJ (11 ou 14 digitos numericos)
    const cleanDocument = (formData.cpf || '').replace(/\D/g, '');
    if (cleanDocument.length !== 11 && cleanDocument.length !== 14) {
      alert('Informe um CPF (11 digitos) ou CNPJ (14 digitos).');
      return;
    }

    // Verificar documento duplicado
    const isDocumentDuplicate = customers.some(c => 
      c.cpf?.replace(/\D/g, '') === cleanDocument && c.id !== editingCustomer?.id
    );
    if (isDocumentDuplicate) {
      alert(`Este CPF/CNPJ ja esta cadastrado para outro ${isCollaboratorMode ? 'colaborador' : 'cliente'}.`);
      return;
    }

    // Validacao de Telefone (11 digitos numericos)
    const cleanPhone = (formData.phone || '').replace(/\D/g, '');
    if (cleanPhone.length !== 11) {
      alert('O telefone deve conter exatamente 11 digitos numericos (DDD + Numero).');
      return;
    }

    const hasAddressFields = addressFields.some((field) => String(formData[field] || '').trim());
    const hasCompleteAddress = addressFields.every((field) => String(formData[field] || '').trim());
    const cleanZipCode = String(formData.addressZipCode || '').replace(/\D/g, '');
    const cleanState = String(formData.addressState || '').trim().toUpperCase();

    if (hasAddressFields && !hasCompleteAddress) {
      alert('Preencha Rua, Numero, Bairro, Cidade, UF e CEP para salvar o endereco.');
      return;
    }

    if (hasAddressFields && cleanZipCode.length !== 8) {
      alert('O CEP deve conter 8 digitos.');
      return;
    }

    if (hasAddressFields && !/^[A-Z]{2}$/.test(cleanState)) {
      alert('Informe a UF com duas letras, por exemplo: RJ.');
      return;
    }

    const address = hasAddressFields ? buildAddress({ ...formData, addressZipCode: cleanZipCode, addressState: cleanState }) : formData.address || '';

    const payload = {
      ...formData,
      cpf: cleanDocument,
      phone: cleanPhone,
      motherName: (formData.motherName || '').trim(),
      profession: (formData.profession || '').trim(),
      birthCity: (formData.birthCity || '').trim(),
      address,
      addressState: cleanState,
      addressZipCode: cleanZipCode,
      notes: (formData as any).notes ?? (formData as any).observations ?? '',
      observations: (formData as any).observations ?? (formData as any).notes ?? '',
      avatar: (formData as any).avatar ?? (formData as any).photoUrl ?? '',
      photoUrl: (formData as any).photoUrl ?? (formData as any).avatar ?? '',
      documents: (formData.documents || []) as any,
      collaboratorId: isCollaboratorMode ? undefined : formData.collaboratorId || undefined,
    } as any;

    setIsSaving(true);
    try {
      if (editingCustomer) {
        await onUpdateCustomer({ ...editingCustomer, ...payload } as Customer);
      } else {
        await onAddCustomer(payload as Customer);
      }
      setIsModalOpen(false);
      setEditingCustomer(null);
      setFormData({});
    } catch {
      // Erro tratado no App.tsx; mantemos o formulario aberto para correcao/tentativa.
    } finally {
      setIsSaving(false);
    }
  };

  if (isModalOpen) {
    return (
      <section className="mx-auto max-w-6xl pb-10">
        <button
          type="button"
          onClick={() => setIsModalOpen(false)}
          className="mb-5 inline-flex items-center gap-2 text-[9px] font-black uppercase tracking-widest text-zinc-500 transition-colors hover:text-white"
        >
          <ArrowLeft size={14} /> Voltar para {isCollaboratorMode ? 'colaboradores' : 'clientes'}
        </button>

        <div className="rounded-[2rem] border border-zinc-900 bg-[#050505] p-5 sm:p-8">
          <div className="mb-8 flex items-start gap-3">
            <div className="rounded-2xl border border-[#BF953F]/25 bg-[#BF953F]/10 p-3 text-[#F5D77B]">
              <UserPlus size={20} />
            </div>
            <div>
              <p className="text-[8px] font-black uppercase tracking-[0.24em] text-[#BF953F]">{isCollaboratorMode ? 'Colaboradores' : 'Clientes'} / Cadastro</p>
              <h1 className="mt-2 text-xl font-black uppercase tracking-tight text-white">
                {editingCustomer ? 'Editar' : 'Novo'} {isCollaboratorMode ? 'colaborador' : 'cliente'}
              </h1>
              <p className="mt-2 max-w-2xl text-[9px] uppercase leading-relaxed tracking-wider text-zinc-500">
                Dados cadastrais, foto e documentos armazenados com seguranca no sistema GR Solutions.
              </p>
            </div>
          </div>

          <form onSubmit={handleSubmit} className="space-y-8">
            <fieldset className="space-y-4">
              <legend className="mb-4 text-[10px] font-black uppercase tracking-[0.2em] text-[#F5D77B]">Dados pessoais</legend>
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-[180px_minmax(0,1fr)]">
                <div className="rounded-2xl border border-zinc-900 bg-black/40 p-4">
                  <span className={customerLabelClass}>Foto de perfil</span>
                  <div className="mt-3 flex flex-col items-center gap-3">
                    <div className="group relative">
                      <div className="flex h-32 w-32 items-center justify-center overflow-hidden rounded-3xl border-2 border-dashed border-zinc-800 bg-zinc-900 transition-colors group-hover:border-[#BF953F]">
                        {(formData.avatar || formData.photoUrl) ? (
                          <img
                            src={(formData.avatar || formData.photoUrl) as string}
                            alt="Pre-visualizacao do cliente"
                            className="h-full w-full object-cover"
                            onError={(event) =>
                              handleImageLoadError(
                                event,
                                formData.photoUrl && formData.photoUrl !== formData.avatar ? formData.photoUrl : undefined,
                              )
                            }
                          />
                        ) : (
                          <Camera size={32} className="text-zinc-700 transition-colors group-hover:text-[#BF953F]" />
                        )}
                      </div>
                      <input
                        type="file"
                        accept="image/*"
                        aria-label="Selecionar foto do cliente"
                        className="absolute inset-0 cursor-pointer opacity-0"
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          if (file) void handleFileUpload(file, 'PHOTO');
                          event.currentTarget.value = '';
                        }}
                      />
                      {(formData.avatar || formData.photoUrl) && (
                        <button
                          type="button"
                          aria-label="Remover foto do cliente"
                          onClick={() => setFormData({ ...formData, photoUrl: undefined, avatar: undefined })}
                          className="absolute -right-2 -top-2 rounded-full bg-red-500 p-1.5 text-white shadow-lg"
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                    <p className="text-center text-[7px] font-bold uppercase tracking-widest text-zinc-600">JPG ou PNG, ate 5 MB</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <label>
                    <span className={customerLabelClass}>Nome completo</span>
                    <input
                      type="text"
                      required
                      autoComplete="name"
                      className={customerInputClass}
                      value={formData.name || ''}
                      onChange={(event) => setFormData({ ...formData, name: event.target.value })}
                    />
                  </label>
                  <label>
                    <span className={customerLabelClass}>CPF ou CNPJ</span>
                    <input
                      type="text"
                      required
                      maxLength={14}
                      inputMode="numeric"
                      autoComplete="off"
                      className={customerInputClass}
                      value={formData.cpf || ''}
                      onChange={(event) => {
                        const value = event.target.value.replace(/\D/g, '');
                        if (value.length <= 14) setFormData({ ...formData, cpf: value });
                      }}
                    />
                  </label>
                  <label>
                    <span className={customerLabelClass}>Data de nascimento</span>
                    <input
                      type="date"
                      className={customerInputClass}
                      value={formData.birthDate || ''}
                      onChange={(event) => setFormData({ ...formData, birthDate: event.target.value })}
                    />
                  </label>
                  <label>
                    <span className={customerLabelClass}>Nome completo da mae</span>
                    <input type="text" maxLength={160} className={customerInputClass} value={formData.motherName || ''} onChange={(event) => setFormData({ ...formData, motherName: event.target.value })} />
                  </label>
                  <label>
                    <span className={customerLabelClass}>Profissao</span>
                    <input type="text" maxLength={120} className={customerInputClass} value={formData.profession || ''} onChange={(event) => setFormData({ ...formData, profession: event.target.value })} />
                  </label>
                  <label>
                    <span className={customerLabelClass}>Naturalidade (cidade de nascimento)</span>
                    <input type="text" maxLength={120} className={customerInputClass} value={formData.birthCity || ''} onChange={(event) => setFormData({ ...formData, birthCity: event.target.value })} />
                  </label>
                  <label>
                    <span className={customerLabelClass}>E-mail</span>
                    <input
                      type="email"
                      autoComplete="email"
                      className={customerInputClass}
                      value={formData.email || ''}
                      onChange={(event) => setFormData({ ...formData, email: event.target.value })}
                    />
                  </label>
                  <label>
                    <span className={customerLabelClass}>Telefone com DDD</span>
                    <input
                      type="text"
                      required
                      inputMode="tel"
                      autoComplete="tel"
                      className={customerInputClass}
                      value={formData.phone || ''}
                      onChange={(event) => setFormData({ ...formData, phone: event.target.value })}
                    />
                  </label>
                  <label>
                    <span className={customerLabelClass}>RG</span>
                    <input
                      type="text"
                      autoComplete="off"
                      className={customerInputClass}
                      value={formData.rg || ''}
                      onChange={(event) => setFormData({ ...formData, rg: event.target.value })}
                    />
                  </label>
                </div>
              </div>
            </fieldset>

            {!isCollaboratorMode && (
              <label className="block border-t border-zinc-900 pt-7">
                <span className={customerLabelClass}>Carteira do colaborador</span>
                <select className={customerInputClass} value={formData.collaboratorId || ''}
                  onChange={(event) => setFormData({ ...formData, collaboratorId: event.target.value || undefined })}>
                  <option value="">SEM COLABORADOR</option>
                  {collaborators.map((collaborator) => <option key={collaborator.id} value={collaborator.id}>{collaborator.name}</option>)}
                </select>
              </label>
            )}

            <fieldset className="space-y-4 border-t border-zinc-900 pt-7">
              <legend className="text-[10px] font-black uppercase tracking-[0.2em] text-[#F5D77B]">Endereco</legend>
              {editingCustomer?.address && !addressFields.some((field) => formData[field]) && (
                <p className="rounded-xl border border-zinc-800 bg-black/40 px-4 py-3 text-[9px] leading-relaxed text-zinc-500">
                  Endereco anterior: <span className="text-zinc-300">{editingCustomer.address}</span>
                </p>
              )}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-6">
                <label className="md:col-span-4">
                  <span className={customerLabelClass}>Rua</span>
                  <input
                    type="text"
                    autoComplete="street-address"
                    className={customerInputClass}
                    value={formData.addressStreet || ''}
                    onChange={(event) => setFormData({ ...formData, addressStreet: event.target.value })}
                  />
                </label>
                <label className="md:col-span-2">
                  <span className={customerLabelClass}>Numero</span>
                  <input
                    type="text"
                    autoComplete="address-line2"
                    className={customerInputClass}
                    value={formData.addressNumber || ''}
                    onChange={(event) => setFormData({ ...formData, addressNumber: event.target.value })}
                  />
                </label>
                <label className="md:col-span-3">
                  <span className={customerLabelClass}>Bairro</span>
                  <input
                    type="text"
                    autoComplete="address-level3"
                    className={customerInputClass}
                    value={formData.addressNeighborhood || ''}
                    onChange={(event) => setFormData({ ...formData, addressNeighborhood: event.target.value })}
                  />
                </label>
                <label className="md:col-span-2">
                  <span className={customerLabelClass}>Cidade</span>
                  <input
                    type="text"
                    autoComplete="address-level2"
                    className={customerInputClass}
                    value={formData.addressCity || ''}
                    onChange={(event) => setFormData({ ...formData, addressCity: event.target.value })}
                  />
                </label>
                <label>
                  <span className={customerLabelClass}>UF</span>
                  <input
                    type="text"
                    maxLength={2}
                    autoComplete="address-level1"
                    className={customerInputClass}
                    value={formData.addressState || ''}
                    onChange={(event) => setFormData({ ...formData, addressState: event.target.value.replace(/[^a-z]/gi, '').toUpperCase() })}
                  />
                </label>
                <label className="md:col-span-2">
                  <span className={customerLabelClass}>CEP</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={9}
                    autoComplete="postal-code"
                    className={customerInputClass}
                    value={String(formData.addressZipCode || '').replace(/(\d{5})(\d)/, '$1-$2')}
                    onChange={(event) => setFormData({ ...formData, addressZipCode: event.target.value.replace(/\D/g, '').slice(0, 8) })}
                  />
                </label>
              </div>
            </fieldset>

            <fieldset className="space-y-5 border-t border-zinc-900 pt-7">
              <legend className="text-[10px] font-black uppercase tracking-[0.2em] text-[#F5D77B]">Observacoes e documentos</legend>
              <label>
                <span className={customerLabelClass}>Observacoes</span>
                <textarea
                  rows={4}
                  className={`${customerInputClass} resize-none`}
                  value={formData.observations ?? formData.notes ?? ''}
                  onChange={(event) => setFormData({ ...formData, observations: event.target.value, notes: event.target.value })}
                />
              </label>

              <div className="space-y-3">
                <span className={customerLabelClass}>Documentos (PDF, JPG, PNG)</span>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {(formData.documents || []).map((document) => (
                    <div key={document.id || document.name} className="flex items-center justify-between rounded-xl border border-zinc-800 bg-black px-4 py-3">
                      <div className="flex min-w-0 items-center gap-2">
                        <FileText size={14} className="shrink-0 text-[#BF953F]" />
                        <span className="truncate text-[10px] text-zinc-400">{document.name}</span>
                      </div>
                      <button
                        type="button"
                        aria-label={`Remover ${document.name}`}
                        onClick={() => removeDocument(document.id || document.name)}
                        className="text-zinc-600 transition-colors hover:text-red-500"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  <label className="group flex cursor-pointer items-center justify-center gap-2 rounded-xl border-2 border-dashed border-zinc-800 bg-black px-4 py-3 transition-colors hover:border-[#BF953F]">
                    <Paperclip size={14} className="text-zinc-600 transition-colors group-hover:text-[#BF953F]" />
                    <span className="text-[9px] font-black uppercase tracking-widest text-zinc-600 transition-colors group-hover:text-[#BF953F]">Anexar arquivo</span>
                    <input
                      type="file"
                      accept=".pdf,.jpg,.jpeg,.png,image/png,image/jpeg,application/pdf"
                      className="hidden"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void handleFileUpload(file, 'DOCUMENT');
                        event.currentTarget.value = '';
                      }}
                    />
                  </label>
                </div>
              </div>
            </fieldset>

            <div className="flex flex-col-reverse gap-3 border-t border-zinc-900 pt-6 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="rounded-xl border border-zinc-800 px-6 py-3 text-[9px] font-black uppercase tracking-widest text-zinc-400 transition-colors hover:border-zinc-700 hover:text-white"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isUploading || isSaving}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-[#BF953F] via-[#FCF6BA] to-[#B38728] px-7 py-3 text-[9px] font-black uppercase tracking-widest text-black disabled:cursor-not-allowed disabled:opacity-50"
              >
                <UserPlus size={14} />
                {isUploading ? 'Enviando arquivos...' : isSaving ? 'Salvando...' : editingCustomer ? 'Salvar alteracoes' : `Cadastrar ${isCollaboratorMode ? 'colaborador' : 'cliente'}`}
              </button>
            </div>
          </form>
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row gap-4 justify-between items-start sm:items-center">
        <div className="relative w-full sm:w-96">
          <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-zinc-500" size={18} />
          <input
            type="text"
            placeholder={isCollaboratorMode ? 'BUSCAR COLABORADOR...' : 'BUSCAR CLIENTE...'}
            className="w-full bg-[#050505] border border-zinc-900 rounded-2xl py-4 pl-12 pr-4 text-xs text-white outline-none focus:border-[#BF953F] transition-all"
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
          />
        </div>
        <div className="w-full sm:w-auto min-w-44 bg-[#050505] border border-zinc-900 rounded-2xl px-5 py-3.5 flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[#BF953F]/10 border border-[#BF953F]/20 flex items-center justify-center shrink-0">
            <User size={17} className="text-[#BF953F]" />
          </div>
          <div>
            <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest">Total de {isCollaboratorMode ? 'colaboradores' : 'clientes'}</p>
            <p className="text-lg font-black text-white leading-none mt-1">
              {(isLoadingCustomers || customersLoadStatus === 'idle') && customers.length === 0
                ? '--'
                : (totalCustomers ?? customers.length)}
            </p>
          </div>
        </div>
        {(!isCollaboratorMode || canManageCollaborators) && <button
          onClick={() => { setEditingCustomer(null); setFormData({}); setIsModalOpen(true); }}
          className="w-full sm:w-auto px-8 py-4 gold-gradient text-black rounded-2xl font-black text-[10px] tracking-widest uppercase flex items-center justify-center gap-2"
        >
          <Plus size={16} /> Novo {isCollaboratorMode ? 'Colaborador' : 'Cliente'}
        </button>}
      </div>

      {(isLoadingCustomers || customersLoadStatus === 'idle') && customers.length === 0 ? (
        <div className="bg-[#050505] border border-zinc-900 rounded-[2rem] p-8 flex items-center justify-center gap-3">
          <div className="h-4 w-4 rounded-full border-2 border-zinc-800 border-t-[#BF953F] animate-spin" />
          <span className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">
            Carregando clientes...
          </span>
        </div>
      ) : isCompletingCustomerSearch && filteredCustomers.length === 0 ? (
        <div role="status" aria-live="polite" className="bg-[#050505] border border-zinc-900 rounded-[2rem] p-8 flex items-center justify-center gap-3">
          <div className="h-4 w-4 rounded-full border-2 border-zinc-800 border-t-[#BF953F] animate-spin" />
          <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">
            Procurando clientes...
          </p>
        </div>
      ) : customersLoadStatus === 'error' && customers.length === 0 ? (
        <div role="alert" className="bg-[#050505] border border-red-500/30 rounded-[2rem] p-8 flex items-center justify-center gap-3 text-red-500">
          <AlertTriangle size={16} />
          <p className="text-[10px] font-black uppercase tracking-widest">
            Nao foi possivel carregar os clientes
          </p>
        </div>
      ) : filteredCustomers.length === 0 ? (
        <div className="bg-[#050505] border border-zinc-900 rounded-[2rem] p-8 text-center">
          <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">
            Nenhum cliente encontrado
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {paginatedCustomers.map(customer => {
          const customerLoans = loans.filter(l => isCollaboratorMode ? l.collaboratorId === customer.id : l.customerId === customer.id);
          const portfolio = isCollaboratorMode
            ? calculateCollaboratorPortfolio(customer.id, portfolioMonth, loans, cashMovements, new Date(), dailyLateFeeRate)
            : null;
          const hasOverdue = isCustomerOverdue(customer.id);
          const hasActiveLoan = customerLoans.some((loan) => effectiveLoanStatus(loan) === 'ACTIVE');
          const statusLabel = hasOverdue ? 'Atrasado' : hasActiveLoan ? 'Ativo' : 'Em dia';
          const statusClasses = hasOverdue
            ? 'bg-red-500/10 text-red-500 border-red-500/30'
            : hasActiveLoan
              ? 'bg-emerald-500/10 text-emerald-500 border-emerald-500/30'
              : 'bg-zinc-800 text-zinc-400 border-zinc-700';

          return (
            <div 
              key={customer.id} 
              role="button"
              tabIndex={0}
              onClick={() => setViewingDetails(customer)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  setViewingDetails(customer);
                }
              }}
              className={`bg-[#050505] border p-5 rounded-3xl transition-all cursor-pointer ${
                hasOverdue
                  ? 'border-red-500/50 shadow-[0_0_20px_rgba(239,68,68,0.05)]'
                  : 'border-zinc-900 hover:border-[#BF953F]/30'
              }`}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-4 min-w-0">
                    <div className="w-16 h-16 bg-zinc-900 rounded-2xl border border-zinc-800 flex items-center justify-center overflow-hidden shrink-0">
                    {(customer.avatar || customer.photoUrl) ? (
                      <img
                        src={(customer.avatar || customer.photoUrl) as string}
                        alt={customer.name}
                        className="w-full h-full object-cover"
                        onError={(event) =>
                          handleImageLoadError(
                            event,
                            customer.photoUrl && customer.photoUrl !== customer.avatar ? customer.photoUrl : undefined,
                          )
                        }
                      />
                    ) : (
                      <User size={30} className="text-[#BF953F]" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm font-black text-white uppercase truncate">{customer.name}</h3>
                    {portfolio && <p className="mt-1 text-[9px] text-zinc-500">{portfolio.contracts} contratos no mes · {portfolio.overdueContracts} em atraso</p>}
                    <span className={`inline-flex mt-2 text-[8px] font-black uppercase px-2.5 py-1 rounded-full border ${statusClasses}`}>
                      {statusLabel}
                    </span>
                  </div>
                </div>

                <button 
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setViewingDetails(customer);
                  }}
                  className="px-3 py-2 text-[9px] font-black text-[#BF953F] uppercase tracking-widest border border-[#BF953F]/30 rounded-xl hover:bg-[#BF953F]/10 transition-colors shrink-0"
                >
                  Detalhes
                </button>
              </div>
            </div>
          );
        })}
          </div>

          {(totalPages > 1 || hasMoreCustomers) && (
            <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-[#050505] border border-zinc-900 rounded-2xl px-4 py-3">
              <p className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
                 Pagina {currentPageSafe} de {totalPages}  •  {filteredCustomers.length} carregados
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
                {hasMoreCustomers && onLoadMoreCustomers && (
                  <button
                    type="button"
                    onClick={() => { void onLoadMoreCustomers(); }}
                    disabled={isLoadingMoreCustomers}
                    className="px-4 py-2 border border-[#BF953F]/30 text-[#BF953F] rounded-xl text-[9px] font-black uppercase tracking-widest hover:bg-[#BF953F]/10 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isLoadingMoreCustomers ? 'Carregando...' : 'Carregar mais'}
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {viewingDetails && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center p-3 sm:p-4 bg-[#000000]/90 backdrop-blur-md overflow-y-auto">
          <div className="bg-[#050505] border border-zinc-900 w-full max-w-4xl rounded-[2.5rem] p-5 sm:p-8 relative my-4 sm:my-8 max-h-[92dvh] overflow-y-auto">
            <button onClick={() => setViewingDetails(null)} className="absolute top-6 right-6 text-zinc-500 hover:text-white">
              <X size={24} />
            </button>
            
            <div className="flex flex-col md:flex-row gap-8 mb-12">
              <div className="w-32 h-32 bg-zinc-900 rounded-[2rem] border border-zinc-800 flex items-center justify-center overflow-hidden shrink-0">
                {((viewingDetails as any).avatar || (viewingDetails as any).photoUrl) ? (
                  <img
                    src={((viewingDetails as any).avatar || (viewingDetails as any).photoUrl) as string}
                    alt={viewingDetails.name}
                    className="w-full h-full object-cover"
                    onError={(event) =>
                      handleImageLoadError(
                        event,
                        (viewingDetails as any).photoUrl && (viewingDetails as any).photoUrl !== (viewingDetails as any).avatar
                          ? (viewingDetails as any).photoUrl
                          : undefined,
                      )
                    }
                  />
                ) : (
                  <User size={48} className="text-[#BF953F]" />
                )}
              </div>
              <div className="flex-1">
                <div className="flex flex-wrap items-center gap-4 mb-2">
                  <h2 className="text-2xl font-black text-white uppercase tracking-tighter break-words">{viewingDetails.name}</h2>
                  <div className="flex items-center gap-2">
                    {!isCollaboratorMode && <div className="px-4 py-1 bg-[#BF953F]/10 border border-[#BF953F]/20 rounded-full flex items-center gap-2">
                      <Star size={12} className="text-[#BF953F]" />
                      <span className="text-xs font-black gold-text">{calculateScore(viewingDetails.id)} PONTUACAO</span>
                    </div>}
                    {(!isCollaboratorMode || canManageCollaborators) && <button
                      onClick={() => {
                        setEditingCustomer(viewingDetails);
                        setFormData(viewingDetails);
                        setViewingDetails(null);
                        setIsModalOpen(true);
                      }}
                      className="p-2 bg-zinc-900 border border-zinc-800 rounded-xl text-zinc-400 hover:text-[#BF953F] transition-all"
                      title="Editar Cadastro"
                    >
                      <Edit2 size={16} />
                    </button>}
                    {!isCollaboratorMode && <button
                      onClick={() => {
                        setDeleteConfirmation(viewingDetails.id);
                        setViewingDetails(null);
                      }}
                      className="p-2 bg-red-500/10 border border-red-500/20 rounded-xl text-red-500 hover:bg-red-500/20 transition-all"
                      title="Excluir Cliente"
                    >
                      <Trash2 size={16} />
                    </button>}
                  </div>
                </div>
                <p className="text-xs text-zinc-500 uppercase tracking-[0.2em] mb-6 break-all">{viewingDetails.cpf || 'SEM CPF/CNPJ CADASTRADO'}</p>
                
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                  <div className="p-4 bg-zinc-900/30 rounded-2xl border border-zinc-800/50">
                    <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Telefone</p>
                    <p className="text-[10px] text-white font-bold break-all">{viewingDetails.phone || 'Nao informado'}</p>
                  </div>
                  <div className="p-4 bg-zinc-900/30 rounded-2xl border border-zinc-800/50">
                    <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">RG</p>
                    <p className="text-[10px] text-white font-bold break-all">{viewingDetails.rg || 'Nao informado'}</p>
                  </div>
                  <div className="p-4 bg-zinc-900/30 rounded-2xl border border-zinc-800/50">
                    <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Nascimento</p>
                    <p className="text-[10px] text-white font-bold">
                      {(viewingDetails as any).birthDate ? new Date((viewingDetails as any).birthDate + 'T12:00:00').toLocaleDateString('pt-BR') : 'Nao informado'}
                    </p>
                  </div>
                  <div className="p-4 bg-zinc-900/30 rounded-2xl border border-zinc-800/50">
                    <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">E-mail</p>
                    <p className="text-[10px] text-white font-bold break-all">{viewingDetails.email || 'Nao informado'}</p>
                  </div>
                </div>
                <div className="mt-4 p-4 bg-zinc-900/30 rounded-2xl border border-zinc-800/50">
                  <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-2">Dados complementares</p>
                  <div className="space-y-2 text-[10px] text-white break-words">
                    <p>Nome da mae: {viewingDetails.motherName || 'Nao informado'}</p>
                    <p>Profissao: {viewingDetails.profession || 'Nao informado'}</p>
                    <p>Naturalidade: {viewingDetails.birthCity || 'Nao informado'}</p>
                  </div>
                </div>
                <div className="mt-4 p-4 bg-zinc-900/30 rounded-2xl border border-zinc-800/50">
                  <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-1">Endereco</p>
                  <p className="text-[10px] text-white font-bold break-words">{viewingDetails.address || 'Nao informado'}</p>
                </div>
              </div>
            </div>

            {isCollaboratorMode && (() => {
              const summary = calculateCollaboratorPortfolio(viewingDetails.id, portfolioMonth, loans, cashMovements, new Date(), dailyLateFeeRate);
              return <section className="mb-8">
                <label className="text-[10px] font-black uppercase tracking-widest text-[#BF953F]">Mes da carteira
                  <input type="month" value={portfolioMonth} onChange={(event) => setPortfolioMonth(event.target.value)}
                    className="ml-3 rounded-xl border border-zinc-800 bg-black p-2 text-white" />
                </label>
                <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3">
                  {[
                    ['Clientes com contrato no mes', summary.customers], ['Contratos iniciados no mes', summary.contracts],
                    ['Emprestado pela GR no mes', formatCurrency(summary.lent)],
                    ['Retornado a GR no mes', formatCurrency(summary.recovered)],
                    ['Comissao paga no mes', formatCurrency(summary.commissionPaid)],
                    ['Contratos em atraso agora', summary.overdueContracts],
                    ['Valor em atraso agora', formatCurrency(summary.overdueAmount)],
                  ].map(([label, value]) => <div key={label} className="rounded-2xl border border-zinc-800 bg-black p-4">
                    <p className="text-[9px] uppercase tracking-wider text-zinc-500">{label}</p>
                    <p className="mt-2 break-words text-lg font-black text-white">{value}</p>
                  </div>)}
                </div>
              </section>;
            })()}
            {viewingFinancialSummary && (
              <section className="mb-8">
                <h3 className="text-[10px] font-black text-zinc-500 uppercase tracking-[0.2em] mb-4">
                  Resumo financeiro do cliente
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                  {[
                    {
                      label: '💵 Total emprestado',
                      value: formatCurrency(viewingFinancialSummary.totalBorrowed),
                      valueClassName: 'text-white',
                    },
                    {
                      label: '📥 Total recebido',
                      value: formatCurrency(viewingFinancialSummary.totalReceived),
                      valueClassName: 'text-emerald-500',
                    },
                    {
                      label: '💰 Lucro real gerado',
                      value: formatCurrency(viewingFinancialSummary.realProfit),
                      valueClassName: 'text-[#BF953F]',
                    },
                    {
                      label: '📈 Lucro projetado',
                      value: formatCurrency(viewingFinancialSummary.projectedProfit),
                      valueClassName: 'text-blue-400',
                    },
                    {
                      label: '🚶 Valor em aberto',
                      value: formatCurrency(viewingFinancialSummary.openAmount),
                      valueClassName: 'text-white',
                    },
                    {
                      label: '⚠️ Valor em atraso',
                      value: formatCurrency(viewingFinancialSummary.overdueAmount),
                      valueClassName: viewingFinancialSummary.overdueAmount > 0 ? 'text-red-500' : 'text-zinc-300',
                    },
                    {
                      label: '📄 Contratos totais',
                      value: formatCount(viewingFinancialSummary.totalContracts),
                      valueClassName: 'text-white',
                    },
                    {
                      label: '✅ Contratos quitados',
                      value: formatCount(viewingFinancialSummary.completedContracts),
                      valueClassName: 'text-blue-400',
                    },
                    {
                      label: '🟢 Contratos ativos',
                      value: formatCount(viewingFinancialSummary.activeContracts),
                      valueClassName: 'text-emerald-500',
                    },
                    {
                      label: '🔴 Contratos em atraso',
                      value: formatCount(viewingFinancialSummary.overdueContracts),
                      valueClassName: viewingFinancialSummary.overdueContracts > 0 ? 'text-red-500' : 'text-zinc-300',
                    },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="p-4 bg-[#000000] border border-zinc-900 rounded-2xl min-h-[92px]"
                    >
                      <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-2">
                        {item.label}
                      </p>
                      <p className={`text-sm font-black break-words ${item.valueClassName}`}>
                        {item.value}
                      </p>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
              <div>
                <h3 className="text-[10px] font-black text-zinc-500 uppercase tracking-[0.2em] mb-4 flex items-center gap-2">
                  <FileText size={14} /> Contratos {isCollaboratorMode ? 'da carteira' : 'do cliente'}
                </h3>
                <div className="space-y-3">
                  {loans.filter(l => isCollaboratorMode ? l.collaboratorId === viewingDetails.id : l.customerId === viewingDetails.id).length === 0 ? (
                    <p className="text-[10px] text-zinc-600 italic uppercase">Nenhum contrato encontrado</p>
                  ) : (
                    loans.filter(l => isCollaboratorMode ? l.collaboratorId === viewingDetails.id : l.customerId === viewingDetails.id).map(loan => {
                      const overdueCount = loan.installments.filter(i => {
                        if (effectiveLoanStatus(loan) !== 'ACTIVE') return false;
                        const dueDate = new Date(i.dueDate + 'T00:00:00');
                        const today = new Date();
                        today.setHours(0, 0, 0, 0);
                        return normalizeInstallmentStatus(i.status) !== 'PAID' && dueDate < today;
                      }).length;

                      return (
                        <div key={loan.id} className="p-4 bg-[#000000] border border-zinc-900 rounded-2xl flex items-center justify-between">
                          <div>
                            <p className="text-[10px] font-black text-white uppercase">Contrato {loan.id}</p>
                            <p className="text-[9px] text-zinc-500 mt-1">R$ {loan.amount.toLocaleString('pt-BR')}  -  {loanInstallmentsCount(loan)} Parc.</p>
                          </div>
                          <div className="flex items-center gap-3">
                            {overdueCount > 0 && (
                              <div className="flex items-center gap-1 text-red-500">
                                <AlertTriangle size={12} />
                                <span className="text-[8px] font-black">{overdueCount} ATRASADAS</span>
                              </div>
                            )}
                            <span className={`text-[8px] font-black px-2 py-1 rounded-full ${
                              effectiveLoanStatus(loan) === 'ACTIVE'
                                ? 'bg-emerald-500/10 text-emerald-500'
                                : effectiveLoanStatus(loan) === 'COMPLETED'
                                  ? 'bg-blue-500/10 text-blue-500'
                                  : 'bg-zinc-800 text-zinc-500'
                            }`}>
                              {loanStatusLabel[effectiveLoanStatus(loan)]}
                            </span>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="space-y-6">
                <div>
                  <h3 className="text-[10px] font-black text-zinc-500 uppercase tracking-[0.2em] mb-4">Documentos Anexados</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {((viewingDetails.documents || []) as any[]).map((doc: any) => (
                      <button
                        key={doc.id || doc.name}
                        type="button"
                        onClick={() => openDocument(doc as CustomerDocument)}
                        className="w-full text-left flex items-center gap-3 p-3 bg-zinc-900/30 border border-zinc-800 rounded-xl hover:border-[#BF953F]/50 transition-all"
                      >
                        <FileText size={16} className="text-[#BF953F]" />
                        <span className="text-[9px] text-zinc-400 truncate">{doc.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
                
                {((viewingDetails as any).observations || viewingDetails.notes) && (
                  <div>
                    <h3 className="text-[10px] font-black text-zinc-500 uppercase tracking-[0.2em] mb-4">Observacoes Internas</h3>
                    <div className="p-4 bg-zinc-900/30 border border-zinc-800 rounded-2xl">
                      <p className="text-[10px] text-zinc-400 italic leading-relaxed">{(viewingDetails as any).observations || viewingDetails.notes}</p>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {deleteConfirmation && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center p-4 bg-[#000000]/90 backdrop-blur-md">
          <div className="bg-[#050505] border border-red-500/30 w-full max-w-sm rounded-[2.5rem] p-8 text-center">
            <div className="w-16 h-16 bg-red-500/10 rounded-full flex items-center justify-center mx-auto mb-6">
              <AlertTriangle size={32} className="text-red-500" />
            </div>
            <h3 className="text-lg font-black text-white uppercase tracking-tighter mb-2">Excluir Cliente?</h3>
            <p className="text-[10px] text-zinc-500 uppercase tracking-widest leading-relaxed mb-8">
              Esta acao e irreversivel. Todos os contratos e movimentacoes vinculados a este cliente serao <span className="text-red-500">apagados permanentemente</span>.
            </p>
            <div className="flex gap-4">
              <button 
                onClick={() => {
                  if (!isDeleting) setDeleteConfirmation(null);
                }}
                disabled={isDeleting}
                className="flex-1 py-4 bg-zinc-900 text-zinc-500 rounded-2xl font-black uppercase text-[10px] tracking-widest hover:bg-zinc-800 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Cancelar
              </button>
              <button 
                disabled={isDeleting}
                onClick={async () => {
                  if (!deleteConfirmation || isDeleting) return;
                  setIsDeleting(true);
                  try {
                    await onDeleteCustomer(deleteConfirmation);
                    setDeleteConfirmation(null);
                  } catch {
                    // Erro tratado no App.tsx; mantemos o dialogo aberto para nova tentativa.
                  } finally {
                    setIsDeleting(false);
                  }
                }}
                className="flex-1 py-4 bg-red-500 text-white rounded-2xl font-black uppercase text-[10px] tracking-widest hover:bg-red-600 transition-all shadow-lg shadow-red-500/20 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isDeleting ? 'Excluindo...' : 'Confirmar'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default CustomerSection;







