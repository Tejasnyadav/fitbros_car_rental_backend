import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { AuthenticatedRequest } from '../src/middleware/auth';
import { getKycStorageService, KycStorageService } from '../src/utils/kycStorage';
import { getReservationOverlapWhere } from '../src/utils/bookingAvailability';

type ResponseCapture = {
  statusCode: number;
  body?: unknown;
  redirectUrl?: string;
  headers: Record<string, string>;
  status(code: number): ResponseCapture;
  json(body: unknown): ResponseCapture;
  send(body: unknown): ResponseCapture;
  setHeader(name: string, value: string): ResponseCapture;
  redirect(code: number, url: string): ResponseCapture;
};

const createResponseCapture = (): ResponseCapture => ({
  statusCode: 200,
  headers: {},
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
  send(body) {
    this.body = body;
    return this;
  },
  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
    return this;
  },
  redirect(code, url) {
    this.statusCode = code;
    this.redirectUrl = url;
    return this;
  }
});

const safeDiagnostic = (value: unknown): string => {
  const message = value instanceof Error
    ? `${value.name}: ${value.message}`
    : typeof value === 'string'
      ? value
      : 'Integration test operation failed.';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return message
    .replace(serviceKey || '\u0000', '[REDACTED]')
    .replace(/\bsb_secret_[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(/mongodb(?:\+srv)?:\/\/[^\s"'`]+/gi, '[DATABASE URL REDACTED]')
    .replace(/https?:\/\/[^\s"'`]+/gi, '[URL REDACTED]');
};

const parseDatabaseName = (connectionString: string): string => {
  const databaseName = decodeURIComponent(new URL(connectionString).pathname.replace(/^\/+/, '').split('/')[0] || '');
  if (!databaseName) {
    throw new Error('TEST_DATABASE_URL must include a database name containing "test".');
  }
  return databaseName;
};

const makeUploadFile = (fieldname: string, mimetype: string, buffer: Buffer) => ({
  fieldname,
  originalname: `${fieldname}.${mimetype === 'application/pdf' ? 'pdf' : 'jpg'}`,
  encoding: '7bit',
  mimetype,
  size: buffer.length,
  buffer
});

async function main() {
  if (process.env.RUN_KYC_STORAGE_INTEGRATION_TESTS !== '1') {
    throw new Error('Set RUN_KYC_STORAGE_INTEGRATION_TESTS=1 to opt into the isolated live integration test.');
  }

  const testDatabaseUrl = process.env.TEST_DATABASE_URL;
  const configuredDatabaseUrl = process.env.DATABASE_URL;
  if (!testDatabaseUrl || !configuredDatabaseUrl || testDatabaseUrl === configuredDatabaseUrl) {
    throw new Error('Provide a separate TEST_DATABASE_URL; the configured application database will not be used.');
  }
  if (!/test/i.test(parseDatabaseName(testDatabaseUrl))) {
    throw new Error('TEST_DATABASE_URL must point to a database whose name contains "test".');
  }

  process.env.DATABASE_URL = testDatabaseUrl;
  const { default: prisma } = await import('../src/config/prisma');
  const { createBooking, getBookingDocument, approveBooking } = await import('../src/controllers/bookingController');
  const storage = getKycStorageService();

  let testUserId: string | undefined;
  let testCarId: string | undefined;
  let testBookingId: string | undefined;
  let testFailure: unknown;
  const cleanupFailures: string[] = [];
  const capturedControllerErrors: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    capturedControllerErrors.push(args.map(safeDiagnostic).join(' '));
  };

  try {
    await storage.verifyPrivateBucket();
    console.log('PASS: Supabase credentials accepted and the configured bucket is private.');

    const suffix = randomUUID();
    const testUser = await prisma.user.create({
      data: {
        name: 'KYC Storage Integration Test',
        email: `kyc-storage-${suffix}@example.invalid`,
        password: randomBytes(32).toString('hex')
      }
    });
    testUserId = testUser.id;

    const testCar = await prisma.car.create({
      data: {
        name: `KYC Storage Test ${suffix}`,
        type: 'Sedan',
        transmission: 'Manual',
        pricePerDay: 1,
        image: 'integration-test-only',
        status: 'AVAILABLE'
      }
    });
    testCarId = testCar.id;

    const fileData = {
      license: Buffer.from('%PDF-1.7\nsynthetic license test file\n'),
      aadhaar: Buffer.from('%PDF-1.7\nsynthetic aadhaar test file\n'),
      pan: Buffer.from('%PDF-1.7\nsynthetic PAN test file\n'),
      selfie: Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    };
    const fromDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const toDate = new Date(fromDate.getTime() + 24 * 60 * 60 * 1000);
    const createResponse = createResponseCapture();

    await createBooking({
      user: {
        id: testUser.id,
        email: testUser.email,
        name: testUser.name,
        role: 'CUSTOMER'
      },
      body: {
        carId: testCar.id,
        fromDate: fromDate.toISOString(),
        toDate: toDate.toISOString(),
        destination: 'Integration test',
        purpose: 'Automated storage validation',
        members: '1',
        pickupLocation: 'Integration test',
        signature: `data:image/png;base64,${Buffer.from('synthetic-signature').toString('base64')}`
      },
      files: {
        license: [makeUploadFile('license', 'application/pdf', fileData.license)],
        aadhaar: [makeUploadFile('aadhaar', 'application/pdf', fileData.aadhaar)],
        pan: [makeUploadFile('pan', 'application/pdf', fileData.pan)],
        selfie: [makeUploadFile('selfie', 'image/jpeg', fileData.selfie)]
      }
    } as unknown as AuthenticatedRequest, createResponse as unknown as Response);

    assert.equal(createResponse.statusCode, 201, 'Customer booking submission should succeed.');
    const createdBooking = createResponse.body as { booking?: { id?: string } };
    assert.ok(createdBooking.booking?.id, 'Booking response must include the created booking.');
    testBookingId = createdBooking.booking.id;

    const storedDocument = await prisma.document.findUnique({
      where: { bookingId: testBookingId },
      select: {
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
    assert.ok(storedDocument, 'MongoDB should contain a KYC document reference record.');
    for (const field of ['license', 'aadhaar', 'pan', 'selfie'] as const) {
      assert.equal(storedDocument[`${field}Path`], expectPath(storedDocument[`${field}Path`]), `${field} path should be stored.`);
      assert.equal(storedDocument[`${field}ContentType`], field === 'selfie' ? 'image/jpeg' : 'application/pdf');
      assert.equal(storedDocument[field], null, `${field} Base64 field must remain empty.`);
      assert.equal(storedDocument[`${field}Data`], null, `${field} binary field must remain empty.`);
      const retrieved = await storage.downloadFile(storedDocument[`${field}Path`]!);
      assert.deepEqual(retrieved, fileData[field], `${field} bytes should round-trip through Supabase.`);
    }
    console.log('PASS: Customer booking upload stores only document paths and metadata in MongoDB.');

    const deniedPreview = createResponseCapture();
    await getBookingDocument({
      params: { id: testBookingId, field: 'license' },
      query: {},
      user: { id: randomUUID(), role: 'CUSTOMER' }
    } as unknown as AuthenticatedRequest, deniedPreview as unknown as Response);
    assert.equal(deniedPreview.statusCode, 403, 'A different customer must not receive a signed URL.');

    const previewResponse = createResponseCapture();
    await getBookingDocument({
      params: { id: testBookingId, field: 'license' },
      query: {},
      user: { id: testUser.id, role: 'ADMIN' }
    } as unknown as AuthenticatedRequest, previewResponse as unknown as Response);
    assert.equal(previewResponse.statusCode, 302, 'Admin preview should redirect to a signed URL.');
    assert.ok(previewResponse.redirectUrl, 'Admin preview should return a signed URL.');
    const previewFetch = await fetch(previewResponse.redirectUrl);
    assert.equal(previewFetch.status, 200, 'Signed preview URL should retrieve the private object.');
    assert.deepEqual(Buffer.from(await previewFetch.arrayBuffer()), fileData.license);

    const downloadResponse = createResponseCapture();
    await getBookingDocument({
      params: { id: testBookingId, field: 'license' },
      query: { download: '1' },
      user: { id: testUser.id, role: 'ADMIN' }
    } as unknown as AuthenticatedRequest, downloadResponse as unknown as Response);
    assert.equal(downloadResponse.statusCode, 302, 'Admin download should redirect to a signed URL.');
    const downloadFetch = await fetch(downloadResponse.redirectUrl!);
    assert.equal(downloadFetch.status, 200, 'Signed download URL should retrieve the private object.');
    assert.match(downloadFetch.headers.get('content-disposition') || '', /attachment/i);
    assert.deepEqual(Buffer.from(await downloadFetch.arrayBuffer()), fileData.license);

    const firstPath = storedDocument.licensePath!;
    const publicUrl = `${process.env.SUPABASE_URL!.replace(/\/+$/, '')}/storage/v1/object/public/${encodeURIComponent(process.env.SUPABASE_KYC_BUCKET!)}/${firstPath.split('/').map(encodeURIComponent).join('/')}`;
    const publicFetch = await fetch(publicUrl, { redirect: 'manual' });
    assert.notEqual(publicFetch.status, 200, 'KYC documents must not be readable from a public object URL.');
    await publicFetch.body?.cancel();
    console.log('PASS: Admin preview/download uses signed URLs; unauthorized and public access are denied.');

    const approvalResponse = createResponseCapture();
    await approveBooking({
      params: { id: testBookingId }
    } as unknown as Request, approvalResponse as unknown as Response);
    assert.equal(approvalResponse.statusCode, 200, 'Admin KYC approval should succeed.');
    const approvedBooking = await prisma.booking.findUnique({ where: { id: testBookingId } });
    assert.equal(approvedBooking?.status, 'APPROVED_PENDING_PAYMENT');
    const blockingReservation = await prisma.booking.findFirst({
      where: {
        carId: testCar.id,
        ...getReservationOverlapWhere(fromDate, toDate)
      },
      select: { id: true }
    });
    assert.equal(blockingReservation?.id, testBookingId, 'Approved booking should continue to block the selected dates.');
    console.log('PASS: Admin approval keeps the test vehicle reservation blocking availability.');
  } catch (error) {
    testFailure = error;
  } finally {
    try {
      if (testUserId && testCarId) {
        const testBookings = await prisma.booking.findMany({
          where: { userId: testUserId, carId: testCarId },
          select: { id: true }
        });
        const bookingIds = testBookings.map(booking => booking.id);
        const testDocuments = bookingIds.length > 0
          ? await prisma.document.findMany({
              where: { bookingId: { in: bookingIds } },
              select: {
                licensePath: true,
                aadhaarPath: true,
                panPath: true,
                selfiePath: true
              }
            })
          : [];
        const paths = testDocuments.flatMap(document => [
          document.licensePath,
          document.aadhaarPath,
          document.panPath,
          document.selfiePath
        ].filter((path): path is string => Boolean(path)));

        if (paths.length > 0) {
          await storage.removeFiles(paths);
        }

        if (bookingIds.length > 0) {
          await prisma.document.deleteMany({ where: { bookingId: { in: bookingIds } } });
          await prisma.agreement.deleteMany({ where: { bookingId: { in: bookingIds } } });
          await prisma.payment.deleteMany({ where: { bookingId: { in: bookingIds } } });
          await prisma.balancePayment.deleteMany({ where: { bookingId: { in: bookingIds } } });
          await prisma.invoice.deleteMany({ where: { bookingId: { in: bookingIds } } });
          await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
        }
        await prisma.car.deleteMany({ where: { id: testCarId } });
        await prisma.user.deleteMany({ where: { id: testUserId } });
      } else if (testCarId) {
        await prisma.car.deleteMany({ where: { id: testCarId } });
        if (testUserId) {
          await prisma.user.deleteMany({ where: { id: testUserId } });
        }
      } else if (testUserId) {
        await prisma.user.deleteMany({ where: { id: testUserId } });
      }
    } catch (error) {
      cleanupFailures.push(safeDiagnostic(error));
    }
    await prisma.$disconnect();
    console.error = originalConsoleError;
  }

  if (testFailure) {
    const diagnostics = capturedControllerErrors.slice(-3).join(' | ');
    throw new Error([safeDiagnostic(testFailure), diagnostics, ...cleanupFailures].filter(Boolean).join(' | '));
  }
  if (cleanupFailures.length > 0) {
    throw new Error(`Test workflow passed but cleanup needs attention: ${cleanupFailures.join(' | ')}`);
  }
  console.log('PASS: Synthetic MongoDB records and Supabase objects were removed.');
}

function expectPath(value: string | null): string {
  assert.ok(value, 'MongoDB path reference must be present.');
  assert.ok(!/^https?:\/\//i.test(value), 'MongoDB must store a path, not a signed URL.');
  return value;
}

main().catch((error) => {
  console.error(`KYC integration test failed: ${safeDiagnostic(error)}`);
  process.exitCode = 1;
});
