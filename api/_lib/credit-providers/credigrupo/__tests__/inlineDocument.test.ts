import { describe, expect, it } from 'vitest';
import { validateInlineDocument } from '../inlineDocument';

describe('validacao de documento direto', () => {
  it('aceita PDF com assinatura e Base64 valido', () => {
    const value = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n%%EOF').toString('base64')}`;
    expect(validateInlineDocument(value)).toBe(value);
  });
  it.each([null, '', 'https://example.com/doc.pdf', 'data:application/pdf;base64,YWJj', 'data:text/html;base64,YWJj', 'data:image/png;base64,!!!'])('recusa entrada invalida %s', value => {
    expect(() => validateInlineDocument(value)).toThrow();
  });
  it('recusa arquivo acima do limite', () => {
    expect(() => validateInlineDocument(`data:application/pdf;base64,${Buffer.alloc(3 * 1024 * 1024 + 1).toString('base64')}`)).toThrow();
  });
});
