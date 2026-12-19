import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { parseKycBinary, parseKycFile } from '../src/utils/kycDocuments';
import { getKycStorageService, KycFiles } from '../src/utils/kycStorage';

const prisma = new PrismaClient();
const BATCH_SIZE = 10;
const MAX_LEGACY_FILE_SIZE_BYTES = 12 * 1024 * 1024;
const legacyDocumentFilter = {
  OR: [
    { license: { not: null } },
    { aadhaar: { not: null } },
    { pan: { not: null } },
    { selfie: { not: null } },
    { licenseData: { not: null } },
    { aadhaarData: { not: null } },
    { panData: { not: null } },
    { selfieData: { not: null } }
  ]
};

async function main() {
  const storage = getKycStorageService();
  await storage.verifyPrivateBucket();
  let cursor: string | undefined;
  let migrated = 0;
  let skipped = 0;

  while (true) {
    const documents = await prisma.document.findMany({
      where: legacyDocumentFilter,
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        bookingId: true,
        license: true,
        aadhaar: true,
        pan: true,
        selfie: true,
        licenseData: true,
        aadhaarData: true,
        panData: true,
        selfieData: true,
        licensePath: true,
        aadhaarPath: true,
        panPath: true,
        selfiePath: true,
        licenseContentType: true,
        aadhaarContentType: true,
        panContentType: true,
        selfieContentType: true
      }
    });

    if (documents.length === 0) {
      break;
    }

    for (const document of documents) {
      cursor = document.id;
      if (document.licensePath || document.aadhaarPath || document.panPath || document.selfiePath) {
        skipped++;
        console.warn(`Skipped KYC document ${document.id}: storage references already exist alongside legacy data.`);
        continue;
      }

      let files: KycFiles;
      try {
        const parseDocument = (
          data: Uint8Array | null,
          contentType: string | null,
          legacyData: string | null
        ) => data
          ? parseKycBinary(Buffer.from(data), contentType ?? '', MAX_LEGACY_FILE_SIZE_BYTES)
          : parseKycFile(undefined, legacyData, MAX_LEGACY_FILE_SIZE_BYTES);

        const parsedFiles = {
          license: parseDocument(document.licenseData, document.licenseContentType, document.license),
          aadhaar: parseDocument(document.aadhaarData, document.aadhaarContentType, document.aadhaar),
          pan: parseDocument(document.panData, document.panContentType, document.pan),
          selfie: parseDocument(document.selfieData, document.selfieContentType, document.selfie)
        };

        if (Object.values(parsedFiles).some(file => file === null)) {
          skipped++;
          console.warn(`Skipped KYC document ${document.id}: one or more files are missing.`);
          continue;
        }

        files = {
          license: parsedFiles.license!,
          aadhaar: parsedFiles.aadhaar!,
          pan: parsedFiles.pan!,
          selfie: parsedFiles.selfie!
        };
      } catch (error) {
        skipped++;
        console.warn(`Skipped KYC document ${document.id}: source file validation failed.`, error);
        continue;
      }

      const requestId = `migration-${document.id}`;
      const stored = await storage.uploadFiles(document.bookingId, files, { requestId, upsert: true });

      try {
        for (const field of Object.keys(stored) as Array<keyof typeof stored>) {
          const uploaded = await storage.downloadFile(stored[field].path);
          if (!uploaded.equals(files[field].data)) {
            throw new Error(`Storage verification failed for KYC document ${document.id} (${field}).`);
          }
        }
      } catch (error) {
        await storage.removeFiles(Object.values(stored).map(file => file.path));
        throw error;
      }

      await prisma.document.update({
        where: { id: document.id },
        data: {
          license: null,
          aadhaar: null,
          pan: null,
          selfie: null,
          licenseData: null,
          aadhaarData: null,
          panData: null,
          selfieData: null,
          licensePath: stored.license.path,
          aadhaarPath: stored.aadhaar.path,
          panPath: stored.pan.path,
          selfiePath: stored.selfie.path,
          licenseContentType: stored.license.contentType,
          aadhaarContentType: stored.aadhaar.contentType,
          panContentType: stored.pan.contentType,
          selfieContentType: stored.selfie.contentType
        }
      });
      migrated++;
    }
  }

  console.log(`KYC migration finished. Migrated: ${migrated}; skipped: ${skipped}.`);
  if (skipped > 0) {
    throw new Error('Some KYC records need manual review before the migration is complete.');
  }
}

main()
  .catch((error) => {
    console.error('KYC-to-Supabase migration failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
