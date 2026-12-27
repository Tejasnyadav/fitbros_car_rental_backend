const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CarImageStorageError,
  CarImageStorageService,
  CarImageValidationError,
  parseCarImage,
  parseCarImageUploads
} = require('../dist/utils/carImageStorage');

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const webp = Buffer.from('RIFF0000WEBP');

const createMockStorage = ({ publicBucket = true, failUploadAt } = {}) => {
  const state = { bucketName: null, uploads: [], removed: [] };
  const bucket = {
    upload: async (path, data, options) => {
      state.uploads.push({ path, data, options });
      return { error: state.uploads.length === failUploadAt ? new Error('simulated upload failure') : null };
    },
    getPublicUrl: (path) => ({
      data: { publicUrl: `https://storage.example/storage/v1/object/public/car-images/${path}` }
    }),
    remove: async (paths) => {
      state.removed.push(paths);
      return { error: null };
    }
  };
  const client = {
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
  };

  return { client, state };
};

test('car photo parser accepts JPEG, PNG, and WebP bytes and rejects MIME spoofing', () => {
  assert.equal(parseCarImage({ buffer: jpeg, mimetype: 'image/jpeg' }).contentType, 'image/jpeg');
  assert.equal(parseCarImage({ buffer: png, mimetype: 'image/png' }).contentType, 'image/png');
  assert.equal(parseCarImage({ buffer: webp, mimetype: 'image/webp' }).contentType, 'image/webp');
  assert.throws(
    () => parseCarImage({ buffer: jpeg, mimetype: 'image/png' }),
    CarImageValidationError
  );
  assert.throws(
    () => parseCarImage({ buffer: Buffer.alloc(0), mimetype: 'image/jpeg' }),
    CarImageValidationError
  );
  assert.throws(
    () => parseCarImage({ buffer: Buffer.alloc(9), mimetype: 'image/jpeg' }, 8),
    CarImageValidationError
  );
  assert.equal(parseCarImage(undefined), null);
});

test('car photo upload parser maps files to their named vehicle views', () => {
  const uploads = parseCarImageUploads({
    image: [{ fieldname: 'image', buffer: jpeg, mimetype: 'image/jpeg' }],
    leftImage: [{ fieldname: 'leftImage', buffer: png, mimetype: 'image/png' }],
    interiorImage: [{ fieldname: 'interiorImage', buffer: webp, mimetype: 'image/webp' }]
  });

  assert.deepEqual(Object.keys(uploads), ['image', 'leftImage', 'interiorImage']);
  assert.equal(uploads.leftImage.contentType, 'image/png');
  assert.equal(uploads.interiorImage.contentType, 'image/webp');
});

test('car photo uploads require a public bucket and return a persistent public URL', async () => {
  const { client, state } = createMockStorage();
  const storage = new CarImageStorageService(client, 'car-images');
  const stored = await storage.upload({ data: jpeg, contentType: 'image/jpeg' });

  assert.equal(state.bucketName, 'car-images');
  assert.equal(state.uploads.length, 1);
  assert.match(stored.path, /^cars\/[a-f0-9-]+\.jpg$/);
  assert.match(stored.url, /\/car-images\/cars\/[a-f0-9-]+\.jpg$/);
  assert.deepEqual(state.uploads[0].options, {
    cacheControl: '31536000',
    contentType: 'image/jpeg',
    upsert: false
  });

  const privateBucket = createMockStorage({ publicBucket: false });
  await assert.rejects(
    () => new CarImageStorageService(privateBucket.client, 'car-images').upload({
      data: jpeg,
      contentType: 'image/jpeg'
    }),
    CarImageStorageError
  );
});

test('failed car photo uploads return an explicit storage error and can remove stored paths', async () => {
  const failedUpload = createMockStorage({ failUploadAt: 1 });
  const failingStorage = new CarImageStorageService(failedUpload.client, 'car-images');
  await assert.rejects(
    () => failingStorage.upload({ data: jpeg, contentType: 'image/jpeg' }),
    CarImageStorageError
  );

  const { client, state } = createMockStorage();
  const storage = new CarImageStorageService(client, 'car-images');
  await storage.removeFile('cars/example.jpg');
  assert.deepEqual(state.removed, [['cars/example.jpg']]);
});

test('failed multi-view uploads remove photos already uploaded in the request', async () => {
  const { client, state } = createMockStorage({ failUploadAt: 2 });
  const storage = new CarImageStorageService(client, 'car-images');

  await assert.rejects(
    () => storage.uploadFiles({
      image: { data: jpeg, contentType: 'image/jpeg' },
      leftImage: { data: png, contentType: 'image/png' }
    }),
    CarImageStorageError
  );

  assert.equal(state.uploads.length, 2);
  assert.equal(state.removed.length, 1);
  assert.equal(state.removed[0].length, 1);
});
