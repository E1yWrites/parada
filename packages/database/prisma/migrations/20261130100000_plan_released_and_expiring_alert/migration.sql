-- A driver is told when their reservation/assignment is ended for them
-- (parked in another zone, or the zone was closed by an admin).
ALTER TYPE "NotificationType" ADD VALUE 'PLAN_RELEASED';

-- The background sweep sends one "Reservation expiring" alert per booking.
ALTER TABLE "reservations" ADD COLUMN "expiringNotifiedAt" TIMESTAMP(3);
