import { MAX_KYC_FILE_SIZE_BYTES } from '../middleware/kycUpload';

export type KycContentType = 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/webp';

export type KycFilePayload = {
  data: Buffer;
  contentType: KycContentType;
};

export class KycFileValidationError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'KycFileValidationError';
  }
}

const isKycContentType = (value: string): value is KycContentType =>
  value === 'application/pdf'
  || value === 'image/jpeg'
  || value === 'image/png'
  || value === 'image/webp';

const isValidFileContent = (data: Buffer, contentType: KycContentType): boolean => {
  if (contentType === 'application/pdf') {
    return data.subarray(0, 5).toString('ascii') === '%PDF-';
  }

  if (contentType === 'image/jpeg') {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (contentType === 'image/png') {
    return data.length >= 8
      && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }

  return data.length >= 12
    && data.subarray(0, 4).toString('ascii') === 'RIFF'
    && data.subarray(8, 12).toString('ascii') === 'WEBP';
};

const validateKycFile = (
  data: Buffer,
  contentType: string,
  maxFileSizeBytes = MAX_KYC_FILE_SIZE_BYTES
): KycFilePayload => {
  if (!isKycContentType(contentType)) {
    throw new KycFileValidationError('KYC files must be PDF documents or supported images.');
  }
  if (data.length === 0) {
    throw new KycFileValidationError('KYC files cannot be empty.');
  }
  if (data.length > maxFileSizeBytes) {
    const maxMegabytes = Math.floor(maxFileSizeBytes / (1024 * 1024));
    throw new KycFileValidationError(`KYC files cannot exceed ${maxMegabytes} MB.`, 413);
  }
  if (!isValidFileContent(data, contentType)) {
    throw new KycFileValidationError('A KYC file does not match its PDF or JPEG file type.');
  }

  return { data, contentType };
};

export const parseKycBinary = (
  data: Buffer,
  contentType: string,
  maxFileSizeBytes = MAX_KYC_FILE_SIZE_BYTES
): KycFilePayload => validateKycFile(data, contentType, maxFileSizeBytes);

const inferKycContentType = (data: Buffer): KycContentType | null => {
  if (isValidFileContent(data, 'application/pdf')) return 'application/pdf';
  if (isValidFileContent(data, 'image/jpeg')) return 'image/jpeg';
  if (isValidFileContent(data, 'image/png')) return 'image/png';
  if (isValidFileContent(data, 'image/webp')) return 'image/webp';
  return null;
};

export const parseKycFile = (
  uploadedFile: Express.Multer.File | undefined,
  legacyDataUrl: unknown,
  maxFileSizeBytes = MAX_KYC_FILE_SIZE_BYTES
): KycFilePayload | null => {
  if (uploadedFile) {
    return validateKycFile(uploadedFile.buffer, uploadedFile.mimetype, maxFileSizeBytes);
  }
  if (typeof legacyDataUrl !== 'string') {
    return null;
  }

  const match = /^data:(application\/pdf|image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(legacyDataUrl);
  const encoded = match?.[2] ?? legacyDataUrl;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new KycFileValidationError('KYC files must be uploaded as PDF or supported image files.');
  }

  const data = Buffer.from(encoded, 'base64');
  if (data.toString('base64') !== encoded) {
    throw new KycFileValidationError('A KYC file could not be decoded. Please upload it again.');
  }

  const contentType = match?.[1] ?? inferKycContentType(data);
  if (!contentType) {
    throw new KycFileValidationError('The file is not a supported PDF or image.');
  }
  return validateKycFile(data, contentType, maxFileSizeBytes);
};

export const isDatabaseCapacityError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const details = error as { code?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown } };
  const codes = [details.code, details.meta?.code]
    .filter((code): code is string | number => typeof code === 'number' || typeof code === 'string')
    .map(String);
  const message = [
    typeof details.message === 'string' ? details.message : '',
    typeof details.meta?.message === 'string' ? details.meta.message : ''
  ].join(' ');

  return codes.some(code => ['8000', '8001', '14031'].includes(code))
    || /(?:storage|quota|disk|space).{0,40}(?:full|limit|exceed|available|over)|(?:full|limit|exceed|over).{0,40}(?:storage|quota|disk|space)|BSONObjectTooLarge|(?:document|BSON).{0,40}(?:size|large|maximum)|maximum.{0,40}BSON/i.test(message);
};
