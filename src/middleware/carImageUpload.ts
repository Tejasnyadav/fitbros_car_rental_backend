import multer from 'multer';
import { NextFunction, Request, Response } from 'express';

export const MAX_CAR_IMAGE_SIZE_BYTES = 8 * 1024 * 1024;
export const MAX_CAR_PHOTOS_PER_REQUEST = 5;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_CAR_IMAGE_SIZE_BYTES,
    files: MAX_CAR_PHOTOS_PER_REQUEST + 5,
    fields: 12,
    fieldSize: 1024 * 1024
  },
  fileFilter: (_req, file, callback) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      callback(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
      return;
    }

    callback(null, true);
  }
});

export const parseCarImageUpload = (req: Request, res: Response, next: NextFunction) => {
  upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'photos', maxCount: MAX_CAR_PHOTOS_PER_REQUEST },
    { name: 'leftImage', maxCount: 1 },
    { name: 'rightImage', maxCount: 1 },
    { name: 'rearImage', maxCount: 1 },
    { name: 'interiorImage', maxCount: 1 }
  ])(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({
        message: tooLarge
          ? 'Vehicle photos must be 8 MB or smaller.'
          : `Upload JPEG, PNG, or WebP vehicle photos. Add no more than ${MAX_CAR_PHOTOS_PER_REQUEST} gallery photos per save.`
      });
    }

    if (error) {
      return next(error);
    }

    return next();
  });
};
