import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredigrupoClient } from '../client';

// Feasibility only: no real borrower, credential, storage or provider request.
const configure = () => {
  vi.stubEnv('CREDIGRUPO_ENABLED', 'true');
  vi.stubEnv('CREDIGRUPO_ENV', 'sandbox');
  vi.stubEnv('CREDIGRUPO_ACCOUNT_MODE', 'OWN_INVESTOR_KEY');
  vi.stubEnv('CREDIGRUPO_API_KEY', 'wl_test_example');
  vi.stubEnv('CREDIGRUPO_WEBHOOK_SECRET', 's'.repeat(32));
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`;
const requestBytes = (bytes: Buffer, copies = 1) => Buffer.byteLength(JSON.stringify({
  customerId: 'fictional-customer',
  documents: Array.from({ length: copies }, () => ({ type: 'selfie', dataUrl: dataUrl(bytes) })),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('prova local de transporte KYC sem bucket (API externa simulada)', () => {
  it('atualiza somente motherName sem sobrescrever outros dados', async () => {
    configure();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ success: true, borrowerId: 'test' }), { status: 200 }));
    await new CredigrupoClient().updateBorrowerMotherName('test', 'Mae teste');
    expect(fetch.mock.calls[0][1]?.method).toBe('PATCH');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ kyc_data: { motherName: 'Mae teste' } });
  });
  it.each(['selfie', 'idFront', 'idBack', 'proofOfResidence'] as const)(
    'encaminha bytes em memoria para %s pelo client existente', async (type) => {
      configure();
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
        JSON.stringify({ success: true, kyc_documents: { [type]: 'simulated-reference' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ));
      await new CredigrupoClient().uploadBorrowerDocuments('fictional-borrower', { [type]: dataUrl(png) });
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, options] = fetch.mock.calls[0];
      expect(url).toContain('/borrowers/fictional-borrower/documents');
      expect(options?.method).toBe('POST');
      const body = JSON.parse(String(options?.body));
      expect(Object.keys(body)).toEqual([type]);
      expect(Buffer.from(body[type].split(',')[1], 'base64')).toEqual(png);
      expect(String(options?.body)).not.toContain('storagePath');
    },
  );

  it('arquivo de 3 MiB cabe em JSON Base64 abaixo de 4,5 MB', () => {
    expect(requestBytes(Buffer.alloc(3 * 1024 * 1024))).toBeLessThan(4_500_000);
  });
  it('arquivo de 8 MiB ultrapassa o limite da funcao', () => {
    expect(requestBytes(Buffer.alloc(8 * 1024 * 1024))).toBeGreaterThan(4_500_000);
  });
  it('quatro arquivos de 1 MiB juntos ultrapassam o limite', () => {
    expect(requestBytes(Buffer.alloc(1024 * 1024), 4)).toBeGreaterThan(4_500_000);
  });
});
