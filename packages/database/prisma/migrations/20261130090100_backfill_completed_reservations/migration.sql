-- Separate migration: a new enum value cannot be used in the transaction that
-- adds it. ACTIVE means "consumed by the holder's entry"; with no ACTIVE
-- session left for that vehicle, the visit has ended.
UPDATE "reservations" r
SET "status" = 'COMPLETED', "updatedAt" = NOW()
WHERE r."status" = 'ACTIVE'
  AND NOT EXISTS (
    SELECT 1 FROM "parking_sessions" s
    WHERE s."vehicleId" = r."vehicleId" AND s."status" = 'ACTIVE'
  );
