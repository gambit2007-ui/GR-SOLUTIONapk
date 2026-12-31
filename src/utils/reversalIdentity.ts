// Stable identity for a single payment entry (including multi-installment receipts).
export const reversalOperationId = async (loanId: string, installmentIndex: number, expectedPaymentId: string): Promise<string> => {
  if (!loanId || !Number.isInteger(installmentIndex) || installmentIndex < 0 || !expectedPaymentId?.trim()) {
    throw new Error('ESTORNO_ALVO_INVALIDO');
  }
  const payload = new TextEncoder().encode(JSON.stringify([loanId, installmentIndex, expectedPaymentId]));
  const digest = await crypto.subtle.digest('SHA-256', payload);
  return 'reversal-target-' + Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
};
