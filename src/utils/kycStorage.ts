import { randomUUID } from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { KycContentType, KycFilePayload } from './kycDocuments';

export const KYC_DOCUMENT_FIELDS = ['license', 'aadhaar', 'pan', 'selfie'] as const;
export type KycDocumentField = typeof KYC_DOCUMENT_FIELDS[number];
export type KycFiles = Record<KycDocumentField, KycFilePayload>;
export type StoredKycFile = { path: string; contentType: KycContentType };
export type StoredKycDocuments = Record<KycDocumentField, StoredKycFile>;

const FILE_EXTENSION: Record<KycContentType, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
};

export class KycStorageError extends Error {
  constructor(
    message: string,
    readonly statusCode = 502,
    readonly providerError?: unknown
  ) {
    super(message);
    this.name = 'KycStorageError';
  }
}

export class KycStorageService {
  constructor(
    private readonly client: SupabaseClient,
    private readonly bucket: string
  ) {}

  async verifyPrivateBucket(): Promise<void> {
    try {
      const { data, error } = await this.client.storage.getBucket(this.bucket);
      if (error || !data) {
        throw error ?? new Error('The configured KYC bucket was not found.');
      }
      if (data.public) {
        throw new KycStorageError('The configured KYC bucket must be private.', 500);
      }
    } catch (providerError) {
      if (providerError instanceof KycStorageError) {
        throw providerError;
      }
      throw new KycStorageError('The configured private KYC bucket could not be verified.', 502, providerError);
    }
  }

  async uploadFiles(
    userId: string,
    files: KycFiles,
    options: { requestId?: string; upsert?: boolean } = {}
  ): Promise<StoredKycDocuments> {
    if (!/^[a-zA-Z0-9_-]+$/.test(userId)) {
      throw new KycStorageError('Unable to create a secure document location.', 400);
    }

    const requestId = options.requestId ?? randomUUID();
    if (!/^[a-zA-Z0-9_-]+$/.test(requestId)) {
      throw new KycStorageError('Unable to create a secure document location.', 400);
    }

    const uploadedPaths: string[] = [];
    const stored = {} as StoredKycDocuments;
    const bucket = this.client.storage.from(this.bucket);

    for (const field of KYC_DOCUMENT_FIELDS) {
      const file = files[field];
      const path = `${userId}/${requestId}/${field}.${FILE_EXTENSION[file.contentType]}`;

      try {
        const { error } = await bucket.upload(path, file.data, {
          cacheControl: '0',
          contentType: file.contentType,
          upsert: options.upsert ?? false
        });
        if (error) {
          throw error;
        }
      } catch (providerError) {
        if (uploadedPaths.length > 0) {
          try {
            const { error: cleanupError } = await bucket.remove(uploadedPaths);
            if (cleanupError) {
              console.error('Failed to remove partially uploaded KYC documents:', cleanupError);
            }
          } catch (cleanupError) {
            console.error('Failed to remove partially uploaded KYC documents:', cleanupError);
          }
        }
        throw new KycStorageError('A KYC document could not be uploaded to secure storage.', 502, providerError);
      }

      uploadedPaths.push(path);
      stored[field] = { path, contentType: file.contentType };
    }

    return stored;
  }

  async removeFiles(paths: string[]): Promise<void> {
    if (paths.length === 0) {
      return;
    }

    try {
      const { error } = await this.client.storage.from(this.bucket).remove(paths);
      if (error) {
        throw error;
      }
    } catch (providerError) {
      throw new KycStorageError('Temporary KYC documents could not be removed from secure storage.', 502, providerError);
    }
  }

  async createSignedUrl(
    path: string,
    contentType: KycContentType,
    field: KycDocumentField,
    download: boolean
  ): Promise<string> {
    try {
      const { data, error } = await this.client.storage
        .from(this.bucket)
        .createSignedUrl(path, 300, {
          download: download ? `${field}.${FILE_EXTENSION[contentType]}` : false
        });

      if (error || !data?.signedUrl) {
        throw error ?? new Error('No signed URL was returned.');
      }

      return data.signedUrl;
    } catch (providerError) {
      throw new KycStorageError('A secure document link could not be created.', 502, providerError);
    }
  }

  async downloadFile(path: string): Promise<Buffer> {
    try {
      const { data, error } = await this.client.storage.from(this.bucket).download(path);
      if (error || !data) {
        throw error ?? new Error('No file data was returned.');
      }

      return Buffer.from(await data.arrayBuffer());
    } catch (providerError) {
      throw new KycStorageError('A KYC document could not be verified in secure storage.', 502, providerError);
    }
  }
}

let storageService: KycStorageService | undefined;

export const getKycStorageService = (): KycStorageService => {
  if (storageService) {
    return storageService;
  }

  const url = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_KYC_BUCKET;
  if (!url || !secretKey || !bucket) {
    throw new KycStorageError('Secure document storage is not configured on the backend.', 503);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new KycStorageError('Secure document storage has an invalid backend URL.', 503);
  }
  if (parsedUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsedUrl.hostname)) {
    throw new KycStorageError('Secure document storage must use HTTPS.', 503);
  }

  const client = createClient(url, secretKey, {
    auth: {
      autoRefreshToken: false,
      detectSessionInUrl: false,
      persistSession: false
    }
  });
  storageService = new KycStorageService(client, bucket);
  return storageService;
};
