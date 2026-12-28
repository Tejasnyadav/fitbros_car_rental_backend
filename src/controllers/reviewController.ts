import { Response } from 'express';
import { CarReviewStatus, Prisma } from '@prisma/client';
import prisma from '../config/prisma';
import { AuthenticatedRequest } from '../middleware/auth';
import { validateCarReviewContent } from '../utils/carReviewValidation';

const isMongoId = (value: string) => /^[a-f\d]{24}$/i.test(value);

export const getPublicCarReviews = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (!isMongoId(id)) {
      return res.status(404).json({ message: 'Vehicle not found.' });
    }

    const car = await prisma.car.findUnique({ where: { id }, select: { id: true } });
    if (!car) {
      return res.status(404).json({ message: 'Vehicle not found.' });
    }

    const reviews = await prisma.carReview.findMany({
      where: { carId: id, status: 'APPROVED' },
      select: {
        id: true,
        rating: true,
        comment: true,
        createdAt: true,
        user: { select: { name: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const averageRating = reviews.length
      ? Math.round(reviews.reduce((total, review) => total + review.rating, 0) / reviews.length * 10) / 10
      : null;

    return res.status(200).json({ reviews, averageRating, reviewCount: reviews.length });
  } catch (error: unknown) {
    console.error('Fetch Public Car Reviews Error:', error);
    return res.status(500).json({ message: 'Failed to fetch vehicle reviews.' });
  }
};

export const submitBookingReview = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.id.toString();
    const { id: bookingId } = req.params;
    const { rating, comment } = req.body as { rating?: unknown; comment?: unknown };
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required.' });
    }
    if (!isMongoId(bookingId)) {
      return res.status(404).json({ message: 'Booking not found.' });
    }
    const reviewContent = validateCarReviewContent(rating, comment);
    if ('error' in reviewContent) {
      return res.status(400).json({ message: reviewContent.error });
    }

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { id: true, userId: true, carId: true, status: true }
    });
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found.' });
    }
    if (booking.userId !== userId) {
      return res.status(403).json({ message: 'You can only review your own bookings.' });
    }
    if (booking.status !== 'COMPLETED' && booking.status !== 'CLOSED') {
      return res.status(400).json({ message: 'You can review a vehicle after its trip is completed.' });
    }

    const existingReview = await prisma.carReview.findUnique({
      where: { bookingId },
      select: { id: true, status: true, userId: true }
    });
    if (existingReview && (existingReview.userId !== userId || existingReview.status !== 'REJECTED')) {
      return res.status(409).json({ message: 'A review has already been submitted for this booking.' });
    }

    const review = existingReview
      ? await prisma.carReview.update({
          where: { id: existingReview.id },
          data: { ...reviewContent.value, status: 'PENDING' }
        })
      : await prisma.carReview.create({
          data: {
            bookingId,
            userId,
            carId: booking.carId,
            ...reviewContent.value
          }
        });

    return res.status(201).json({
      message: 'Review submitted. It will appear publicly after admin approval.',
      review
    });
  } catch (error: unknown) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return res.status(409).json({ message: 'A review has already been submitted for this booking.' });
    }
    console.error('Submit Booking Review Error:', error);
    return res.status(500).json({ message: 'Failed to submit vehicle review.' });
  }
};

export const getAdminCarReviews = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const status = req.query.status;
    if (status !== undefined && status !== 'ALL' && !Object.values(CarReviewStatus).includes(status as CarReviewStatus)) {
      return res.status(400).json({ message: 'Review status filter is invalid.' });
    }

    const reviews = await prisma.carReview.findMany({
      where: status && status !== 'ALL' ? { status: status as CarReviewStatus } : undefined,
      include: {
        car: { select: { id: true, name: true, image: true } },
        user: { select: { id: true, name: true, email: true } },
        booking: { select: { id: true, fromDate: true, toDate: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    return res.status(200).json({ reviews });
  } catch (error: unknown) {
    console.error('Fetch Admin Car Reviews Error:', error);
    return res.status(500).json({ message: 'Failed to fetch vehicle reviews.' });
  }
};

export const moderateCarReview = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const status = req.body?.status;
    if (!isMongoId(id)) {
      return res.status(404).json({ message: 'Review not found.' });
    }
    if (status !== 'APPROVED' && status !== 'REJECTED') {
      return res.status(400).json({ message: 'Choose whether to approve or reject this review.' });
    }

    const update = await prisma.carReview.updateMany({
      where: { id, status: 'PENDING' },
      data: { status }
    });
    if (update.count !== 1) {
      const review = await prisma.carReview.findUnique({ where: { id }, select: { id: true } });
      return res.status(review ? 409 : 404).json({
        message: review ? 'This review has already been moderated.' : 'Review not found.'
      });
    }

    const review = await prisma.carReview.findUnique({
      where: { id },
      include: {
        car: { select: { id: true, name: true, image: true } },
        user: { select: { id: true, name: true, email: true } },
        booking: { select: { id: true, fromDate: true, toDate: true } }
      }
    });
    return res.status(200).json({ message: `Review ${status.toLowerCase()}.`, review });
  } catch (error: unknown) {
    console.error('Moderate Car Review Error:', error);
    return res.status(500).json({ message: 'Failed to update vehicle review.' });
  }
};
