const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isDatabaseCapacityError,
  KycFileValidationError,
  parseKycFile
} = require('../dist/utils/kycDocuments');

test('KYC parser accepts matching PDF and JPEG data and rejects spoofed MIME types', () => {
  const pdf = Buffer.from('%PDF-1.7\n');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);

  assert.equal(parseKycFile(undefined, `data:application/pdf;base64,${pdf.toString('base64')}`).contentType, 'application/pdf');
  assert.equal(parseKycFile(undefined, `data:image/jpeg;base64,${jpeg.toString('base64')}`).contentType, 'image/jpeg');
  assert.throws(
    () => parseKycFile(undefined, `data:image/jpeg;base64,${pdf.toString('base64')}`),
    KycFileValidationError
  );
});

test('KYC parser rejects unsupported URLs and oversized uploads', () => {
  assert.throws(() => parseKycFile(undefined, 'https://example.test/document.pdf'), KycFileValidationError);
  assert.throws(
    () => parseKycFile(undefined, `data:application/pdf;base64,${Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64')}`),
    (error) => {
      assert.ok(error instanceof KycFileValidationError);
      assert.equal(error.statusCode, 413);
      return true;
    }
  );
});

test('database capacity errors are identified without masking unrelated failures', () => {
  assert.equal(isDatabaseCapacityError({ code: 8000, message: 'storage quota exceeded' }), true);
  assert.equal(isDatabaseCapacityError({ code: 'P2010', meta: { code: 8000, message: 'over space quota' } }), true);
  assert.equal(isDatabaseCapacityError({ code: 'P2025', message: 'record not found' }), false);
});
