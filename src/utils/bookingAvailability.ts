import { Prisma, PrismaClient } from '@prisma/client';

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

export const getRestoredBookingStatus = (
  paymentStatus: 'PENDING' | 'COMPLETED' | 'FAILED' | null,
  fromDate: Date,
  toDate: Date,
  now: Date = new Date()
): 'PENDING_ADMIN_APPROVAL' | 'APPROVED_PENDING_PAYMENT' | 'CONFIRMED' | 'ACTIVE' | 'COMPLETED' => {
  if (toDate <= now) {
    return 'COMPLETED';
  }
  if (fromDate <= now) {
    return 'ACTIVE';
  }
  if (paymentStatus === 'COMPLETED') {
    return 'CONFIRMED';
  }
  return paymentStatus ? 'APPROVED_PENDING_PAYMENT' : 'PENDING_ADMIN_APPROVAL';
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
