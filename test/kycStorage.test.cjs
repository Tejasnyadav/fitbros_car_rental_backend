const test = require('node:test');
const assert = require('node:assert/strict');
const { KycStorageError, KycStorageService } = require('../dist/utils/kycStorage');

const makeFiles = () => ({
  license: { data: Buffer.from('%PDF-license'), contentType: 'application/pdf' },
  aadhaar: { data: Buffer.from('%PDF-aadhaar'), contentType: 'application/pdf' },
  pan: { data: Buffer.from('%PDF-pan'), contentType: 'application/pdf' },
  selfie: { data: Buffer.from([0xff, 0xd8, 0xff, 0x00]), contentType: 'image/jpeg' }
});

const createMockStorage = ({ failUploadAt, publicBucket = false } = {}) => {
  const state = { bucketName: null, uploads: [], removed: [], signedUrlRequest: null };
  const bucket = {
    upload: async (path, data, options) => {
      state.uploads.push({ path, data, options });
      if (state.uploads.length === failUploadAt) {
        return { error: new Error('simulated upload failure') };
      }
      return { error: null };
    },
    remove: async (paths) => {
      state.removed.push(paths);
      return { error: null };
    },
    createSignedUrl: async (path, expiresIn, options) => {
      state.signedUrlRequest = { path, expiresIn, options };
      return { data: { signedUrl: 'https://storage.example/signed-document' }, error: null };
    },
    download: async () => ({ data: new Blob([Buffer.from('%PDF-license')]), error: null })
  };

  return {
    state,
    client: {
      storage: {
        getBucket: async (bucketName) => {
          state.bucketName = bucketName;
          return { data: { public: publicBucket }, error: null };
        },
        from: (bucketName) => {
          state.bucketName = bucketName;
          return bucket;
        }
      }
    }
  };
};

test('KYC storage requires a private configured bucket', async () => {
  const privateBucket = createMockStorage();
  await new KycStorageService(privateBucket.client, 'kyc-documents').verifyPrivateBucket();

  const publicBucket = createMockStorage({ publicBucket: true });
  await assert.rejects(
    () => new KycStorageService(publicBucket.client, 'kyc-documents').verifyPrivateBucket(),
    KycStorageError
  );
});

test('KYC uploads store private object references and not file data in returned booking metadata', async () => {
  const { client, state } = createMockStorage();
  const storage = new KycStorageService(client, 'kyc-documents');
  const uploaded = await storage.uploadFiles('customer123', makeFiles());

  assert.equal(state.bucketName, 'kyc-documents');
  assert.equal(state.uploads.length, 4);
  assert.equal(uploaded.license.contentType, 'application/pdf');
  assert.match(uploaded.license.path, /^customer123\/[a-f0-9-]+\/license\.pdf$/);
  assert.equal(Object.values(uploaded).some(file => Object.hasOwn(file, 'data')), false);
  assert.equal(state.uploads.every(file => file.options.upsert === false), true);
});

test('partial KYC upload failures remove already uploaded objects', async () => {
  const { client, state } = createMockStorage({ failUploadAt: 2 });
  const storage = new KycStorageService(client, 'kyc-documents');

  await assert.rejects(() => storage.uploadFiles('customer123', makeFiles()), KycStorageError);
  assert.equal(state.uploads.length, 2);
  assert.equal(state.removed.length, 1);
  assert.equal(state.removed[0].length, 1);
});

test('signed KYC links expire and support forced downloads', async () => {
  const { client, state } = createMockStorage();
  const storage = new KycStorageService(client, 'kyc-documents');

  const url = await storage.createSignedUrl('customer123/request/license.pdf', 'application/pdf', 'license', true);

  assert.equal(url, 'https://storage.example/signed-document');
  assert.deepEqual(state.signedUrlRequest, {
    path: 'customer123/request/license.pdf',
    expiresIn: 300,
    options: { download: 'license.pdf' }
  });
});

test('migration can retrieve and verify exact stored bytes', async () => {
  const { client } = createMockStorage();
  const storage = new KycStorageService(client, 'kyc-documents');

  assert.deepEqual(await storage.downloadFile('customer123/request/license.pdf'), Buffer.from('%PDF-license'));
});
