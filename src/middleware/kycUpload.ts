import multer from 'multer';
import { NextFunction, Request, Response } from 'express';

export const MAX_KYC_FILE_SIZE_BYTES = 2 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_KYC_FILE_SIZE_BYTES,
    files: 4,
    fields: 12,
    fieldSize: 1024 * 1024
  },
  fileFilter: (_req, file, callback) => {
    if (file.mimetype !== 'application/pdf' && file.mimetype !== 'image/jpeg') {
      callback(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
      return;
    }

    callback(null, true);
  }
});

export const parseKycUploads = (req: Request, res: Response, next: NextFunction) => {
  upload.fields([
    { name: 'license', maxCount: 1 },
    { name: 'aadhaar', maxCount: 1 },
    { name: 'pan', maxCount: 1 },
    { name: 'selfie', maxCount: 1 }
  ])(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({
        message: error.code === 'LIMIT_FILE_SIZE'
          ? 'Each KYC file must be 2 MB or smaller.'
          : 'Upload four supported KYC files (PDF or JPEG), one for each required document.'
      });
    }

    if (error) {
      return next(error);
    }

    return next();
  });
};
