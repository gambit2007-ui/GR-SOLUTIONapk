// Leave room for Firestore field metadata and subsequent customer updates.
export const assertCustomerAttachmentSize = (customer: unknown): void => {
  if (new TextEncoder().encode(JSON.stringify(customer)).length > 850 * 1024) {
    throw new Error('O cadastro atingiu o limite de anexos sem Storage. Use arquivos menores ou configure o armazenamento; os anexos existentes foram preservados.');
  }
};
