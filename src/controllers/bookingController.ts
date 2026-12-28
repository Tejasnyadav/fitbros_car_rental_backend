import { Request, Response } from 'express';
import prisma from '../config/prisma';
import { Prisma } from '@prisma/client';
import { AuthenticatedRequest } from '../middleware/auth';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import {
  getRestoredBookingStatus,
  getReservationOverlapWhere,
  ReservationConflictError,
  ReservationCarNotFoundError,
  withCarReservationLock
} from '../utils/bookingAvailability';
import { isDatabaseCapacityError, KycFileValidationError, parseKycFile } from '../utils/kycDocuments';
import {
  getKycStorageService,
  KycStorageError,
  StoredKycDocuments
} from '../utils/kycStorage';

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const KYC_DOCUMENT_FIELDS = {
  license: { legacy: 'license', data: 'licenseData', path: 'licensePath', contentType: 'licenseContentType' },
  aadhaar: { legacy: 'aadhaar', data: 'aadhaarData', path: 'aadhaarPath', contentType: 'aadhaarContentType' },
  pan: { legacy: 'pan', data: 'panData', path: 'panPath', contentType: 'panContentType' },
  selfie: { legacy: 'selfie', data: 'selfieData', path: 'selfiePath', contentType: 'selfieContentType' }
} as const;
type KycContentType = 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/webp';
const KYC_CONTENT_TYPES: KycContentType[] = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
type KycDocumentFieldName = keyof typeof KYC_DOCUMENT_FIELDS;

const cleanupStoredKycDocuments = async (documents: StoredKycDocuments): Promise<void> => {
  try {
    await getKycStorageService().removeFiles(Object.values(documents).map(file => file.path));
  } catch (error) {
    console.error('Failed to clean up uploaded KYC documents:', error);
  }
};

type BookingDiscountType = 'NONE' | 'FIXED' | 'PERCENTAGE';

const roundCurrency = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

const parseLocalDate = (value: unknown): Date | null => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }

  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }

  return date;
};

const calculateBookingAmounts = (
  pricePerDay: number,
  fromDate: Date,
  toDate: Date,
  discountType: BookingDiscountType = 'NONE',
  discountValue: number | null | undefined = 0
) => {
  const duration = toDate.getTime() - fromDate.getTime();
  const days = Math.max(1, Math.ceil(duration / DAY_IN_MILLISECONDS));
  const subtotal = roundCurrency(pricePerDay * days);
  const normalizedDiscountValue = discountValue ?? 0;
  const rawDiscount = discountType === 'PERCENTAGE'
    ? subtotal * normalizedDiscountValue / 100
    : discountType === 'FIXED'
      ? normalizedDiscountValue
      : 0;
  const discountAmount = roundCurrency(Math.min(subtotal, rawDiscount));
  const taxAmount = roundCurrency((subtotal - discountAmount) * 0.05);

  return {
    days,
    dailyRate: pricePerDay,
    subtotal,
    discountAmount,
    taxAmount,
    totalAmount: roundCurrency(subtotal - discountAmount + taxAmount)
  };
};

const getInvoiceData = (amounts: ReturnType<typeof calculateBookingAmounts>) => ({
  subtotal: amounts.subtotal,
  discountAmount: amounts.discountAmount,
  taxAmount: amounts.taxAmount,
  totalAmount: amounts.totalAmount,
  dailyRate: amounts.dailyRate,
  rentalDays: amounts.days
});

const getBalanceInvoiceData = (
  balancePayment: {
    subtotal: number | null;
    discountAmount: number | null;
    taxAmount: number | null;
    totalAmount: number | null;
    dailyRate: number | null;
    rentalDays: number | null;
  },
  fallback: ReturnType<typeof calculateBookingAmounts>
) => balancePayment.totalAmount !== null
  && balancePayment.subtotal !== null
  && balancePayment.discountAmount !== null
  && balancePayment.taxAmount !== null
  && balancePayment.dailyRate !== null
  && balancePayment.rentalDays !== null
  ? {
      subtotal: balancePayment.subtotal,
      discountAmount: balancePayment.discountAmount,
      taxAmount: balancePayment.taxAmount,
      totalAmount: balancePayment.totalAmount,
      dailyRate: balancePayment.dailyRate,
      rentalDays: balancePayment.rentalDays
    }
  : getInvoiceData(fallback);

const calculateBookingAmountsForBooking = (booking: {
  car: { pricePerDay: number };
  fromDate: Date;
  toDate: Date;
  discountType: string | null;
  discountValue: number | null;
}) => {
  const discountType: BookingDiscountType =
    booking.discountType === 'FIXED' || booking.discountType === 'PERCENTAGE'
      ? booking.discountType
      : 'NONE';
  return calculateBookingAmounts(
    booking.car.pricePerDay,
    booking.fromDate,
    booking.toDate,
    discountType,
    booking.discountValue
  );
};

const getInitialPaymentAmount = (
  booking: { advanceAmount: number | null },
  totalAmount: number
) => booking.advanceAmount ?? totalAmount;

const getBalancePaymentAmount = (
  booking: { advanceAmount: number | null },
  totalAmount: number
) => roundCurrency(Math.max(0, totalAmount - getInitialPaymentAmount(booking, totalAmount)));

const getBalancePaymentCreate = (
  booking: { advanceAmount: number | null },
  amounts: ReturnType<typeof calculateBookingAmounts>
) => {
  const amount = getBalancePaymentAmount(booking, amounts.totalAmount);
  return amount > 0
    ? {
        balancePayment: {
          create: {
            amount,
            subtotal: amounts.subtotal,
            discountAmount: amounts.discountAmount,
            taxAmount: amounts.taxAmount,
            totalAmount: amounts.totalAmount,
            dailyRate: amounts.dailyRate,
            rentalDays: amounts.days,
            status: 'PENDING' as const
          }
        }
      }
    : {};
};

const createInvoiceNumber = () => `INV-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;

const razorpayMode = (process.env.RAZORPAY_MODE || 'test').toLowerCase();
const razorpayKeyId = process.env.RAZORPAY_KEY_ID || '';
const razorpayKeySecret = process.env.RAZORPAY_KEY_SECRET || '';

const razorpay = new Razorpay({
  key_id: razorpayKeyId,
  key_secret: razorpayKeySecret
});

const normalizeRazorpayMethod = (value?: string): string => {
  const normalized = (value || 'Card').toLowerCase();

  switch (normalized) {
    case 'upi': return 'UPI';
    case 'wallet': return 'Wallet';
    case 'netbanking': return 'NetBanking';
    case 'emi': return 'EMI';
    case 'paylater': return 'PayLater';
    case 'cash': return 'Cash';
    case 'card':
    default: return 'Card';
  }
};

const getRazorpayConfigError = () => {
  if (!razorpayKeyId || !razorpayKeySecret) {
    return 'Razorpay credentials are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in the backend environment.';
  }

  return null;
};

// Helper: Check Date Overlap
const hasOverlap = async (
  carId: string,
  fromDate: Date,
  toDate: Date,
  excludeBookingId?: string,
  bookings: Pick<Prisma.TransactionClient['booking'], 'findFirst'> = prisma.booking
): Promise<boolean> => {
  const overlap = await bookings.findFirst({
    where: {
      carId,
      ...getReservationOverlapWhere(fromDate, toDate, excludeBookingId)
    }
  });
  return !!overlap;
};

// Create Booking Request (Customer)
export const createBooking = async (req: AuthenticatedRequest, res: Response) => {
  let uploadedKycDocuments: StoredKycDocuments | null = null;
  try {
    const userId = req.user?.id.toString();
    if (!userId) return res.status(401).json({ message: 'User unauthorized.' });

    const {
      carId,
      fromDate,
      toDate,
      destination,
      purpose,
      members,
      pickupLocation,
      license,
      aadhaar,
      pan,
      selfie,
      signature, // Base64 signature
      pdfUrl   // PDF URL (default is /lease_agreement.pdf)
    } = req.body;

    if (!carId || !fromDate || !toDate || !destination || !purpose || !members || !pickupLocation) {
      return res.status(400).json({ message: 'Missing trip or car details.' });
    }

    if (typeof signature !== 'string' || !signature.startsWith('data:image/png;base64,')) {
      return res.status(400).json({ message: 'All KYC uploads and the electronic signature are required.' });
    }

    const files = (req.files || {}) as Record<string, Express.Multer.File[]>;
    const kycFiles = {
      license: parseKycFile(files.license?.[0], license),
      aadhaar: parseKycFile(files.aadhaar?.[0], aadhaar),
      pan: parseKycFile(files.pan?.[0], pan),
      selfie: parseKycFile(files.selfie?.[0], selfie)
    };
    if (Object.values(kycFiles).some(file => file === null)) {
      return res.status(400).json({ message: 'All four KYC documents are required.' });
    }

    const start = new Date(fromDate);
    const end = new Date(toDate);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      return res.status(400).json({ message: 'Invalid pickup or return date parameters.' });
    }

    const startYear = start.getFullYear();
    const endYear = end.getFullYear();
    if (startYear < 2000 || startYear > 2100 || endYear < 2000 || endYear > 2100) {
      return res.status(400).json({ message: 'Selected dates must be within a realistic timeframe.' });
    }

    if (start <= new Date()) {
      return res.status(400).json({ message: 'Pickup date and time must be in the future.' });
    }

    if (start >= end) {
      return res.status(400).json({ message: 'Return date and time must be after pickup date and time.' });
    }

    const memberCount = Number(members);
    if (!Number.isInteger(memberCount) || memberCount < 1) {
      return res.status(400).json({ message: 'Number of members must be a positive whole number.' });
    }

    uploadedKycDocuments = await getKycStorageService().uploadFiles(userId, {
      license: kycFiles.license!,
      aadhaar: kycFiles.aadhaar!,
      pan: kycFiles.pan!,
      selfie: kycFiles.selfie!
    });

    const result = await withCarReservationLock(prisma, carId, async (transaction) => {
      const car = await transaction.car.findUnique({
        where: { id: carId },
        select: { id: true, status: true }
      });
      if (!car) {
        return { error: { status: 404, message: 'Selected vehicle was not found.' } };
      }
      if (car.status !== 'AVAILABLE') {
        return { error: { status: 409, message: 'This vehicle is currently unavailable. Please choose another car.' } };
      }
      if (await hasOverlap(carId, start, end, undefined, transaction.booking)) {
        return {
          error: {
            status: 409,
            message: 'This car is no longer available for the selected pickup and return times. Please choose another time or car.'
          }
        };
      }

      const booking = await transaction.booking.create({
        data: {
          userId,
          carId,
          fromDate: start,
          toDate: end,
          destination,
          purpose,
          members: memberCount,
          pickupLocation,
          status: 'PENDING_ADMIN_APPROVAL',
          documents: {
            create: {
              license: null,
              aadhaar: null,
              pan: null,
              selfie: null,
              licenseData: null,
              aadhaarData: null,
              panData: null,
              selfieData: null,
              licensePath: uploadedKycDocuments!.license.path,
              aadhaarPath: uploadedKycDocuments!.aadhaar.path,
              panPath: uploadedKycDocuments!.pan.path,
              selfiePath: uploadedKycDocuments!.selfie.path,
              licenseContentType: kycFiles.license!.contentType,
              aadhaarContentType: kycFiles.aadhaar!.contentType,
              panContentType: kycFiles.pan!.contentType,
              selfieContentType: kycFiles.selfie!.contentType
            }
          },
          agreement: {
            create: {
              signature,
              pdfUrl: pdfUrl || '/lease_agreement.pdf'
            }
          }
        },
        include: { car: true }
      });

      return { booking };
    });

    if ('error' in result && result.error) {
      await cleanupStoredKycDocuments(uploadedKycDocuments);
      uploadedKycDocuments = null;
      return res.status(result.error.status).json({ message: result.error.message });
    }

    uploadedKycDocuments = null;
    return res.status(201).json({
      message: 'Booking request submitted successfully for admin review.',
      booking: result.booking
    });
  } catch (error: any) {
    if (uploadedKycDocuments) {
      await cleanupStoredKycDocuments(uploadedKycDocuments);
    }
    console.error('Create Booking Error:', error);
    if (error instanceof KycFileValidationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    if (error instanceof ReservationCarNotFoundError) {
      return res.status(404).json({ message: error.message });
    }
    if (error instanceof ReservationConflictError) {
      return res.status(409).json({ message: error.message });
    }
    if (error instanceof KycStorageError) {
      return res.status(error.statusCode).json({ message: 'Secure document storage is temporarily unavailable.' });
    }
    if (isDatabaseCapacityError(error)) {
      return res.status(507).json({
        message: 'The database has reached its storage limit. No booking was saved. Please contact the system administrator.'
      });
    }
    return res.status(500).json({ message: 'Failed to create booking request.' });
  }
};

// Get Single Booking Details
export const getBookingById = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        car: true,
        user: {
          select: { id: true, name: true, email: true, phone: true }
        },
        documents: { select: { id: true, bookingId: true, licenseContentType: true, aadhaarContentType: true, panContentType: true, selfieContentType: true } },
        agreement: true,
        payment: true,
        balancePayment: true,
        invoice: true,
        extensions: { orderBy: { createdAt: 'asc' } }
      }
    });

    if (!booking) {
      return res.status(404).json({ message: 'Booking details not found.' });
    }

    // Role check: Customer can only view their own bookings, admin can view all
    if (req.user?.role === 'CUSTOMER' && booking.userId !== req.user.id.toString()) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    const documents = booking.documents
      ? {
          id: booking.documents.id,
          bookingId: booking.documents.bookingId,
          license: `/api/bookings/${encodeURIComponent(id)}/documents/license`,
          aadhaar: `/api/bookings/${encodeURIComponent(id)}/documents/aadhaar`,
          pan: `/api/bookings/${encodeURIComponent(id)}/documents/pan`,
          selfie: `/api/bookings/${encodeURIComponent(id)}/documents/selfie`,
          licenseContentType: booking.documents.licenseContentType,
          aadhaarContentType: booking.documents.aadhaarContentType,
          panContentType: booking.documents.panContentType,
          selfieContentType: booking.documents.selfieContentType
        }
      : null;

    return res.status(200).json({ booking: { ...booking, documents } });
  } catch (error: any) {
    console.error('Fetch Booking Error:', error);
    return res.status(500).json({ message: 'Failed to retrieve booking information.' });
  }
};

export const getBookingDocument = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id, field: rawField } = req.params;
    if (!Object.prototype.hasOwnProperty.call(KYC_DOCUMENT_FIELDS, rawField)) {
      return res.status(404).json({ message: 'KYC document not found.' });
    }

    const field = rawField as KycDocumentFieldName;
    const booking = await prisma.booking.findUnique({
      where: { id },
      select: { userId: true }
    });
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found.' });
    }
    if (req.user?.role !== 'ADMIN' && booking.userId !== req.user?.id.toString()) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    const document = await prisma.document.findUnique({
      where: { bookingId: id },
      select: {
        [KYC_DOCUMENT_FIELDS[field].legacy]: true,
        [KYC_DOCUMENT_FIELDS[field].data]: true,
        [KYC_DOCUMENT_FIELDS[field].path]: true,
        [KYC_DOCUMENT_FIELDS[field].contentType]: true
      }
    });
    if (!document) {
      return res.status(404).json({ message: 'KYC document not found.' });
    }

    const path = document[KYC_DOCUMENT_FIELDS[field].path];
    const dataValue = document[KYC_DOCUMENT_FIELDS[field].data];
    const legacyValue = document[KYC_DOCUMENT_FIELDS[field].legacy];
    const storedContentType = document[KYC_DOCUMENT_FIELDS[field].contentType] || 'application/octet-stream';

    if (!KYC_CONTENT_TYPES.includes(storedContentType as KycContentType)) {
      return res.status(415).json({ message: 'The stored KYC document has an unsupported file type.' });
    }

    if (path) {
      const signedUrl = await getKycStorageService().createSignedUrl(
        path,
        storedContentType as KycContentType,
        field,
        req.query.download === '1'
      );
      res.setHeader('Cache-Control', 'private, no-store');
      return res.redirect(302, signedUrl);
    }

    let data: Buffer;
    let contentType: string;

    if (dataValue) {
      data = Buffer.from(dataValue);
      contentType = storedContentType;
    } else if (legacyValue) {
      const legacyFile = parseKycFile(undefined, legacyValue);
      if (!legacyFile) {
        return res.status(410).json({ message: 'This legacy document is unavailable. Please contact support.' });
      }
      data = legacyFile.data;
      contentType = legacyFile.contentType;
    } else {
      return res.status(404).json({ message: 'KYC document not found.' });
    }

    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
      return res.status(415).json({ message: 'The stored KYC document has an unsupported file type.' });
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(data);
  } catch (error: unknown) {
    if (error instanceof KycFileValidationError) {
      return res.status(410).json({ message: 'This legacy document is unavailable. Please contact support.' });
    }
    if (error instanceof KycStorageError) {
      console.error('Create KYC document link error:', error.providerError ?? error);
      return res.status(error.statusCode).json({ message: 'Secure document storage is temporarily unavailable.' });
    }
    console.error('Fetch KYC Document Error:', error);
    return res.status(500).json({ message: 'Failed to retrieve KYC document.' });
  }
};

// Get User Active Booking (Bookings not yet completed, rejected, expired, or closed)
export const getUserActiveBooking = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.id.toString();

    const booking = await prisma.booking.findFirst({
      where: {
        userId,
        status: { notIn: ['REJECTED', 'EXPIRED', 'COMPLETED', 'CLOSED'] }
      },
      include: {
        car: true,
        user: { select: { id: true, name: true, email: true, phone: true } },
        payment: true,
        balancePayment: true,
        invoice: true,
        review: true
      },
      orderBy: { createdAt: 'desc' }
    });

    return res.status(200).json({ booking });
  } catch (error: any) {
    console.error('Fetch User Active Booking Error:', error);
    return res.status(500).json({ message: 'Failed to fetch active booking details.' });
  }
};

// Get User Booking History
export const getUserBookingHistory = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.id.toString();

    const bookings = await prisma.booking.findMany({
      where: {
        userId,
        status: { in: ['REJECTED', 'EXPIRED', 'COMPLETED', 'CLOSED'] }
      },
      include: {
        car: true,
        user: { select: { id: true, name: true, email: true, phone: true } },
        payment: true,
        balancePayment: true,
        invoice: true,
        review: true
      },
      orderBy: { fromDate: 'desc' }
    });

    return res.status(200).json({ bookings });
  } catch (error: any) {
    console.error('Fetch User History Error:', error);
    return res.status(500).json({ message: 'Failed to fetch booking history.' });
  }
};

// Admin List Bookings (with Date and Status Filters)
export const getAllBookingsForAdmin = async (req: Request, res: Response) => {
  try {
    const { dateFilter, status, startDate, endDate } = req.query;

    const filters: Prisma.BookingWhereInput = {};

    // Apply Status Filter
    if (typeof status === 'string') {
      filters.status = status as Prisma.BookingWhereInput['status'];
    }

    // Apply Date Filter on pickup Date (fromDate)
    const now = new Date();
    let rangeStart: Date | undefined;
    let rangeEndExclusive: Date | undefined;

    if (dateFilter === 'Today') {
      rangeStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      rangeEndExclusive = new Date(rangeStart);
      rangeEndExclusive.setDate(rangeEndExclusive.getDate() + 1);
    } else if (dateFilter === 'This Week') {
      rangeStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay());
      rangeEndExclusive = new Date(rangeStart);
      rangeEndExclusive.setDate(rangeEndExclusive.getDate() + 7);
    } else if (dateFilter === 'This Month') {
      rangeStart = new Date(now.getFullYear(), now.getMonth(), 1);
      rangeEndExclusive = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    } else if (dateFilter === 'Custom') {
      const parsedStart = parseLocalDate(startDate);
      const parsedEnd = parseLocalDate(endDate);
      if (!parsedStart || !parsedEnd || parsedStart > parsedEnd) {
        return res.status(400).json({ message: 'Choose a valid custom start and end date.' });
      }

      rangeStart = parsedStart;
      rangeEndExclusive = new Date(parsedEnd);
      rangeEndExclusive.setDate(rangeEndExclusive.getDate() + 1);
    } else if (dateFilter !== undefined && dateFilter !== 'All') {
      return res.status(400).json({ message: 'The selected booking date filter is invalid.' });
    }

    if (rangeStart && rangeEndExclusive) {
      filters.fromDate = { gte: rangeStart, lt: rangeEndExclusive };
    }

    const bookings = await prisma.booking.findMany({
      where: filters,
      include: {
        user: { select: { name: true, email: true, phone: true } },
        car: { select: { name: true, pricePerDay: true } },
        payment: true,
        balancePayment: true,
        extensions: true
      },
      orderBy: { createdAt: 'desc' }
    });

    return res.status(200).json({ bookings });
  } catch (error: any) {
    console.error('Fetch Admin Bookings Error:', error);
    return res.status(500).json({ message: 'Failed to load bookings.' });
  }
};

export const exportMonthlyInvoices = async (req: Request, res: Response) => {
  try {
    const month = typeof req.query.month === 'string' ? req.query.month : '';
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ message: 'Month must be provided in YYYY-MM format.' });
    }

    const [year, monthNumber] = month.split('-').map(Number);
    if (year < 2000 || year > 2100) {
      return res.status(400).json({ message: 'Export month must be within the supported year range.' });
    }
    const start = new Date(year, monthNumber - 1, 1);
    const end = new Date(year, monthNumber, 1);
    const [issuedInvoices, legacyPayments] = await Promise.all([
      prisma.invoice.findMany({
        where: { issuedAt: { gte: start, lt: end } },
        include: {
          booking: {
            include: {
              user: { select: { name: true, email: true } },
              car: { select: { name: true, pricePerDay: true } },
              payment: true,
              balancePayment: true
            }
          }
        },
        orderBy: { issuedAt: 'asc' }
      }),
      prisma.payment.findMany({
        where: {
          status: 'COMPLETED',
          createdAt: { gte: start, lt: end }
        },
        include: {
          booking: {
            include: {
              user: { select: { name: true, email: true } },
              car: { select: { name: true, pricePerDay: true } },
              invoice: true,
              balancePayment: true
            }
          }
        }
      })
    ]);
    type InvoiceExportRecord = {
      invoice: {
        id: string;
        invoiceNumber: string;
        issuedAt: Date | null;
        subtotal: number | null;
        discountAmount: number | null;
        taxAmount: number | null;
        totalAmount: number | null;
        dailyRate: number | null;
        rentalDays: number | null;
      };
      booking: {
        id: string;
        fromDate: Date;
        toDate: Date;
        discountType: string | null;
        discountValue: number | null;
        user: { name: string; email: string };
        car: { name: string; pricePerDay: number };
        balancePayment: { amount: number; method: string | null; status: string } | null;
      };
      payment: { createdAt: Date; status: string; method: string; amount: number };
    };
    const invoiceRecords: InvoiceExportRecord[] = issuedInvoices
      .filter(invoice =>
        invoice.booking.payment?.status === 'COMPLETED'
        && (!invoice.booking.balancePayment || invoice.booking.balancePayment.status === 'COMPLETED')
      )
      .map(invoice => ({
        invoice,
        booking: invoice.booking,
        payment: invoice.booking.payment!
      }));
    const invoiceIds = new Set(invoiceRecords.map(record => record.invoice.id));
    for (const payment of legacyPayments) {
      const invoice = payment.booking.invoice;
      if (
        payment.status === 'COMPLETED'
        && (!payment.booking.balancePayment || payment.booking.balancePayment.status === 'COMPLETED')
        && invoice
        && !invoice.issuedAt
        && !invoiceIds.has(invoice.id)
      ) {
        invoiceRecords.push({ invoice, booking: payment.booking, payment });
        invoiceIds.add(invoice.id);
      }
    }
    invoiceRecords.sort((first, second) =>
      (first.invoice.issuedAt || first.payment.createdAt).getTime()
      - (second.invoice.issuedAt || second.payment.createdAt).getTime()
    );

    const escapeCsv = (value: string | number | Date) => {
      let text = value instanceof Date ? value.toISOString() : String(value);
      if (typeof value !== 'number' && /^\s*[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const rows: Array<Array<string | number | Date>> = [
      ['Invoice Number', 'Issue Date', 'Booking ID', 'Customer', 'Email', 'Vehicle', 'Rental Days', 'Daily Rate (INR)', 'Pickup', 'Return', 'Subtotal (INR)', 'Discount (INR)', 'Tax (INR)', 'Total Paid (INR)', 'Payment Method', 'Payment Status']
    ];

    for (const { invoice, booking, payment } of invoiceRecords) {

      const calculated = calculateBookingAmountsForBooking(booking);
      const hasStoredTotal = (invoice.totalAmount ?? 0) > 0;
      const subtotal = invoice.subtotal || calculated.subtotal;
      const discount = hasStoredTotal ? invoice.discountAmount || 0 : calculated.discountAmount;
      const tax = hasStoredTotal ? invoice.taxAmount || 0 : calculated.taxAmount;
      rows.push([
        invoice.invoiceNumber,
        invoice.issuedAt || payment.createdAt,
        booking.id,
        booking.user.name,
        booking.user.email,
        booking.car.name,
        invoice.rentalDays || calculated.days,
        invoice.dailyRate || booking.car.pricePerDay,
        booking.fromDate,
        booking.toDate,
        subtotal,
        discount,
        tax,
        roundCurrency(payment.amount + (booking.balancePayment?.status === 'COMPLETED' ? booking.balancePayment.amount : 0)),
        booking.balancePayment?.status === 'COMPLETED' && booking.balancePayment.method
          ? `${payment.method} + ${booking.balancePayment.method}`
          : payment.method,
        payment.status
      ]);
    }

    const csv = rows.map(row => row.map(escapeCsv).join(',')).join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="fitbros-invoices-${month}.csv"`);
    return res.status(200).send(`\uFEFF${csv}`);
  } catch (error: any) {
    console.error('Export Monthly Invoices Error:', error);
    return res.status(500).json({ message: 'Failed to export monthly invoices.' });
  }
};

// Admin KYC Approve
export const approveBooking = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const initial = await prisma.booking.findUnique({ where: { id }, select: { carId: true } });
    if (!initial) return res.status(404).json({ message: 'Booking not found.' });

    const result = await withCarReservationLock(prisma, initial.carId, async (transaction) => {
      const booking = await transaction.booking.findUnique({ where: { id } });
      if (!booking) return { error: { status: 404, message: 'Booking not found.' } };
      if (booking.status !== 'PENDING_ADMIN_APPROVAL') {
        return { error: { status: 400, message: 'Booking is not in pending approval state.' } };
      }
      if (await hasOverlap(booking.carId, booking.fromDate, booking.toDate, booking.id, transaction.booking)) {
        return {
          error: {
            status: 409,
            message: 'This booking conflicts with another active reservation and cannot be approved.'
          }
        };
      }

      const updated = await transaction.booking.update({
        where: { id },
        data: { status: 'APPROVED_PENDING_PAYMENT' }
      });
      return { booking: updated };
    });

    if ('error' in result && result.error) {
      return res.status(result.error.status).json({ message: result.error.message });
    }

    return res.status(200).json({
      message: 'Booking documents approved successfully. The vehicle remains reserved until payment is confirmed.',
      booking: result.booking
    });
  } catch (error: any) {
    console.error('Approve Booking Error:', error);
    if (error instanceof ReservationCarNotFoundError) {
      return res.status(404).json({ message: 'The booking vehicle was not found.' });
    }
    if (error instanceof ReservationConflictError) {
      return res.status(409).json({ message: error.message });
    }
    return res.status(500).json({ message: 'Failed to approve booking.' });
  }
};

export const reopenExpiredBooking = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const initial = await prisma.booking.findUnique({
      where: { id },
      select: { carId: true }
    });
    if (!initial) {
      return res.status(404).json({ message: 'Booking not found.' });
    }

    const result = await withCarReservationLock(prisma, initial.carId, async (transaction) => {
      const booking = await transaction.booking.findUnique({
        where: { id },
        include: { payment: true }
      });
      if (!booking) {
        return { error: { status: 404, message: 'Booking not found.' } };
      }
      if (booking.status !== 'EXPIRED') {
        return { error: { status: 400, message: 'Only expired bookings can be reopened.' } };
      }

      const now = new Date();
      const restoredStatus = getRestoredBookingStatus(
        booking.payment?.status ?? null,
        booking.fromDate,
        booking.toDate,
        now
      );

      const car = await transaction.car.findUnique({
        where: { id: booking.carId },
        select: { status: true }
      });
      if (!car) {
        return { error: { status: 404, message: 'The booking vehicle was not found.' } };
      }
      if (booking.fromDate > now && car.status !== 'AVAILABLE') {
        return { error: { status: 409, message: 'The vehicle is not available to reopen this booking.' } };
      }
      if (restoredStatus !== 'COMPLETED'
        && await hasOverlap(booking.carId, booking.fromDate, booking.toDate, booking.id, transaction.booking)) {
        return { error: { status: 409, message: 'This booking overlaps another active reservation and cannot be reopened.' } };
      }

      const updated = await transaction.booking.update({
        where: { id },
        data: { status: restoredStatus }
      });
      return { booking: updated, restoredStatus };
    });

    if ('error' in result && result.error) {
      return res.status(result.error.status).json({ message: result.error.message });
    }

    return res.status(200).json({
      message: `Booking restored to ${result.restoredStatus.replace(/_/g, ' ')}.`,
      booking: result.booking
    });
  } catch (error: unknown) {
    console.error('Reopen Expired Booking Error:', error);
    if (error instanceof ReservationCarNotFoundError) {
      return res.status(404).json({ message: 'The booking vehicle was not found.' });
    }
    if (error instanceof ReservationConflictError) {
      return res.status(409).json({ message: error.message });
    }
    return res.status(500).json({ message: 'Failed to reopen expired booking.' });
  }
};

export const setBookingDiscount = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { discountType, discountValue } = req.body;

    if (!['NONE', 'FIXED', 'PERCENTAGE'].includes(discountType) || typeof discountValue !== 'number' || !Number.isFinite(discountValue) || discountValue < 0) {
      return res.status(400).json({ message: 'Provide a valid discount type and non-negative amount.' });
    }
    if (discountType === 'NONE' && discountValue !== 0) {
      return res.status(400).json({ message: 'A no-discount booking must have a discount value of zero.' });
    }
    if (discountType === 'PERCENTAGE' && discountValue > 100) {
      return res.status(400).json({ message: 'Percentage discounts cannot exceed 100%.' });
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, payment: true }
    });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });
    if (booking.status !== 'PENDING_ADMIN_APPROVAL' || booking.payment) {
      return res.status(400).json({ message: 'Discounts can only be changed before approval and before a payment is started.' });
    }

    const amounts = calculateBookingAmounts(booking.car.pricePerDay, booking.fromDate, booking.toDate, discountType, discountValue);
    if (discountType === 'FIXED' && discountValue > amounts.subtotal) {
      return res.status(400).json({ message: 'Fixed discount cannot exceed the rental subtotal.' });
    }
    if (booking.advanceAmount !== null) {
      const remainingAmount = roundCurrency(amounts.totalAmount - booking.advanceAmount);
      if (remainingAmount < 0 || (remainingAmount > 0 && remainingAmount < 1)) {
        return res.status(400).json({ message: 'The discounted total must be at least ₹1 above the current advance, or exactly match it.' });
      }
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: { discountType, discountValue, discountAmount: amounts.discountAmount },
      include: { car: true, payment: true, invoice: true }
    });
    return res.status(200).json({ message: 'Booking discount saved.', booking: updated, amounts });
  } catch (error: any) {
    console.error('Set Booking Discount Error:', error);
    return res.status(500).json({ message: 'Failed to save booking discount.' });
  }
};

export const setBookingAdvance = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { advanceAmount } = req.body as { advanceAmount?: unknown };

    if (advanceAmount !== null && (
      typeof advanceAmount !== 'number'
      || !Number.isFinite(advanceAmount)
      || advanceAmount <= 0
      || Math.abs(advanceAmount - roundCurrency(advanceAmount)) > 0.000001
    )) {
      return res.status(400).json({ message: 'Advance must be a positive INR amount, or null to require full payment.' });
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, payment: true }
    });
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found.' });
    }
    if (booking.status !== 'PENDING_ADMIN_APPROVAL' || booking.payment) {
      return res.status(400).json({ message: 'Advance payment can only be set before approval and before payment begins.' });
    }

    const amounts = calculateBookingAmountsForBooking(booking);
    if (advanceAmount !== null) {
      const remainingAmount = roundCurrency(amounts.totalAmount - advanceAmount);
      if (remainingAmount < 0) {
        return res.status(400).json({ message: 'Advance cannot exceed the final discounted, tax-inclusive booking total.' });
      }
      if (remainingAmount > 0 && remainingAmount < 1) {
        return res.status(400).json({ message: 'The remaining balance must be at least ₹1 for online payment.' });
      }
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: { advanceAmount },
      include: { car: true, payment: true, balancePayment: true, invoice: true }
    });

    return res.status(200).json({
      message: advanceAmount === null
        ? 'Full payment before the trip is required.'
        : 'Advance amount saved. The remaining balance will be due after the trip is completed.',
      booking: updated,
      amounts: {
        totalAmount: amounts.totalAmount,
        advanceAmount: advanceAmount ?? amounts.totalAmount,
        balanceAmount: roundCurrency(amounts.totalAmount - (advanceAmount ?? amounts.totalAmount))
      }
    });
  } catch (error: unknown) {
    console.error('Set Booking Advance Error:', error);
    return res.status(500).json({ message: 'Failed to save the advance amount.' });
  }
};

// Admin KYC Reject
export const rejectBooking = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const booking = await prisma.booking.findUnique({ where: { id } });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });

    if (booking.status !== 'PENDING_ADMIN_APPROVAL') {
      return res.status(400).json({ message: 'Booking is not in pending approval state.' });
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: { status: 'REJECTED' }
    });

    return res.status(200).json({ message: 'Booking documents rejected successfully.', booking: updated });
  } catch (error: any) {
    console.error('Reject Booking Error:', error);
    return res.status(500).json({ message: 'Failed to reject booking.' });
  }
};

// Delete Booking and its related KYC, agreement, payment, and invoice records (Admin Only)
export const deleteBooking = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const booking = await prisma.booking.findUnique({ where: { id }, select: { id: true } });

    if (!booking) {
      return res.status(404).json({ message: 'Booking not found.' });
    }

    await prisma.$transaction([
      prisma.document.deleteMany({ where: { bookingId: id } }),
      prisma.agreement.deleteMany({ where: { bookingId: id } }),
      prisma.payment.deleteMany({ where: { bookingId: id } }),
      prisma.balancePayment.deleteMany({ where: { bookingId: id } }),
      prisma.invoice.deleteMany({ where: { bookingId: id } }),
      prisma.booking.delete({ where: { id } })
    ]);

    return res.status(200).json({ message: 'Booking and its related records were deleted.' });
  } catch (error: any) {
    console.error('Delete Booking Error:', error);
    return res.status(500).json({ message: 'Failed to delete booking.' });
  }
};

// Process Dummy Payment (Customer)
export const processPayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { method } = req.body;

    if (!method) {
      return res.status(400).json({ message: 'Payment method is required.' });
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, payment: true }
    });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });

    if (booking.status !== 'APPROVED_PENDING_PAYMENT') {
      return res.status(400).json({ message: 'Booking must be approved by admin prior to payment.' });
    }

    if (booking.payment) {
      return res.status(400).json({ message: 'A payment method has already been selected for this booking.' });
    }

    if (method !== 'Cash') {
      return res.status(400).json({ message: 'Online payments must be processed through Razorpay checkout.' });
    }

    const amounts = calculateBookingAmountsForBooking(booking);
    const initialPaymentAmount = getInitialPaymentAmount(booking, amounts.totalAmount);
    const payment = await prisma.payment.create({
      data: {
        bookingId: id,
        method,
        amount: initialPaymentAmount,
        status: 'PENDING'
      }
    });
    const updatedBooking = { ...booking, payment, invoice: null };

    return res.status(200).json({
      message: 'Cash payment choice logged. Booking is pending admin verification of cash.',
      booking: updatedBooking
    });
  } catch (error: any) {
    console.error('Payment Processing Error:', error);
    return res.status(500).json({ message: 'Failed to process payment.' });
  }
};

// Confirm Cash Payment (Admin Only)
export const confirmCashPayment = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, payment: true, invoice: true }
    });

    if (!booking || !booking.payment) {
      return res.status(404).json({ message: 'Booking or payment log not found.' });
    }

    if (booking.payment.method !== 'Cash') {
      return res.status(400).json({ message: 'This booking is not set to Cash payment.' });
    }

    if (booking.status !== 'APPROVED_PENDING_PAYMENT' || booking.payment.status !== 'PENDING') {
      return res.status(400).json({ message: 'This cash payment is no longer awaiting confirmation.' });
    }

    if (await hasOverlap(booking.carId, booking.fromDate, booking.toDate, booking.id)) {
      return res.status(409).json({ message: 'This booking now conflicts with another active reservation and cannot be confirmed.' });
    }

    const amounts = calculateBookingAmountsForBooking(booking);
    const initialPaymentAmount = getInitialPaymentAmount(booking, amounts.totalAmount);
    const balancePaymentAmount = getBalancePaymentAmount(booking, amounts.totalAmount);

    const updated = await prisma.booking.update({
      where: { id },
      data: {
        status: 'CONFIRMED',
        payment: {
          update: {
            amount: initialPaymentAmount,
            status: 'COMPLETED'
          }
        },
        ...getBalancePaymentCreate(booking, amounts),
        ...(balancePaymentAmount === 0 && !booking.invoice && {
          invoice: {
            create: {
              invoiceNumber: createInvoiceNumber(),
              ...getInvoiceData(amounts)
            }
          }
        })
      },
      include: { payment: true, balancePayment: true, invoice: true }
    });

    return res.status(200).json({ message: 'Cash payment confirmed. Booking status updated to Confirmed.', booking: updated });
  } catch (error: any) {
    console.error('Confirm Cash Payment Error:', error);
    return res.status(500).json({ message: 'Failed to confirm cash receipt.' });
  }
};

// Record payment received outside the online checkout flow (Admin Only)
export const markPaymentReceived = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { method } = req.body;
    const supportedMethods = ['Cash', 'UPI', 'Card', 'NetBanking', 'Wallet', 'Other'];

    if (typeof method !== 'string' || !supportedMethods.includes(method)) {
      return res.status(400).json({ message: 'Select a valid payment method.' });
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, payment: true, invoice: true }
    });

    if (!booking) {
      return res.status(404).json({ message: 'Booking not found.' });
    }

    if (booking.status !== 'APPROVED_PENDING_PAYMENT') {
      return res.status(400).json({ message: 'Only approved bookings awaiting payment can be marked as paid.' });
    }

    if (booking.payment?.status === 'COMPLETED') {
      return res.status(400).json({ message: 'Payment has already been completed for this booking.' });
    }

    if (await hasOverlap(booking.carId, booking.fromDate, booking.toDate, booking.id)) {
      return res.status(409).json({ message: 'This booking conflicts with another active reservation and cannot be confirmed.' });
    }

    const amounts = calculateBookingAmountsForBooking(booking);
    const initialPaymentAmount = getInitialPaymentAmount(booking, amounts.totalAmount);
    const balancePaymentAmount = getBalancePaymentAmount(booking, amounts.totalAmount);

    const updated = await prisma.booking.update({
      where: { id },
      data: {
        status: 'CONFIRMED',
        payment: booking.payment
          ? {
              update: {
                method,
                amount: initialPaymentAmount,
                status: 'COMPLETED'
              }
            }
          : {
              create: {
                method,
                amount: initialPaymentAmount,
                status: 'COMPLETED'
              }
            },
        ...getBalancePaymentCreate(booking, amounts),
        ...(balancePaymentAmount === 0 && !booking.invoice && {
          invoice: {
            create: { invoiceNumber: createInvoiceNumber(), ...getInvoiceData(amounts) }
          }
        })
      },
      include: { payment: true, balancePayment: true, invoice: true }
    });

    return res.status(200).json({
      message: 'Payment recorded and booking confirmed successfully.',
      booking: updated
    });
  } catch (error: any) {
    console.error('Mark Payment Received Error:', error);
    return res.status(500).json({ message: 'Failed to record payment.' });
  }
};

// Start Trip (Admin Only)
export const startTrip = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const booking = await prisma.booking.findUnique({ where: { id } });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });

    if (booking.status !== 'CONFIRMED') {
      return res.status(400).json({ message: 'Booking must be CONFIRMED before starting trip.' });
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: { status: 'ACTIVE' }
    });

    return res.status(200).json({ message: 'Trip successfully marked as ACTIVE.', booking: updated });
  } catch (error: any) {
    console.error('Start Trip Error:', error);
    return res.status(500).json({ message: 'Failed to start trip.' });
  }
};

export const extendTrip = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const additionalDays: unknown = req.body?.additionalDays;

    if (!Number.isInteger(additionalDays) || (additionalDays as number) < 1 || (additionalDays as number) > 365) {
      return res.status(400).json({ message: 'Additional days must be a whole number between 1 and 365.' });
    }

    const initial = await prisma.booking.findUnique({ where: { id }, select: { carId: true } });
    if (!initial) {
      return res.status(404).json({ message: 'Booking not found.' });
    }

    const result = await withCarReservationLock(prisma, initial.carId, async (transaction) => {
      const booking = await transaction.booking.findUnique({
        where: { id },
        include: { car: true }
      });

      if (!booking) {
        return { error: { status: 404, message: 'Booking not found.' } };
      }

      if (booking.status !== 'ACTIVE') {
        return { error: { status: 400, message: 'Only ACTIVE trips can be extended.' } };
      }

      const extendedToDate = new Date(booking.toDate.getTime() + (additionalDays as number) * DAY_IN_MILLISECONDS);
      const conflict = await transaction.booking.findFirst({
        where: {
          carId: booking.carId,
          ...getReservationOverlapWhere(booking.toDate, extendedToDate, booking.id)
        },
        select: { id: true }
      });

      if (conflict) {
        return {
          error: {
            status: 409,
            message: 'The car has another reservation during the requested extension period.'
          }
        };
      }

      const subtotal = roundCurrency(booking.car.pricePerDay * (additionalDays as number));
      const taxAmount = roundCurrency(subtotal * 0.05);
      const totalAmount = roundCurrency(subtotal + taxAmount);
      const extension = await transaction.bookingExtension.create({
        data: {
          bookingId: booking.id,
          previousToDate: booking.toDate,
          extendedToDate,
          additionalDays: additionalDays as number,
          dailyRate: booking.car.pricePerDay,
          subtotal,
          taxAmount,
          totalAmount
        }
      });
      const updatedBooking = await transaction.booking.update({
        where: { id: booking.id },
        data: { toDate: extendedToDate },
        include: {
          car: true,
          payment: true,
          invoice: true,
          extensions: { orderBy: { createdAt: 'asc' } }
        }
      });

      return { booking: updatedBooking, extension };
    });

    if ('error' in result && result.error) {
      return res.status(result.error.status).json({ message: result.error.message });
    }

    return res.status(200).json({
      message: `Trip extended by ${result.extension.additionalDays} day(s). Collect ₹${result.extension.totalAmount.toFixed(2)} separately.`,
      booking: result.booking,
      extension: result.extension
    });
  } catch (error: unknown) {
    console.error('Extend Trip Error:', error);
    if (error instanceof ReservationCarNotFoundError) {
      return res.status(404).json({ message: 'The booking vehicle was not found.' });
    }
    if (error instanceof ReservationConflictError) {
      return res.status(409).json({ message: error.message });
    }
    return res.status(500).json({ message: 'Failed to extend trip.' });
  }
};

export const markTripExtensionPaid = async (req: Request, res: Response) => {
  try {
    const { id, extensionId } = req.params;
    const method: unknown = req.body?.method;
    const validMethods = ['Cash', 'UPI', 'Card', 'NetBanking', 'Wallet', 'EMI', 'PayLater', 'Other'];

    if (typeof method !== 'string' || !validMethods.includes(method)) {
      return res.status(400).json({ message: 'Select a valid payment method for the extension charge.' });
    }

    const extension = await prisma.bookingExtension.findFirst({
      where: { id: extensionId, bookingId: id }
    });
    if (!extension) {
      return res.status(404).json({ message: 'Trip extension not found.' });
    }
    if (extension.paymentStatus === 'PAID') {
      return res.status(409).json({ message: 'This trip extension has already been marked as paid.' });
    }

    const updated = await prisma.bookingExtension.updateMany({
      where: { id: extension.id, paymentStatus: 'DUE' },
      data: {
        paymentStatus: 'PAID',
        paymentMethod: method,
        paidAt: new Date()
      }
    });
    if (updated.count === 0) {
      return res.status(409).json({ message: 'This trip extension has already been marked as paid.' });
    }

    return res.status(200).json({ message: 'Extension charge marked as paid.' });
  } catch (error: unknown) {
    console.error('Mark Trip Extension Paid Error:', error);
    return res.status(500).json({ message: 'Failed to update extension payment status.' });
  }
};

// End Trip (Admin Only)
export const endTrip = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const booking = await prisma.booking.findUnique({ where: { id } });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });

    if (booking.status !== 'ACTIVE') {
      return res.status(400).json({ message: 'Booking must be ACTIVE to mark as COMPLETED.' });
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: { status: 'COMPLETED' }
    });

    return res.status(200).json({ message: 'Trip marked as COMPLETED.', booking: updated });
  } catch (error: any) {
    console.error('End Trip Error:', error);
    return res.status(500).json({ message: 'Failed to end trip.' });
  }
};

// Close Booking & Move to Past Bookings Archive (Admin Only)
export const closeBooking = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const booking = await prisma.booking.findUnique({ where: { id } });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });

    if (booking.status !== 'COMPLETED') {
      return res.status(400).json({ message: 'Booking must be COMPLETED (trip ended) before check-in closure.' });
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: { status: 'CLOSED' }
    });

    return res.status(200).json({ message: 'Booking successfully closed and archived.', booking: updated });
  } catch (error: any) {
    console.error('Close Booking Error:', error);
    return res.status(500).json({ message: 'Failed to close and archive booking.' });
  }
};

// Dynamic Notification Engine
export const getUserNotifications = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.id.toString();
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    // Fetch all bookings for user
    const bookings = await prisma.booking.findMany({
      where: { userId },
      include: { car: true },
      orderBy: { updatedAt: 'desc' }
    });

    const notifications = [];

    for (const b of bookings) {
      if (b.status === 'PENDING_ADMIN_APPROVAL') {
        notifications.push({
          id: `${b.id}-submit`,
          type: 'submitted',
          title: 'Booking Request Submitted',
          message: `Your booking request for the ${b.car.name} has been submitted for admin verification.`,
          date: b.createdAt
        });
      } else if (b.status === 'APPROVED_PENDING_PAYMENT') {
        notifications.push({
          id: `${b.id}-approved`,
          type: 'approved',
          title: 'Booking Approved',
          message: `Congratulations! Your booking request for the ${b.car.name} has been approved. Please unlock by completing payment.`,
          date: b.updatedAt
        });
      } else if (b.status === 'REJECTED') {
        notifications.push({
          id: `${b.id}-rejected`,
          type: 'rejected',
          title: 'Booking KYC Rejected',
          message: `Unfortunately, your booking request for the ${b.car.name} was rejected. Please verify documents.`,
          date: b.updatedAt
        });
      } else if (b.status === 'EXPIRED') {
        notifications.push({
          id: `${b.id}-expired`,
          type: 'expired',
          title: 'Booking Hold Expired',
          message: `The reservation hold for the ${b.car.name} expired. Please check availability and submit a new request.`,
          date: b.updatedAt
        });
      } else if (b.status === 'CONFIRMED') {
        notifications.push({
          id: `${b.id}-paid`,
          type: 'confirmed',
          title: 'Payment Received',
          message: `Payment received successfully! Your booking for the ${b.car.name} is now CONFIRMED.`,
          date: b.updatedAt
        });
      } else if (b.status === 'ACTIVE') {
        notifications.push({
          id: `${b.id}-active`,
          type: 'active',
          title: 'Trip Active',
          message: `Your rental session for the ${b.car.name} is now ACTIVE. Safe driving!`,
          date: b.updatedAt
        });
      } else if (b.status === 'COMPLETED') {
        notifications.push({
          id: `${b.id}-completed`,
          type: 'completed',
          title: 'Trip Completed',
          message: `Your rental session for the ${b.car.name} has completed. Pending admin return checkout check.`,
          date: b.updatedAt
        });
      } else if (b.status === 'CLOSED') {
        notifications.push({
          id: `${b.id}-closed`,
          type: 'closed',
          title: 'Booking Closed',
          message: `Your booking for the ${b.car.name} has been successfully closed. Thank you!`,
          date: b.updatedAt
        });
      }
    }

    return res.status(200).json({ notifications });
  } catch (error: any) {
    console.error('Fetch User Notifications Error:', error);
    return res.status(500).json({ message: 'Failed to fetch user notifications.' });
  }
};

// Admin Notifications API
export const getAdminNotifications = async (req: Request, res: Response) => {
  try {
    const bookings = await prisma.booking.findMany({
      include: {
        user: { select: { name: true } },
        car: { select: { name: true } }
      },
      orderBy: { updatedAt: 'desc' },
      take: 20
    });

    const notifications = [];

    for (const b of bookings) {
      if (b.status === 'PENDING_ADMIN_APPROVAL') {
        notifications.push({
          id: `${b.id}-admin-new`,
          title: 'New Booking Request',
          message: `New booking request submitted by ${b.user.name} for the ${b.car.name}.`,
          date: b.createdAt
        });
      } else if (b.status === 'CONFIRMED') {
        notifications.push({
          id: `${b.id}-admin-pay`,
          title: 'Payment Completed',
          message: `Booking #${b.id.substring(18)} paid by ${b.user.name} for ${b.car.name}.`,
          date: b.updatedAt
        });
      } else if (b.status === 'COMPLETED') {
        notifications.push({
          id: `${b.id}-admin-end`,
          title: 'Trip Completed',
          message: `Vehicle ${b.car.name} returned by ${b.user.name}. Ready for return confirmation check.`,
          date: b.updatedAt
        });
      }
    }

    return res.status(200).json({ notifications });
  } catch (error: any) {
    console.error('Fetch Admin Notifications Error:', error);
    return res.status(500).json({ message: 'Failed to load notifications.' });
  }
};

// Create Razorpay Order (Customer)
export const createRazorpayOrder = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id.toString();

    if (!userId) return res.status(401).json({ message: 'User unauthorized.' });

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, payment: true }
    });

    if (!booking) {
      return res.status(404).json({ message: 'Booking not found.' });
    }

    if (booking.userId !== userId) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    if (booking.status !== 'APPROVED_PENDING_PAYMENT') {
      return res.status(400).json({ message: 'Booking must be approved by admin prior to payment.' });
    }

    if (booking.payment) {
      return res.status(400).json({ message: 'A payment method has already been selected for this booking.' });
    }

    const razorpayConfigError = getRazorpayConfigError();
    if (razorpayConfigError) {
      return res.status(500).json({ message: razorpayConfigError });
    }

    const amounts = calculateBookingAmountsForBooking(booking);
    const totalAmount = getInitialPaymentAmount(booking, amounts.totalAmount);

    // Razorpay orders expect the amount in paise (1 INR = 100 Paise)
    const amountInPaise = Math.round(totalAmount * 100);

    if (amountInPaise < 100) {
      return res.status(400).json({ message: 'Razorpay order amount must be at least 100 paise.' });
    }

    const options = {
      amount: amountInPaise,
      currency: 'INR',
      receipt: booking.id
    };

    const order = await razorpay.orders.create(options);

    return res.status(200).json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: razorpayKeyId,
      mode: razorpayMode
    });
  } catch (error: any) {
    console.error('Create Razorpay Order Error:', error);
    return res.status(500).json({ message: 'Failed to initiate Razorpay order.' });
  }
};

// Verify Razorpay Payment (Customer)
export const verifyRazorpayPayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const {
      razorpay_payment_id,
      razorpay_order_id,
      razorpay_signature,
      payment_method,
      method,
      paymentMethod
    } = req.body;

    if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({ message: 'Missing Razorpay payment parameters.' });
    }
    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, payment: true }
    });

    if (!booking) {
      return res.status(404).json({ message: 'Booking not found.' });
    }

    if (booking.status !== 'APPROVED_PENDING_PAYMENT') {
      return res.status(400).json({ message: 'Booking is not in approved pending payment state.' });
    }

    if (booking.payment) {
      return res.status(400).json({ message: 'A payment method has already been selected for this booking.' });
    }

    const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
    if (!keySecret) {
      return res.status(500).json({ message: 'Razorpay secret is missing. Check the backend environment configuration.' });
    }

    // Create HMAC SHA256 signature
    const hmac = crypto.createHmac('sha256', keySecret);
    hmac.update(razorpay_order_id + '|' + razorpay_payment_id);
    const generatedSignature = hmac.digest('hex');

    if (generatedSignature !== razorpay_signature) {
      return res.status(400).json({ message: 'Payment signature verification failed. Transaction tampered.' });
    }

    if (await hasOverlap(booking.carId, booking.fromDate, booking.toDate, booking.id)) {
      console.error('Verified payment conflicts with another reservation; manual refund review required.', {
        bookingId: id,
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id
      });
      return res.status(409).json({ message: 'Payment was received, but this booking now conflicts with another reservation. Please contact support for assistance.' });
    }

    const amounts = calculateBookingAmountsForBooking(booking);
    const initialPaymentAmount = getInitialPaymentAmount(booking, amounts.totalAmount);
    const balancePaymentAmount = getBalancePaymentAmount(booking, amounts.totalAmount);

    let resolvedPaymentMethod = normalizeRazorpayMethod(payment_method || method || paymentMethod);

    try {
      const razorpayPaymentDetails = await razorpay.payments.fetch(razorpay_payment_id);
      if (razorpayPaymentDetails?.method) {
        resolvedPaymentMethod = normalizeRazorpayMethod(razorpayPaymentDetails.method);
      }
    } catch (fetchError) {
      console.warn('Razorpay payment fetch failed; falling back to request-derived method.', fetchError);
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: {
        status: 'CONFIRMED',
        payment: {
          create: {
            method: resolvedPaymentMethod,
            amount: initialPaymentAmount,
            status: 'COMPLETED'
          }
        },
        ...getBalancePaymentCreate(booking, amounts),
        ...(balancePaymentAmount === 0 && {
          invoice: {
          create: {
            invoiceNumber: createInvoiceNumber(),
            ...getInvoiceData(amounts)
          }
          }
        })
      },
      include: { payment: true, balancePayment: true, invoice: true }
    });

    if (updated.payment) {
      console.log('Razorpay payment verified for booking', id, {
        method: updated.payment.method,
        amount: updated.payment.amount,
        status: updated.payment.status,
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id
      });
    }

    return res.status(200).json({
      message: 'Payment verified and booking confirmed successfully.',
      booking: updated
    });
  } catch (error: any) {
    console.error('Verify Razorpay Payment Error:', error);
    return res.status(500).json({ message: 'Failed to verify payment.' });
  }
};

export const createBalanceRazorpayOrder = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id.toString();
    if (!userId) return res.status(401).json({ message: 'User unauthorized.' });

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { balancePayment: true }
    });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });
    if (booking.userId !== userId) return res.status(403).json({ message: 'Access denied.' });
    if (booking.status !== 'COMPLETED' && booking.status !== 'CLOSED') {
      return res.status(400).json({ message: 'The remaining balance can only be paid after the trip is completed.' });
    }
    if (!booking.balancePayment || booking.balancePayment.status !== 'PENDING') {
      return res.status(409).json({ message: 'There is no outstanding balance for this booking.' });
    }

    const razorpayConfigError = getRazorpayConfigError();
    if (razorpayConfigError) {
      return res.status(500).json({ message: razorpayConfigError });
    }

    const amountInPaise = Math.round(booking.balancePayment.amount * 100);
    if (amountInPaise < 100) {
      return res.status(400).json({ message: 'Balance payments must be at least ₹1. Please contact the admin to arrange payment.' });
    }

    const order = await razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: `${booking.id}-balance`
    });

    await prisma.balancePayment.update({
      where: { id: booking.balancePayment.id },
      data: { razorpayOrderId: order.id }
    });

    return res.status(200).json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: razorpayKeyId,
      mode: razorpayMode
    });
  } catch (error: unknown) {
    console.error('Create Balance Razorpay Order Error:', error);
    return res.status(500).json({ message: 'Failed to initiate balance payment.' });
  }
};

export const verifyBalanceRazorpayPayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id.toString();
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body as {
      razorpay_payment_id?: unknown;
      razorpay_order_id?: unknown;
      razorpay_signature?: unknown;
    };

    if (!userId) return res.status(401).json({ message: 'User unauthorized.' });
    if (typeof razorpay_payment_id !== 'string' || typeof razorpay_order_id !== 'string' || typeof razorpay_signature !== 'string') {
      return res.status(400).json({ message: 'Missing Razorpay payment parameters.' });
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, invoice: true, balancePayment: true }
    });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });
    if (booking.userId !== userId) return res.status(403).json({ message: 'Access denied.' });
    if (booking.status !== 'COMPLETED' && booking.status !== 'CLOSED') {
      return res.status(400).json({ message: 'The remaining balance can only be paid after the trip is completed.' });
    }
    if (!booking.balancePayment || booking.balancePayment.status !== 'PENDING') {
      return res.status(409).json({ message: 'There is no outstanding balance for this booking.' });
    }
    if (booking.balancePayment.razorpayOrderId !== razorpay_order_id) {
      return res.status(400).json({ message: 'Razorpay order does not match the outstanding balance.' });
    }

    const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
    if (!keySecret) {
      return res.status(500).json({ message: 'Razorpay secret is missing. Check the backend environment configuration.' });
    }

    const hmac = crypto.createHmac('sha256', keySecret);
    hmac.update(`${razorpay_order_id}|${razorpay_payment_id}`);
    const generatedSignature = hmac.digest('hex');
    if (generatedSignature !== razorpay_signature) {
      return res.status(400).json({ message: 'Payment signature verification failed.' });
    }

    const [orderDetails, paymentDetails] = await Promise.all([
      razorpay.orders.fetch(razorpay_order_id),
      razorpay.payments.fetch(razorpay_payment_id)
    ]);
    const expectedAmount = Math.round(booking.balancePayment.amount * 100);
    if (orderDetails.amount !== expectedAmount || orderDetails.currency !== 'INR'
      || paymentDetails.order_id !== razorpay_order_id || paymentDetails.amount !== expectedAmount
      || paymentDetails.currency !== 'INR'
      || paymentDetails.status !== 'captured') {
      return res.status(400).json({ message: 'Razorpay payment does not match the outstanding balance.' });
    }

    const amounts = calculateBookingAmountsForBooking(booking);
    const method = normalizeRazorpayMethod(paymentDetails.method);
    const result = await prisma.$transaction(async (transaction) => {
      const updated = await transaction.balancePayment.updateMany({
        where: {
          id: booking.balancePayment!.id,
          status: 'PENDING',
          razorpayOrderId: razorpay_order_id
        },
        data: {
          status: 'COMPLETED',
          method,
          razorpayPaymentId: razorpay_payment_id,
          paidAt: new Date()
        }
      });
      if (updated.count === 0) {
        return false;
      }

      if (!booking.invoice) {
        await transaction.invoice.create({
          data: {
            bookingId: booking.id,
            invoiceNumber: createInvoiceNumber(),
            ...getBalanceInvoiceData(booking.balancePayment!, amounts)
          }
        });
      }
      return true;
    });

    if (!result) {
      return res.status(409).json({ message: 'The outstanding balance has already been paid.' });
    }

    return res.status(200).json({ message: 'Remaining balance paid and invoice issued.' });
  } catch (error: unknown) {
    console.error('Verify Balance Razorpay Payment Error:', error);
    return res.status(500).json({ message: 'Failed to verify balance payment.' });
  }
};

export const markBalancePaymentReceived = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { method } = req.body as { method?: unknown };
    const supportedMethods = ['Cash', 'UPI', 'Card', 'NetBanking', 'Wallet', 'Other'];
    if (typeof method !== 'string' || !supportedMethods.includes(method)) {
      return res.status(400).json({ message: 'Select a valid payment method.' });
    }

    const booking = await prisma.booking.findUnique({
      where: { id },
      include: { car: true, invoice: true, balancePayment: true }
    });
    if (!booking) return res.status(404).json({ message: 'Booking not found.' });
    if (booking.status !== 'COMPLETED' && booking.status !== 'CLOSED') {
      return res.status(400).json({ message: 'The remaining balance can only be collected after the trip is completed.' });
    }
    if (!booking.balancePayment || booking.balancePayment.status !== 'PENDING') {
      return res.status(409).json({ message: 'There is no outstanding balance for this booking.' });
    }

    const amounts = calculateBookingAmountsForBooking(booking);
    const result = await prisma.$transaction(async (transaction) => {
      const updated = await transaction.balancePayment.updateMany({
        where: { id: booking.balancePayment!.id, status: 'PENDING' },
        data: { status: 'COMPLETED', method, paidAt: new Date() }
      });
      if (updated.count === 0) return false;

      if (!booking.invoice) {
        await transaction.invoice.create({
          data: {
            bookingId: booking.id,
            invoiceNumber: createInvoiceNumber(),
            ...getBalanceInvoiceData(booking.balancePayment!, amounts)
          }
        });
      }
      return true;
    });
    if (!result) {
      return res.status(409).json({ message: 'The outstanding balance has already been collected.' });
    }

    return res.status(200).json({ message: 'Remaining balance recorded and invoice issued.' });
  } catch (error: unknown) {
    console.error('Mark Balance Payment Received Error:', error);
    return res.status(500).json({ message: 'Failed to record the remaining balance.' });
  }
};
