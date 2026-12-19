import { PrismaClient } from '@prisma/client';
import { parseKycFile } from '../src/utils/kycDocuments';

const prisma = new PrismaClient();
const BATCH_SIZE = 50;
const MAX_LEGACY_FILE_SIZE_BYTES = 12 * 1024 * 1024;

const legacyDocumentFilter = {
  OR: [
    { license: { not: null } },
    { aadhaar: { not: null } },
    { pan: { not: null } },
    { selfie: { not: null } }
  ]
};

async function main() {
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
        license: true,
        aadhaar: true,
        pan: true,
        selfie: true
      }
    });

    if (documents.length === 0) {
      break;
    }

    for (const document of documents) {
      cursor = document.id;
      let files: {
        license: ReturnType<typeof parseKycFile>;
        aadhaar: ReturnType<typeof parseKycFile>;
        pan: ReturnType<typeof parseKycFile>;
        selfie: ReturnType<typeof parseKycFile>;
      };
      try {
        files = {
          license: parseKycFile(undefined, document.license, MAX_LEGACY_FILE_SIZE_BYTES),
          aadhaar: parseKycFile(undefined, document.aadhaar, MAX_LEGACY_FILE_SIZE_BYTES),
          pan: parseKycFile(undefined, document.pan, MAX_LEGACY_FILE_SIZE_BYTES),
          selfie: parseKycFile(undefined, document.selfie, MAX_LEGACY_FILE_SIZE_BYTES)
        };
      } catch (error) {
        skipped++;
        console.warn(`Skipped legacy KYC document ${document.id}:`, error);
        continue;
      }

      if (Object.values(files).some(file => file === null)) {
        skipped++;
        console.warn(`Skipped legacy KYC document ${document.id}: one or more files are missing.`);
        continue;
      }

      await prisma.document.update({
        where: { id: document.id },
        data: {
          license: null,
          aadhaar: null,
          pan: null,
          selfie: null,
          licenseData: files.license!.data,
          aadhaarData: files.aadhaar!.data,
          panData: files.pan!.data,
          selfieData: files.selfie!.data,
          licenseContentType: files.license!.contentType,
          aadhaarContentType: files.aadhaar!.contentType,
          panContentType: files.pan!.contentType,
          selfieContentType: files.selfie!.contentType
        }
      });
      migrated++;
    }
  }

  console.log(`KYC migration finished. Migrated: ${migrated}; skipped: ${skipped}.`);
  if (skipped > 0) {
    throw new Error('Some legacy KYC documents need manual review before removal from MongoDB.');
  }
}

main()
  .catch((error) => {
    console.error('KYC migration failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
