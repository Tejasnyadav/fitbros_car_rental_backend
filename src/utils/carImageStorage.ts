import { randomUUID } from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Request } from 'express';
import { MAX_CAR_IMAGE_SIZE_BYTES, MAX_CAR_PHOTOS_PER_REQUEST } from '../middleware/carImageUpload';

export type CarImageContentType = 'image/jpeg' | 'image/png' | 'image/webp';
export type CarImagePayload = { data: Buffer; contentType: CarImageContentType };
export type StoredCarImage = { path: string; url: string };
export type CarImageUploads = { image?: CarImagePayload; photos?: CarImagePayload[] };
export type StoredCarImages = { image?: StoredCarImage; photos: StoredCarImage[] };
const LEGACY_CAR_IMAGE_FIELDS = ['leftImage', 'rightImage', 'rearImage', 'interiorImage'] as const;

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

const isCarImageContentType = (value: string): value is CarImageContentType =>
  Object.hasOwn(FILE_EXTENSION, value);

export const parseCarImage = (
  file: Express.Multer.File | undefined,
  maxFileSizeBytes = MAX_CAR_IMAGE_SIZE_BYTES
): CarImagePayload | null => {
  if (!file) {
    return null;
  }

  if (!isCarImageContentType(file.mimetype)) {
    throw new CarImageValidationError('Vehicle photos must be JPEG, PNG, or WebP images.');
  }
  if (file.buffer.length === 0) {
    throw new CarImageValidationError('Vehicle photos cannot be empty.');
  }
  if (file.buffer.length > maxFileSizeBytes) {
    throw new CarImageValidationError('Vehicle photos must be 8 MB or smaller.', 413);
  }
  if (!isValidImageContent(file.buffer, file.mimetype)) {
    throw new CarImageValidationError('The vehicle photo content does not match its image type.');
  }

  return {
    data: file.buffer,
    contentType: file.mimetype
  };
};

export const parseCarImageUploads = (files: Request['files']): CarImageUploads => {
  const getFiles = (field: string): Express.Multer.File[] => Array.isArray(files)
    ? files.filter((candidate) => candidate.fieldname === field)
    : files?.[field] ?? [];
  const cover = parseCarImage(getFiles('image')[0]);
  const photoFiles = [
    ...getFiles('photos'),
    ...LEGACY_CAR_IMAGE_FIELDS.flatMap((field) => getFiles(field))
  ];

  if (photoFiles.length > MAX_CAR_PHOTOS_PER_REQUEST) {
    throw new CarImageValidationError(
      `Add no more than ${MAX_CAR_PHOTOS_PER_REQUEST} gallery photos per save.`,
      413
    );
  }

  return {
    ...(cover ? { image: cover } : {}),
    photos: photoFiles
      .map((file) => parseCarImage(file))
      .filter((photo): photo is CarImagePayload => photo !== null)
  };
};

export class CarImageStorageService {
  constructor(
    private readonly client: SupabaseClient,
    private readonly bucket: string,
    private readonly supabaseUrl: string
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
    const uploaded = await this.uploadFiles({ image: file });
    const storedImage = uploaded.image;
    if (!storedImage) {
      throw new CarImageStorageError('The vehicle photo could not be uploaded to public storage.', 502);
    }
    return storedImage;
  }

  async uploadFiles(files: CarImageUploads): Promise<StoredCarImages> {
    await this.verifyPublicBucket();

    const bucket = this.client.storage.from(this.bucket);
    const uploaded: StoredCarImages = { photos: [] };
    const uploadedPaths: string[] = [];

    try {
      const queue: Array<{ field: 'image' | 'photos'; file: CarImagePayload }> = [];
      if (files.image) {
        queue.push({ field: 'image', file: files.image });
      }
      (files.photos ?? []).forEach((file) => queue.push({ field: 'photos', file }));

      for (const { field, file } of queue) {
        const path = `cars/${randomUUID()}.${FILE_EXTENSION[file.contentType]}`;
        const { error } = await bucket.upload(path, file.data, {
          cacheControl: '31536000',
          contentType: file.contentType,
          upsert: false
        });
        if (error) {
          throw error;
        }

        uploadedPaths.push(path);

        const { data } = bucket.getPublicUrl(path);
        if (!data?.publicUrl) {
          throw new Error('No public car image URL was returned.');
        }

        const storedImage = { path, url: data.publicUrl };
        if (field === 'image') {
          uploaded.image = storedImage;
        } else {
          uploaded.photos.push(storedImage);
        }
      }
      return uploaded;
    } catch (providerError) {
      if (uploadedPaths.length > 0) {
        try {
          const { error } = await bucket.remove(uploadedPaths);
          if (error) {
            console.error('Failed to remove partially uploaded car photos:', error);
          }
        } catch (cleanupError) {
          console.error('Failed to remove partially uploaded car photos:', cleanupError);
        }
      }
      throw new CarImageStorageError('One or more vehicle photos could not be uploaded to public storage.', 502, providerError);
    }
  }

  async removeFile(path: string): Promise<void> {
    return this.removeFiles([path]);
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
      throw new CarImageStorageError('Unlinked vehicle photos could not be removed from storage.', 502, providerError);
    }
  }

  pathsForPublicUrls(urls: string[]): string[] {
    const supabaseOrigin = new URL(this.supabaseUrl).origin;
    const bucketPrefix = `/storage/v1/object/public/${encodeURIComponent(this.bucket)}/`;

    return urls.flatMap((url) => {
      try {
        const parsedUrl = new URL(url);
        if (parsedUrl.origin !== supabaseOrigin || !parsedUrl.pathname.startsWith(bucketPrefix)) {
          return [];
        }

        const path = decodeURIComponent(parsedUrl.pathname.slice(bucketPrefix.length));
        if (!path.startsWith('cars/') || path.split('/').some((part) => part === '.' || part === '..')) {
          return [];
        }
        return [path];
      } catch {
        return [];
      }
    });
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
  storageService = new CarImageStorageService(client, bucket, url);
  return storageService;
};
