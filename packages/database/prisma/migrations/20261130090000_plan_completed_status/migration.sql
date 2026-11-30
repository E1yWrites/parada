-- A reservation or zone assignment had no terminal state for "used": after the
-- vehicle exited, it stayed ACTIVE until its window lapsed, so the driver's app
-- kept showing the booking/assignment for a visit that was already over.
ALTER TYPE "ReservationStatus" ADD VALUE 'COMPLETED';
ALTER TYPE "ZoneAssignmentStatus" ADD VALUE 'COMPLETED';
