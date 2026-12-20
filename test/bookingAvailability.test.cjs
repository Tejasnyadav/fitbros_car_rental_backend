const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getRestoredBookingStatus,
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

test('expired bookings reopen to a status inferred from trip dates and payment history', () => {
  const now = new Date('2026-12-20T12:00:00Z');

  assert.equal(
    getRestoredBookingStatus(null, new Date('2026-12-21T12:00:00Z'), new Date('2026-12-22T12:00:00Z'), now),
    'PENDING_ADMIN_APPROVAL'
  );
  assert.equal(
    getRestoredBookingStatus('PENDING', new Date('2026-12-21T12:00:00Z'), new Date('2026-12-22T12:00:00Z'), now),
    'APPROVED_PENDING_PAYMENT'
  );
  assert.equal(
    getRestoredBookingStatus('FAILED', new Date('2026-12-21T12:00:00Z'), new Date('2026-12-22T12:00:00Z'), now),
    'APPROVED_PENDING_PAYMENT'
  );
  assert.equal(
    getRestoredBookingStatus('COMPLETED', new Date('2026-12-21T12:00:00Z'), new Date('2026-12-22T12:00:00Z'), now),
    'CONFIRMED'
  );
  assert.equal(
    getRestoredBookingStatus('PENDING', new Date('2026-12-20T11:00:00Z'), new Date('2026-12-20T13:00:00Z'), now),
    'ACTIVE'
  );
  assert.equal(
    getRestoredBookingStatus(null, new Date('2026-12-19T10:00:00Z'), new Date('2026-12-20T11:00:00Z'), now),
    'COMPLETED'
  );
});
