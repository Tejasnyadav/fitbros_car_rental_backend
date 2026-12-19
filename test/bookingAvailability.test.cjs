const test = require('node:test');
const assert = require('node:assert/strict');
const {
  expireStaleBookings,
  getReservationOverlapWhere,
  withCarReservationLock
} = require('../dist/utils/bookingAvailability');

test('reservation overlap query blocks pending, approved, and booked statuses', () => {
  const where = getReservationOverlapWhere(
    new Date('2027-01-01T10:00:00Z'),
    new Date('2027-01-02T10:00:00Z')
  );

  assert.deepEqual(where.fromDate, { lt: new Date('2027-01-02T10:00:00Z') });
  assert.deepEqual(where.toDate, { gt: new Date('2027-01-01T10:00:00Z') });
  assert.ok(where.status.in.includes('APPROVED_PENDING_PAYMENT'));
  assert.ok(where.status.in.includes('PENDING_ADMIN_APPROVAL'));
  assert.ok(where.status.in.includes('CONFIRMED'));
  assert.ok(!where.status.in.includes('EXPIRED'));
});

test('car reservation lock updates the car before checking a reservation', async () => {
  const calls = [];
  const transaction = {
    car: {
      updateMany: async (args) => {
        calls.push(['lock', args]);
        return { count: 1 };
      }
    }
  };
  const client = {
    $transaction: async (callback) => callback(transaction)
  };

  const result = await withCarReservationLock(client, 'car-1', async (tx) => {
    calls.push(['check', tx]);
    return 'reserved';
  });

  assert.equal(result, 'reserved');
  assert.deepEqual(calls.map(([name]) => name), ['lock', 'check']);
  assert.equal(calls[0][1].where.id, 'car-1');
  assert.deepEqual(calls[0][1].data.reservationLockVersion, { increment: 1 });
});

test('car reservation lock retries transient Mongo transaction conflicts', async () => {
  let attempts = 0;
  const transaction = {
    car: {
      updateMany: async () => ({ count: 1 })
    }
  };
  const client = {
    $transaction: async (callback) => {
      attempts++;
      if (attempts === 1) {
        throw { code: 'P2034' };
      }
      return callback(transaction);
    }
  };

  const result = await withCarReservationLock(client, 'car-1', async () => 'ok');

  assert.equal(result, 'ok');
  assert.equal(attempts, 2);
});

test('expired approval and payment holds are marked terminal before availability checks', async () => {
  const updates = [];
  const bookings = {
    updateMany: async (args) => {
      updates.push(args);
      return { count: 1 };
    }
  };
  const now = new Date('2027-01-02T12:00:00Z');

  await expireStaleBookings(bookings, now, 'car-1');

  assert.equal(updates.length, 2);
  assert.equal(updates[0].where.status, 'PENDING_ADMIN_APPROVAL');
  assert.equal(updates[0].where.carId, 'car-1');
  assert.equal(updates[0].where.createdAt.lte.getTime(), now.getTime() - 24 * 60 * 60 * 1000);
  assert.equal(updates[0].data.status, 'EXPIRED');
  assert.equal(updates[1].where.status, 'APPROVED_PENDING_PAYMENT');
  assert.equal(updates[1].where.updatedAt.lte.getTime(), now.getTime() - 30 * 60 * 1000);
  assert.equal(updates[1].data.status, 'EXPIRED');
});
