import { Prisma, PrismaClient } from '@prisma/client';

export const ADMIN_REVIEW_HOLD_MS = 24 * 60 * 60 * 1000;
export const PAYMENT_HOLD_MS = 30 * 60 * 1000;

export const getBlockingBookingStatusWhere = (): Prisma.BookingWhereInput => ({
  status: {
    in: [
      'PENDING_ADMIN_APPROVAL',
      'APPROVED_PENDING_PAYMENT',
      'CONFIRMED',
      'ACTIVE',
      'COMPLETED'
    ]
  }
});

export const getReservationOverlapWhere = (
  fromDate: Date,
  toDate: Date,
  excludeBookingId?: string
): Prisma.BookingWhereInput => ({
  ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
  fromDate: { lt: toDate },
  toDate: { gt: fromDate },
  ...getBlockingBookingStatusWhere()
});

export const isPaymentHoldExpired = (updatedAt: Date, now: Date = new Date()): boolean =>
  now.getTime() - updatedAt.getTime() >= PAYMENT_HOLD_MS;

type BookingDelegate = PrismaClient['booking'] | Prisma.TransactionClient['booking'];

export const expireStaleBookings = async (
  bookings: BookingDelegate,
  now: Date = new Date(),
  carId?: string
): Promise<void> => {
  await bookings.updateMany({
    where: {
      ...(carId ? { carId } : {}),
      status: 'PENDING_ADMIN_APPROVAL',
      createdAt: { lte: new Date(now.getTime() - ADMIN_REVIEW_HOLD_MS) }
    },
    data: { status: 'EXPIRED' }
  });
  await bookings.updateMany({
    where: {
      ...(carId ? { carId } : {}),
      status: 'APPROVED_PENDING_PAYMENT',
      updatedAt: { lte: new Date(now.getTime() - PAYMENT_HOLD_MS) }
    },
    data: { status: 'EXPIRED' }
  });
};

export class ReservationCarNotFoundError extends Error {
  constructor() {
    super('The selected vehicle is no longer available.');
    this.name = 'ReservationCarNotFoundError';
  }
}

export class ReservationConflictError extends Error {
  constructor() {
    super('Another reservation is being saved for this vehicle. Please retry.');
    this.name = 'ReservationConflictError';
  }
}

const isTransactionConflict = (error: unknown): boolean =>
  typeof error === 'object'
  && error !== null
  && 'code' in error
  && error.code === 'P2034';

export const withCarReservationLock = async <T>(
  prisma: PrismaClient,
  carId: string,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>
): Promise<T> => {
  const maxAttempts = 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await prisma.$transaction(async (transaction) => {
        const locked = await transaction.car.updateMany({
          where: { id: carId },
          data: { reservationLockVersion: { increment: 1 } }
        });

        if (locked.count !== 1) {
          throw new ReservationCarNotFoundError();
        }

        return operation(transaction);
      }, { maxWait: 10000, timeout: 20000 });
    } catch (error) {
      if (!isTransactionConflict(error)) {
        throw error;
      }
      if (attempt === maxAttempts - 1) {
        throw new ReservationConflictError();
      }

      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }

  throw new Error('Unable to complete the vehicle reservation transaction.');
};
