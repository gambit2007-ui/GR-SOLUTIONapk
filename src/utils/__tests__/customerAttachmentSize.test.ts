import { describe, expect, it } from 'vitest';
import { assertCustomerAttachmentSize } from '../customerAttachmentSize';
describe('limite do cadastro com anexos', () => {
  it('aceita cadastro pequeno', () => expect(() => assertCustomerAttachmentSize({ name: 'Teste', documents: [] })).not.toThrow());
  it('conta foto duplicada e documentos em conjunto', () => {
    const data = 'a'.repeat(450 * 1024);
    expect(() => assertCustomerAttachmentSize({ avatar: data, photoUrl: data })).toThrow('limite');
  });
  it('conta bytes UTF8 e nao apenas caracteres', () => expect(() => assertCustomerAttachmentSize({ notes: 'á'.repeat(450 * 1024) })).toThrow());
});
