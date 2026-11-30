import type { Notification, Prisma } from "@parada/database";
import { HttpError } from "../http/errors";

/**
 * One current plan per driver: an assigned zone OR a reservation, never both.
 * (Assignment and reservation are different things; this only stops a driver
 * holding two competing destinations, which later reads as a wrong-zone entry.)
 * Both create paths call this inside their own transaction so the check and the
 * insert cannot interleave with the other path.
 */
export const ACTIVE_PLAN_EXISTS = "ACTIVE_PLAN_EXISTS";

/** Serialises plan creation per user. Transaction-scoped; always taken before any zone lock. */
export async function lockUserPlan(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`plan:${userId}`}, 0))`;
}

/**
 * Serialises everything that creates or ends plans in ONE zone: reservation
 * create, assignment create, and an admin closing the zone. Without it a
 * booking could commit into a zone that was closed a moment earlier, missed by
 * the close's release. Transaction-scoped; always taken after lockUserPlan.
 */
export async function lockZonePlans(tx: Prisma.TransactionClient, zoneId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${zoneId}, 0))`;
}

export async function assertNoOtherPlan(
  tx: Prisma.TransactionClient,
  userId: string,
  creating: "ASSIGNMENT" | "RESERVATION"
): Promise<void> {
  const now = new Date();
  if (creating === "RESERVATION") {
    const assignment = await tx.zoneAssignment.findFirst({
      where: { userId, status: "ACTIVE", OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      select: { id: true },
    });
    if (assignment) {
      throw new HttpError(
        409,
        ACTIVE_PLAN_EXISTS,
        "You already have an assigned zone. Cancel it before reserving a space.",
        { existing: "ASSIGNMENT" }
      );
    }
    return;
  }
  const reservation = await tx.reservation.findFirst({
    where: { userId, status: { in: ["PENDING", "CONFIRMED"] }, endAt: { gt: now } },
    select: { id: true },
  });
  if (reservation) {
    throw new HttpError(
      409,
      ACTIVE_PLAN_EXISTS,
      "You already have a reservation. Cancel it before choosing a zone.",
      { existing: "RESERVATION" }
    );
  }
}

/**
 * A finished visit ends the driver's plan for that vehicle: the reservation it
 * consumed on entry (ACTIVE) and its zone assignment both become COMPLETED.
 * Without this they stayed ACTIVE until their window lapsed, so the app kept
 * showing a booking for a visit that was already over. Runs in the exit
 * transaction of every path that completes a registered session.
 */
export async function completePlanOnExit(tx: Prisma.TransactionClient, vehicleId: string): Promise<void> {
  await tx.reservation.updateMany({
    where: { vehicleId, status: "ACTIVE" },
    data: { status: "COMPLETED" },
  });
  // An assignment that lapsed before this visit was not carried out by it.
  await tx.zoneAssignment.updateMany({
    where: { vehicleId, status: "ACTIVE", expiresAt: { lte: new Date() } },
    data: { status: "EXPIRED" },
  });
  await tx.zoneAssignment.updateMany({
    where: { vehicleId, status: "ACTIVE" },
    data: { status: "COMPLETED" },
  });
}

const planInclude = {
  zone: { select: { id: true, name: true, code: true } },
  vehicle: { select: { id: true, plateNumber: true, vehicleType: true } },
} as const;

/**
 * An admin closed the zone (owner decision 2026-11-30): bookings not yet used
 * (PENDING/CONFIRMED) are CANCELLED and ACTIVE assignments REVOKED, each driver
 * notified. A reservation already in use (ACTIVE, vehicle parked) is left for
 * the exit to complete. Runs in the zone update's transaction.
 */
export async function releasePlansForZone(tx: Prisma.TransactionClient, zoneId: string) {
  const reservations = await tx.reservation.findMany({
    where: { zoneId, status: { in: ["PENDING", "CONFIRMED"] } },
    select: { id: true },
  });
  // Lapsed assignments are only ACTIVE until someone touches them: expire
  // them quietly instead of telling those drivers about a zone they left.
  const now = new Date();
  await tx.zoneAssignment.updateMany({
    where: { zoneId, status: "ACTIVE", expiresAt: { lte: now } },
    data: { status: "EXPIRED" },
  });
  // A vehicle already parked here keeps its assignment; the exit completes it.
  const assignments = await tx.zoneAssignment.findMany({
    where: { zoneId, status: "ACTIVE", vehicle: { sessions: { none: { status: "ACTIVE" } } } },
    select: { id: true },
  });
  await tx.reservation.updateMany({
    where: { id: { in: reservations.map((r) => r.id) }, status: { in: ["PENDING", "CONFIRMED"] } },
    data: { status: "CANCELLED" },
  });
  await tx.zoneAssignment.updateMany({
    where: { id: { in: assignments.map((a) => a.id) }, status: "ACTIVE" },
    data: { status: "REVOKED" },
  });
  const cancelled = await tx.reservation.findMany({
    where: { id: { in: reservations.map((r) => r.id) }, status: "CANCELLED" },
    include: planInclude,
  });
  const revoked = await tx.zoneAssignment.findMany({
    where: { id: { in: assignments.map((a) => a.id) }, status: "REVOKED" },
    include: planInclude,
  });
  const notifications: Notification[] = [];
  for (const plan of [...cancelled.map((r) => ({ ...r, kind: "reservation" })), ...revoked.map((a) => ({ ...a, kind: "assigned zone" }))]) {
    notifications.push(
      await tx.notification.create({
        data: {
          zoneId,
          userId: plan.userId,
          type: "PLAN_RELEASED",
          message: `${plan.zone.name} was closed, so your ${plan.kind} there for ${plan.vehicle.plateNumber} was cancelled. Pick another zone.`,
          targetRole: "USER",
        },
      })
    );
  }
  return { cancelled, revoked, notifications };
}
