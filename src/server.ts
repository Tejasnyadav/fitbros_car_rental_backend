import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';

// Import Controllers & Middlewares
import {
  register,
  userLogin,
  adminLogin,
  getProfile,
  getAdminProfile,
  getSessionProfile,
  logout
} from './controllers/authController';

import {
  createCar,
  getAllCarsForAdmin,
  updateCar,
  deleteCar,
  getCarsForUser
} from './controllers/carController';

import {
  createBooking,
  deleteBooking,
  getBookingById,
  getBookingDocument,
  getUserActiveBooking,
  getUserBookingHistory,
  getAllBookingsForAdmin,
  approveBooking,
  reopenExpiredBooking,
  rejectBooking,
  processPayment,
  confirmCashPayment,
  markPaymentReceived,
  startTrip,
  extendTrip,
  markTripExtensionPaid,
  endTrip,
  closeBooking,
  getUserNotifications,
  getAdminNotifications,
  createRazorpayOrder,
  verifyRazorpayPayment,
  setBookingDiscount,
  setBookingAdvance,
  markBalancePaymentReceived,
  createBalanceRazorpayOrder,
  verifyBalanceRazorpayPayment,
  exportMonthlyInvoices
} from './controllers/bookingController';

import { getDashboardStats } from './controllers/dashboardController';
import {
  getAdminCarReviews,
  getPublicCarReviews,
  moderateCarReview,
  submitBookingReview
} from './controllers/reviewController';
import { authenticateJWT, authenticateAdminJWT, authenticateAnyJWT, authenticateSessions, requireRole } from './middleware/auth';
import { parseKycUploads } from './middleware/kycUpload';
import { parseCarImageUpload } from './middleware/carImageUpload';

dotenv.config();

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:3000',
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '12mb' }));
app.use(cookieParser());

// REST Router mapping

// 1. Auth Routing
app.post('/api/auth/register', register);
app.post('/api/auth/login', userLogin);
app.post('/api/auth/admin-login', adminLogin);
app.post('/api/auth/logout', logout);
app.get('/api/auth/profile', authenticateJWT, getProfile);
app.get('/api/auth/admin-profile', authenticateAdminJWT, getAdminProfile);
app.get('/api/auth/session', authenticateSessions, getSessionProfile);

// 2. Public / Catalog Search
app.get('/api/cars', getCarsForUser);
app.get('/api/cars/:id/reviews', getPublicCarReviews);

// 3. User Bookings
app.post('/api/bookings', authenticateJWT, requireRole(['CUSTOMER']), parseKycUploads, createBooking);
app.post('/api/bookings/:id/review', authenticateJWT, requireRole(['CUSTOMER']), submitBookingReview);
app.get('/api/bookings/active', authenticateJWT, requireRole(['CUSTOMER']), getUserActiveBooking);
app.get('/api/bookings/history', authenticateJWT, requireRole(['CUSTOMER']), getUserBookingHistory);
app.get('/api/bookings/:id/documents/:field', authenticateAnyJWT, getBookingDocument);
app.get('/api/bookings/:id', authenticateAnyJWT, getBookingById);
app.post('/api/bookings/:id/payment', authenticateJWT, requireRole(['CUSTOMER']), processPayment);
app.post('/api/bookings/:id/razorpay-order', authenticateJWT, requireRole(['CUSTOMER']), createRazorpayOrder);
app.post('/api/bookings/:id/verify-payment', authenticateJWT, requireRole(['CUSTOMER']), verifyRazorpayPayment);
app.post('/api/bookings/:id/balance/razorpay-order', authenticateJWT, requireRole(['CUSTOMER']), createBalanceRazorpayOrder);
app.post('/api/bookings/:id/balance/verify-payment', authenticateJWT, requireRole(['CUSTOMER']), verifyBalanceRazorpayPayment);

// 4. Notifications
app.get('/api/notifications/user', authenticateJWT, requireRole(['CUSTOMER']), getUserNotifications);
app.get('/api/notifications/admin', authenticateAdminJWT, getAdminNotifications);

// 5. Admin Routing (All protected by isolated Admin JWT Auth)
app.post('/api/admin/cars', authenticateAdminJWT, parseCarImageUpload, createCar);
app.get('/api/admin/cars', authenticateAdminJWT, getAllCarsForAdmin);
app.put('/api/admin/cars/:id', authenticateAdminJWT, parseCarImageUpload, updateCar);
app.delete('/api/admin/cars/:id', authenticateAdminJWT, deleteCar);

app.get('/api/admin/reviews', authenticateAdminJWT, getAdminCarReviews);
app.put('/api/admin/reviews/:id/moderation', authenticateAdminJWT, moderateCarReview);

app.get('/api/admin/bookings', authenticateAdminJWT, getAllBookingsForAdmin);
app.get('/api/admin/invoices/export', authenticateAdminJWT, exportMonthlyInvoices);
app.put('/api/admin/bookings/:id/discount', authenticateAdminJWT, setBookingDiscount);
app.put('/api/admin/bookings/:id/advance', authenticateAdminJWT, setBookingAdvance);
app.post('/api/admin/bookings/:id/balance/mark-paid', authenticateAdminJWT, markBalancePaymentReceived);
app.delete('/api/admin/bookings/:id', authenticateAdminJWT, deleteBooking);
app.post('/api/admin/bookings/:id/approve', authenticateAdminJWT, approveBooking);
app.post('/api/admin/bookings/:id/reopen', authenticateAdminJWT, reopenExpiredBooking);
app.post('/api/admin/bookings/:id/reject', authenticateAdminJWT, rejectBooking);
app.post('/api/admin/bookings/:id/confirm-cash', authenticateAdminJWT, confirmCashPayment);
app.post('/api/admin/bookings/:id/mark-paid', authenticateAdminJWT, markPaymentReceived);
app.post('/api/admin/bookings/:id/start-trip', authenticateAdminJWT, startTrip);
app.post('/api/admin/bookings/:id/extend-trip', authenticateAdminJWT, extendTrip);
app.post('/api/admin/bookings/:id/extensions/:extensionId/mark-paid', authenticateAdminJWT, markTripExtensionPaid);
app.post('/api/admin/bookings/:id/end-trip', authenticateAdminJWT, endTrip);
app.post('/api/admin/bookings/:id/close', authenticateAdminJWT, closeBooking);

app.get('/api/admin/dashboard', authenticateAdminJWT, getDashboardStats);

// Root endpoint
app.get('/', (req, res) => {
  res.status(200).json({
    message: 'Welcome to the FitBros Car Rental API server!',
    status: 'ok',
    endpoints: {
      health: '/health',
      cars: '/api/cars'
    }
  });
});

// Health check
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date() });
});

app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.too.large') {
    return res.status(413).json({
      message: 'The request is too large. Upload each KYC file separately as a PDF or JPEG (maximum 2 MB per file).'
    });
  }
  return next(error);
});

// Boot Application
app.listen(PORT, () => {
  console.log(`FitBros Car Rental API server listening on port ${PORT}`);
});
