import { randomUUID } from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { MAX_CAR_IMAGE_SIZE_BYTES } from '../middleware/carImageUpload';

export type CarImageContentType = 'image/jpeg' | 'image/png' | 'image/webp';
export type CarImagePayload = { data: Buffer; contentType: CarImageContentType };
export type StoredCarImage = { path: string; url: string };

const FILE_EXTENSION: Record<CarImageContentType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
};

export class CarImageValidationError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'CarImageValidationError';
  }
}

export class CarImageStorageError extends Error {
  constructor(
    message: string,
    readonly statusCode = 502,
    readonly providerError?: unknown
  ) {
    super(message);
    this.name = 'CarImageStorageError';
  }
}

const isValidImageContent = (data: Buffer, contentType: CarImageContentType): boolean => {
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

export const parseCarImage = (
  file: Express.Multer.File | undefined,
  maxFileSizeBytes = MAX_CAR_IMAGE_SIZE_BYTES
): CarImagePayload | null => {
  if (!file) {
    return null;
  }

  if (!Object.hasOwn(FILE_EXTENSION, file.mimetype)) {
    throw new CarImageValidationError('Vehicle photos must be JPEG, PNG, or WebP images.');
  }
  if (file.buffer.length === 0) {
    throw new CarImageValidationError('Vehicle photos cannot be empty.');
  }
  if (file.buffer.length > maxFileSizeBytes) {
    throw new CarImageValidationError('Vehicle photos must be 8 MB or smaller.', 413);
  }
  if (!isValidImageContent(file.buffer, file.mimetype as CarImageContentType)) {
    throw new CarImageValidationError('The vehicle photo content does not match its image type.');
  }

  return {
    data: file.buffer,
    contentType: file.mimetype as CarImageContentType
  };
};

export class CarImageStorageService {
  constructor(
    private readonly client: SupabaseClient,
    private readonly bucket: string
  ) {}

  async verifyPublicBucket(): Promise<void> {
    try {
      const { data, error } = await this.client.storage.getBucket(this.bucket);
      if (error || !data) {
        throw error ?? new Error('The configured car image bucket was not found.');
      }
      if (!data.public) {
        throw new CarImageStorageError('The configured car image bucket must be public.', 500);
      }
    } catch (providerError) {
      if (providerError instanceof CarImageStorageError) {
        throw providerError;
      }
      throw new CarImageStorageError('The public car image bucket could not be verified.', 502, providerError);
    }
  }

  async upload(file: CarImagePayload): Promise<StoredCarImage> {
    await this.verifyPublicBucket();

    const path = `cars/${randomUUID()}.${FILE_EXTENSION[file.contentType]}`;
    const bucket = this.client.storage.from(this.bucket);
    let uploaded = false;

    try {
      const { error } = await bucket.upload(path, file.data, {
        cacheControl: '31536000',
        contentType: file.contentType,
        upsert: false
      });
      if (error) {
        throw error;
      }
      uploaded = true;

      const { data } = bucket.getPublicUrl(path);
      if (!data?.publicUrl) {
        throw new Error('No public car image URL was returned.');
      }

      return { path, url: data.publicUrl };
    } catch (providerError) {
      if (uploaded) {
        try {
          const { error } = await bucket.remove([path]);
          if (error) {
            console.error('Failed to remove an unlinked car image:', error);
          }
        } catch (cleanupError) {
          console.error('Failed to remove an unlinked car image:', cleanupError);
        }
      }
      throw new CarImageStorageError('The vehicle photo could not be uploaded to secure storage.', 502, providerError);
    }
  }

  async removeFile(path: string): Promise<void> {
    try {
      const { error } = await this.client.storage.from(this.bucket).remove([path]);
      if (error) {
        throw error;
      }
    } catch (providerError) {
      throw new CarImageStorageError('An unlinked vehicle photo could not be removed from storage.', 502, providerError);
    }
  }
}

let storageService: CarImageStorageService | undefined;

export const getCarImageStorageService = (): CarImageStorageService => {
  if (storageService) {
    return storageService;
  }

  const url = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_CAR_IMAGES_BUCKET;
  if (!url || !secretKey || !bucket) {
    throw new CarImageStorageError('Public car image storage is not configured on the backend.', 503);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new CarImageStorageError('Public car image storage has an invalid backend URL.', 503);
  }
  if (parsedUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsedUrl.hostname)) {
    throw new CarImageStorageError('Car image storage must use HTTPS.', 503);
  }

  const client = createClient(url, secretKey, {
    auth: {
      autoRefreshToken: false,
      detectSessionInUrl: false,
      persistSession: false
    }
  });
  storageService = new CarImageStorageService(client, bucket);
  return storageService;
};
