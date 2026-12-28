# FitBros backend

## Booking and KYC data

Booking availability is checked against overlapping reservations in MongoDB. Creating, approving, extending, reopening, or deleting a vehicle reservation uses a transaction that first writes the vehicle record, serializing concurrent changes for that vehicle. The MongoDB deployment must support transactions (Atlas replica-set clusters do). Bookings no longer expire automatically while waiting for admin review or customer payment. Admins can reopen expired bookings from the bookings page; the backend infers the restored status from trip dates and payment history (active trip, completed trip, confirmed, pending payment, or pending review) and checks conflicts for trips that are still underway or in the future. Since the previous status was overwritten, a past trip is restored as `COMPLETED`; the system cannot infer whether it had separately been closed.

KYC uploads use multipart requests and are stored in the private Supabase Storage bucket configured for the backend. Each file is limited to 2 MB; images are compressed by the frontend before upload. MongoDB stores the private object paths and content types, not the uploaded file contents. The backend checks booking ownership or admin role before redirecting to a five-minute signed URL for preview or download.

Configure these values in `backend/.env`; never put the service-role key in frontend environment variables or source files:

```env
SUPABASE_URL=https://your-project-id.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-rotated-server-only-secret
SUPABASE_KYC_BUCKET=kyc-documents
SUPABASE_CAR_IMAGES_BUCKET=car-images
```

Keep the bucket private. The service-role key bypasses normal row-level/storage policies, so restrict it to the backend and rotate it immediately if exposed.

Car fleet photos use a separate public Supabase Storage bucket (default name `car-images`) because the website displays them without authentication. Create that bucket as public in Supabase Storage before enabling photo uploads. Do not make the KYC bucket public. Admins can upload JPEG, PNG, or WebP photos up to 8 MB each, with up to five gallery photos in one save to limit request memory; the total number of photos on a car is not fixed. The cover URL remains in the existing car `image` field, and additional photos are stored in `galleryImages`. Existing named-view photo URLs remain supported and can be removed from the gallery.

Customers can submit one review for each completed booking. Reviews remain private until an admin approves them from the Reviews page; only approved reviews are shown on the public car page. Review data is stored in the `car_reviews` collection.

When deploying the car gallery and review schema, confirm `DATABASE_URL` points to the intended environment, then run `npm run prisma:generate` and `npm run prisma:db:push` from `backend`. Existing car photos and bookings are not overwritten; the new gallery field defaults to an empty list and reviews are created only when customers submit them.

## Existing database rollout

Back up MongoDB and confirm the private bucket and backend Supabase credentials are configured before rollout. Apply the schema, then deploy the updated backend and frontend together and stop old backend instances before migrating existing documents.

From `backend`, run:

```powershell
npm run prisma:generate
npm run prisma:db:push
# Deploy the updated backend and frontend; stop old backend instances.
npm run prisma:migrate-kyc-supabase
```

The migration handles legacy base64 strings and MongoDB binary documents in batches. It uploads each file, downloads it again to verify the bytes, and only then replaces the MongoDB payload with the storage path. On a failed upload or verification, the MongoDB source remains intact. Review the migrated/skipped totals; resolve any skipped records before considering the migration complete. Do not remove legacy schema fields until all records have been migrated and verified.

## Isolated live KYC integration test

The opt-in integration test exercises the real Supabase bucket and booking handlers using synthetic documents. It creates a customer, car, and booking only in an explicitly separate MongoDB database whose name contains `test`; it verifies upload/download, signed admin access, MongoDB path-only storage, approval, and reservation blocking. It removes only the generated test records and uploaded objects when complete. It does not migrate or read existing customer records.

Set `TEST_DATABASE_URL` in the backend environment to a disposable MongoDB test database that supports transactions and differs from `DATABASE_URL`. Then run:

```powershell
$env:RUN_KYC_STORAGE_INTEGRATION_TESTS = "1"
npm run test:kyc-integration
```

The script refuses to run without the explicit opt-in and separate test database. It never prints environment values or signed URLs. If cleanup fails, it reports failure and leaves MongoDB references in place rather than silently dropping them.
