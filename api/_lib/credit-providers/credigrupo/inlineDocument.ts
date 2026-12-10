import { ApiError } from '../../http.js';

export const validateInlineDocument = (value: unknown): string => {
  if (typeof value !== 'string' || value.length > 4_194_400) {
    throw new ApiError(413, 'KYC_FILE_TOO_LARGE', 'Envie um arquivo de ate 3 MiB por vez.');
  }
  const match = /^data:(image\/jpeg|image\/png|image\/webp|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new ApiError(400, 'INVALID_KYC_FILE', 'Arquivo KYC invalido.');
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 3 * 1024 * 1024 || bytes.toString('base64') !== match[2]) {
    throw new ApiError(400, 'INVALID_KYC_FILE', 'Arquivo vazio, invalido ou maior que 3 MiB.');
  }
  const valid = match[1] === 'application/pdf' ? bytes.subarray(0, 5).toString() === '%PDF-'
    : match[1] === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : match[1] === 'image/jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
  if (!valid) throw new ApiError(400, 'INVALID_KYC_FILE', 'Conteudo nao corresponde ao formato informado.');
  return value;
};
