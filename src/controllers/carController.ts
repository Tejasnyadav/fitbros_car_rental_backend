import { Request, Response } from 'express';
import prisma from '../config/prisma';
import {
  getBlockingBookingStatusWhere,
  getReservationOverlapWhere,
  ReservationConflictError,
  ReservationCarNotFoundError,
  withCarReservationLock
} from '../utils/bookingAvailability';
import {
  CarImageUploads,
  CarImageStorageError,
  CarImageStorageService,
  CarImageValidationError,
  parseCarImageUploads,
  getCarImageStorageService,
  StoredCarImages
} from '../utils/carImageStorage';

const cleanupUnlinkedCarImages = async (
  storage: CarImageStorageService | undefined,
  images: StoredCarImages
): Promise<void> => {
  if (!storage) {
    return;
  }

  try {
    await storage.removeFiles([
      ...(images.image ? [images.image.path] : []),
      ...images.photos.map((image) => image.path)
    ]);
  } catch (error) {
    console.error('Failed to clean up unlinked car photos:', error);
  }
};

const hasImageUploads = (uploads: CarImageUploads) => Boolean(uploads.image || uploads.photos?.length);
const getAdditionalCarPhotos = (car: {
  image: string;
  leftImage: string | null;
  rightImage: string | null;
  rearImage: string | null;
  interiorImage: string | null;
  galleryImages: string[];
}) => [...new Set([
  car.leftImage,
  car.rightImage,
  car.rearImage,
  car.interiorImage,
  ...(car.galleryImages ?? [])
].filter((url): url is string => Boolean(url) && url !== car.image))];

const withPublicCarPhotos = <T extends {
  image: string;
  leftImage: string | null;
  rightImage: string | null;
  rearImage: string | null;
  interiorImage: string | null;
  galleryImages: string[];
}>(car: T) => {
  const { galleryImages, ...carDetails } = car;
  return { ...carDetails, photos: getAdditionalCarPhotos(car) };
};

const parseRemovedCarPhotos = (value: unknown, existingPhotos: string[]): string[] | null => {
  if (value === undefined) {
    return [];
  }

  if (typeof value !== 'string') {
    return null;
  }

  let requestedPhotos: unknown;
  try {
    requestedPhotos = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(requestedPhotos) || !requestedPhotos.every((url) => typeof url === 'string')) {
    return null;
  }

  const uniqueRequestedPhotos = [...new Set(requestedPhotos)];
  return uniqueRequestedPhotos.every((url) => existingPhotos.includes(url))
    ? uniqueRequestedPhotos
    : null;
};

const cleanupRemovedCarPhotos = async (
  storage: CarImageStorageService | undefined,
  urls: string[]
): Promise<void> => {
  try {
    const imageStorage = storage ?? getCarImageStorageService();
    await imageStorage.removeFiles(imageStorage.pathsForPublicUrls(urls));
  } catch (error) {
    console.error('Failed to remove unlinked car photos from storage:', error);
  }
};

// Add new car (Admin Only)
export const createCar = async (req: Request, res: Response) => {
  let imageStorage: CarImageStorageService | undefined;
  let uploadedImages: StoredCarImages = { photos: [] };

  try {
    const { name, type, transmission, pricePerDay, image, status, fuelType = 'Petrol', seatingCapacity = 5, displayOrder = 0 } = req.body;
    const imageUploads = parseCarImageUploads(req.files);

    if (!name || !type || !transmission || !pricePerDay || (!image && !imageUploads.image)) {
      return res.status(400).json({ message: 'All car fields are required.' });
    }

    if (!['Petrol', 'Diesel'].includes(fuelType) || !Number.isInteger(Number(seatingCapacity)) || Number(seatingCapacity) < 1 || Number(seatingCapacity) > 100 || !Number.isInteger(Number(displayOrder)) || Number(displayOrder) < 0) {
      return res.status(400).json({ message: 'Fuel type, seating capacity, or display order is invalid.' });
    }

    if (hasImageUploads(imageUploads)) {
      imageStorage = getCarImageStorageService();
      uploadedImages = await imageStorage.uploadFiles(imageUploads);
    }

    const newCar = await prisma.car.create({
      data: {
        name,
        type, // Hatchback, Sedan, SUV, Luxury
        transmission, // Manual, Automatic
        fuelType,
        seatingCapacity: Number(seatingCapacity),
        displayOrder: Number(displayOrder),
        pricePerDay: parseFloat(pricePerDay),
        image: uploadedImages.image?.url ?? image,
        galleryImages: uploadedImages.photos.map((photo) => photo.url),
        status: status || 'AVAILABLE'
      }
    });

    return res.status(201).json({ message: 'Car added to fleet successfully.', car: withPublicCarPhotos(newCar) });
  } catch (error: any) {
    await cleanupUnlinkedCarImages(imageStorage, uploadedImages);
    if (error instanceof CarImageValidationError || error instanceof CarImageStorageError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Create Car Error:', error);
    return res.status(500).json({ message: 'Failed to add vehicle to fleet.' });
  }
};

// Get all cars (Admin Fleet Manager)
export const getAllCarsForAdmin = async (req: Request, res: Response) => {
  try {
    const now = new Date();
    const [cars, activeReservations] = await Promise.all([
      prisma.car.findMany({
        select: {
          id: true,
          name: true,
          type: true,
          transmission: true,
          fuelType: true,
          seatingCapacity: true,
          displayOrder: true,
          pricePerDay: true,
          image: true,
          galleryImages: true,
          leftImage: true,
          rightImage: true,
          rearImage: true,
          interiorImage: true,
          status: true,
          createdAt: true,
          updatedAt: true
        }
      }),
      prisma.booking.findMany({
        where: {
          toDate: { gt: now },
          ...getBlockingBookingStatusWhere()
        },
        select: {
          carId: true,
          status: true
        }
      })
    ]);
    cars.sort((first, second) =>
      (first.displayOrder ?? 0) - (second.displayOrder ?? 0)
      || second.createdAt.getTime() - first.createdAt.getTime()
    );

    // Keep the fleet view from labeling any currently reserved vehicle as available.
    const bookingStatusMap = new Map(activeReservations.map(b => [b.carId, b.status]));

    const carsWithAvailability = cars.map(car => {
      const activeStatusToday = bookingStatusMap.get(car.id);
      
      let availabilityMessage = 'Available';
      let isAvailable = true;

      if (car.status === 'MAINTENANCE') {
        availabilityMessage = 'Maintenance';
        isAvailable = false;
      } else if (activeStatusToday) {
        isAvailable = false;
        if (activeStatusToday === 'ACTIVE') {
          availabilityMessage = 'On Trip';
        } else if (activeStatusToday === 'CONFIRMED') {
          availabilityMessage = 'Booked';
        } else {
          availabilityMessage = 'Reserved'; // e.g. APPROVED_PENDING_PAYMENT, PENDING_ADMIN_APPROVAL
        }
      }

      return {
        ...withPublicCarPhotos(car),
        isAvailable,
        availabilityMessage
      };
    });

    return res.status(200).json({ cars: carsWithAvailability });
  } catch (error: any) {
    console.error('Fetch Cars Admin Error:', error);
    return res.status(500).json({ message: 'Failed to fetch fleet.' });
  }
};

// Update Car (Admin Only)
export const updateCar = async (req: Request, res: Response) => {
  let imageStorage: CarImageStorageService | undefined;
  let uploadedImages: StoredCarImages = { photos: [] };

  try {
    const { id } = req.params;
    const { name, type, transmission, pricePerDay, image, status, fuelType, seatingCapacity, displayOrder } = req.body;

    const existingCar = await prisma.car.findUnique({ where: { id } });
    if (!existingCar) {
      return res.status(404).json({ message: 'Vehicle not found.' });
    }

    const imageUploads = parseCarImageUploads(req.files);
    const existingPhotos = getAdditionalCarPhotos(existingCar);
    const removedPhotos = parseRemovedCarPhotos(req.body.removedPhotos, existingPhotos);
    if (!removedPhotos) {
      return res.status(400).json({ message: 'The selected vehicle photos could not be removed.' });
    }
    if (fuelType !== undefined && !['Petrol', 'Diesel'].includes(fuelType)) {
      return res.status(400).json({ message: 'Fuel type must be Petrol or Diesel.' });
    }
    if (seatingCapacity !== undefined && (!Number.isInteger(Number(seatingCapacity)) || Number(seatingCapacity) < 1 || Number(seatingCapacity) > 100)) {
      return res.status(400).json({ message: 'Seating capacity must be a whole number between 1 and 100.' });
    }
    if (displayOrder !== undefined && (!Number.isInteger(Number(displayOrder)) || Number(displayOrder) < 0)) {
      return res.status(400).json({ message: 'Display order must be a non-negative whole number.' });
    }

    if (hasImageUploads(imageUploads)) {
      imageStorage = getCarImageStorageService();
      uploadedImages = await imageStorage.uploadFiles(imageUploads);
    }

    const updatedCar = await prisma.car.update({
      where: { id },
      data: {
        name: name !== undefined ? name : existingCar.name,
        type: type !== undefined ? type : existingCar.type,
        transmission: transmission !== undefined ? transmission : existingCar.transmission,
        fuelType: fuelType !== undefined ? fuelType : existingCar.fuelType,
        seatingCapacity: seatingCapacity !== undefined ? Number(seatingCapacity) : existingCar.seatingCapacity,
        displayOrder: displayOrder !== undefined ? Number(displayOrder) : existingCar.displayOrder,
        pricePerDay: pricePerDay !== undefined ? parseFloat(pricePerDay) : existingCar.pricePerDay,
        image: uploadedImages.image?.url ?? (image !== undefined ? image : existingCar.image),
        galleryImages: [
          ...(existingCar.galleryImages ?? []).filter((url) => !removedPhotos.includes(url)),
          ...uploadedImages.photos.map((photo) => photo.url)
        ],
        leftImage: existingCar.leftImage && removedPhotos.includes(existingCar.leftImage)
          ? null
          : existingCar.leftImage,
        rightImage: existingCar.rightImage && removedPhotos.includes(existingCar.rightImage)
          ? null
          : existingCar.rightImage,
        rearImage: existingCar.rearImage && removedPhotos.includes(existingCar.rearImage)
          ? null
          : existingCar.rearImage,
        interiorImage: existingCar.interiorImage && removedPhotos.includes(existingCar.interiorImage)
          ? null
          : existingCar.interiorImage,
        status: status !== undefined ? status : existingCar.status
      }
    });

    if (removedPhotos.length > 0) {
      await cleanupRemovedCarPhotos(imageStorage, removedPhotos);
    }
    return res.status(200).json({ message: 'Car details updated successfully.', car: withPublicCarPhotos(updatedCar) });
  } catch (error: any) {
    await cleanupUnlinkedCarImages(imageStorage, uploadedImages);
    if (error instanceof CarImageValidationError || error instanceof CarImageStorageError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error('Update Car Error:', error);
    return res.status(500).json({ message: 'Failed to update vehicle details.' });
  }
};

// Delete Car (Admin Only)
export const deleteCar = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const existingCar = await prisma.car.findUnique({ where: { id }, select: { id: true } });
    if (!existingCar) {
      return res.status(404).json({ message: 'Vehicle not found.' });
    }

    const result = await withCarReservationLock(prisma, id, async (transaction) => {
      const now = new Date();

      const activeBooking = await transaction.booking.findFirst({
        where: {
          carId: id,
          toDate: { gt: now },
          ...getBlockingBookingStatusWhere()
        },
        select: { id: true }
      });

      if (activeBooking) {
        return { error: 'Cannot delete vehicle. It is currently locked in an active booking.' };
      }

      await transaction.booking.deleteMany({ where: { carId: id } });
      await transaction.car.delete({ where: { id } });
      return { deleted: true };
    });

    if ('error' in result && result.error) {
      return res.status(400).json({ message: result.error });
    }

    return res.status(200).json({ message: 'Vehicle and all its historical bookings deleted from fleet successfully.' });
  } catch (error: any) {
    console.error('Delete Car Error:', error);
    if (error instanceof ReservationCarNotFoundError) {
      return res.status(404).json({ message: 'Vehicle not found.' });
    }
    if (error instanceof ReservationConflictError) {
      return res.status(409).json({ message: error.message });
    }
    return res.status(500).json({ message: 'Failed to delete vehicle.' });
  }
};

// List Cars with Date Range Availability Check (User Catalog)
export const getCarsForUser = async (req: Request, res: Response) => {
  try {
    const { fromDate, toDate, type, transmission } = req.query;

    // Filters object for Prisma
    const filters: any = {
      status: 'AVAILABLE' // Must be active fleet
    };

    if (type) {
      filters.type = { in: (type as string).split(',') };
    }
    if (transmission) {
      filters.transmission = transmission as string;
    }

    // Get all cars matching types/transmissions
    const cars = await prisma.car.findMany({
      where: filters,
      select: {
        id: true,
        name: true,
        type: true,
        transmission: true,
        fuelType: true,
        seatingCapacity: true,
        displayOrder: true,
        pricePerDay: true,
        image: true,
        galleryImages: true,
        leftImage: true,
        rightImage: true,
        rearImage: true,
        interiorImage: true,
        status: true,
        createdAt: true,
        updatedAt: true
      }
    });
    cars.sort((first, second) =>
      (first.displayOrder ?? 0) - (second.displayOrder ?? 0)
      || first.pricePerDay - second.pricePerDay
    );
    const carsWithPhotos = cars.map(withPublicCarPhotos);

    // If dates are provided, verify availability against bookings
    if (fromDate && toDate) {
      const start = new Date(fromDate as string);
      const end = new Date(toDate as string);

      if (isNaN(start.getTime()) || isNaN(end.getTime())) {
        return res.status(400).json({ message: 'Invalid pickup or return date parameters.' });
      }

      if (start >= end) {
        return res.status(400).json({ message: 'Return date and time must be after pickup date and time.' });
      }

      const startYear = start.getFullYear();
      const endYear = end.getFullYear();
      if (startYear < 2000 || startYear > 2100 || endYear < 2000 || endYear > 2100) {
        return res.status(400).json({ message: 'Selected dates must be within a realistic timeframe.' });
      }

      // Query bookings overlapping this window
      // Overlap formula: start <= booking.toDate AND end >= booking.fromDate
      const overlappingBookings = await prisma.booking.findMany({
        where: {
          carId: { in: carsWithPhotos.map(car => car.id) },
          ...getReservationOverlapWhere(start, end)
        },
        select: {
          carId: true
        }
      });

      // Map unique unavailable car IDs
      const bookedCarIds = new Set(overlappingBookings.map(b => b.carId));

      const carsWithAvailability = carsWithPhotos.map(car => ({
        ...car,
        isAvailable: !bookedCarIds.has(car.id),
        availabilityMessage: bookedCarIds.has(car.id) 
          ? 'Already booked for selected dates' 
          : 'Available'
      }));

      return res.status(200).json({ cars: carsWithAvailability });
    }

    // Without a rental period, availability cannot be confirmed.
    const carsWithAvailability = carsWithPhotos.map(car => ({
      ...car,
      availabilityMessage: 'Select dates to verify availability'
    }));

    return res.status(200).json({ cars: carsWithAvailability });
  } catch (error: any) {
    console.error('Fetch User Cars Error:', error);
    return res.status(500).json({ message: 'Failed to search fleet catalog.' });
  }
};
