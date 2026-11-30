import { prisma, Prisma, type Notification } from "@parada/database";
import { MAX_RESERVATION_LEAD_MINUTES, RESERVATION_EXPIRING_NOTICE_MINUTES } from "@parada/config";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../http/errors";
import { assertNoOtherPlan, lockUserPlan, lockZonePlans } from "./plan";
import { requireOwnedActiveVehicle } from "./vehicles";
import type { ConfigService } from "./config";
import type { ReservationResponse } from "@parada/types";

export function reservationResponse(res: {
  id: string;
  userId: string;
  vehicleId: string;
  zoneId: string;
  startAt: Date;
  endAt: Date;
  status: ReservationResponse["status"];
  createdAt: Date;
  updatedAt: Date;
  zone: { id: string; name: string; code: string };
  vehicle: { id: string; plateNumber: string; vehicleType: ReservationResponse["vehicle"]["vehicleType"] };
}): ReservationResponse {
  return {
    id: res.id,
    userId: res.userId,
    vehicleId: res.vehicleId,
    zoneId: res.zoneId,
    startAt: res.startAt.toISOString(),
    endAt: res.endAt.toISOString(),
    status: res.status,
    createdAt: res.createdAt.toISOString(),
    updatedAt: res.updatedAt.toISOString(),
    zone: res.zone,
    vehicle: res.vehicle,
  };
}

/**
 * Reservation domain operations.
 *
 * A reservation PROTECTS capacity: an active/confirmed reservation within its
 * arrival window consumes a slot even though `occupiedCount` has not changed.
 * The effective availability invariant is:
 *
 *   occupiedCount + window-valid reservation count < zone capacity
 *
 * Expiration is evaluated lazily (whenever reservations are listed/queried or
 * a reservation is created) using the establishment's configured arrival
 * window — there is no background scheduler.
 */
const MINUTE_MS = 60 * 1000;
/** Tolerated difference between the app's clock and the server's. */
const CLOCK_SKEW_MS = 2 * MINUTE_MS;
const reservationInclude = {
  zone: { select: { id: true, name: true, code: true } },
  vehicle: { select: { id: true, plateNumber: true, vehicleType: true } },
} as const;

export class ReservationService {
  private readonly config: ConfigService;

  constructor(config: ConfigService) {
    this.config = config;
  }

  /**
   * Flip no-show reservations (PENDING/CONFIRMED and past their arrival
   * window) to EXPIRED so they no longer protect capacity. ACTIVE is left
   * alone: the holder is parked, and the exit closes it as COMPLETED
   * (plan.ts completePlanOnExit). Expiring it here would label an honored
   * booking a no-show whenever the stay outlasts the window.
   */
  private async expireOverdue(windowMinutes: number, tx: Prisma.TransactionClient): Promise<void> {
    const now = new Date();
    await tx.reservation.updateMany({
      where: {
        status: { in: ["PENDING", "CONFIRMED"] },
        startAt: { lte: new Date(now.getTime() - windowMinutes * 60 * 1000) },
      },
      data: { status: "EXPIRED" },
    });
  }

  /**
   * Count reservations that still protect capacity for a given zone at a point
   * in time. A reservation protects capacity while the holder has NOT arrived
   * yet: status PENDING/CONFIRMED and an arrival window (startAt ± window)
   * that covers `now`. An ACTIVE reservation has been consumed by the holder's
   * entry — that vehicle is already counted in `occupiedCount`, so counting it
   * here too would hold a phantom second space until the window lapsed.
   */
  /** The reservations that still protect capacity at `now` (see countActiveProtection). */
  private protectionWhere(windowMinutes: number, now: Date): Prisma.ReservationWhereInput {
    return {
      status: { in: ["PENDING", "CONFIRMED"] },
      // Bounded on BOTH sides: a reservation only protects capacity around
      // its own arrival window. Without the upper bound a booking weeks out
      // would consume a space today.
      startAt: {
        gte: new Date(now.getTime() - windowMinutes * 60 * 1000),
        lte: new Date(now.getTime() + windowMinutes * 60 * 1000),
      },
    };
  }

  private countActiveProtection(
    tx: Prisma.TransactionClient,
    zoneId: string,
    windowMinutes: number,
    now: Date,
    exclude?: { userId: string; vehicleId: string }
  ): Promise<number> {
    return tx.reservation.count({
      where: {
        zoneId,
        ...this.protectionWhere(windowMinutes, now),
        ...(exclude
          ? { NOT: { userId: exclude.userId, vehicleId: exclude.vehicleId } }
          : {}),
      },
    });
  }

  /**
   * Spaces currently held by reservations, per zone (one grouped query), for
   * public availability. Read-only: overdue rows are excluded by the window
   * bound itself, so no expiry write is needed.
   */
  async protectingCountsByZone(): Promise<Map<string, number>> {
    const windowMinutes = await this.config.getReservationWindowMinutes();
    const groups = await prisma.reservation.groupBy({
      by: ["zoneId"],
      where: this.protectionWhere(windowMinutes, new Date()),
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.zoneId, g._count._all]));
  }

  /**
   * How many spaces in this zone are currently held by *other* parties'
   * reservations. Runs in the caller's transaction so an entry path can check
   * it without opening a nested one. `exclude` drops the arriving vehicle's own
   * booking, so a holder is never blocked by their own reservation.
   *
   * Exposed so the entry paths enforce the same invariant this service
   * documents — otherwise walk-ups fill the zone and the holder is turned away.
   */
  async protectingCount(
    tx: Prisma.TransactionClient,
    zoneId: string,
    exclude?: { userId: string; vehicleId: string }
  ): Promise<number> {
    // Read the window through the caller's transaction: this runs inside an
    // open transaction, and the global client would need a second pooled
    // connection while the first is still held.
    const windowMinutes = await this.config.getReservationWindowMinutes(tx);
    await this.expireOverdue(windowMinutes, tx);
    return this.countActiveProtection(tx, zoneId, windowMinutes, new Date(), exclude);
  }

  /**
   * Consume the holder's in-window reservation for this zone on a successful
   * entry: flip it to ACTIVE so it stops protecting a space (the vehicle now
   * occupies one). Runs in the caller's entry transaction — both the camera
   * pipeline and user-initiated entry go through here, so a reservation is
   * never consumed twice or left protecting capacity after arrival.
   * Expired/cancelled reservations are ignored. Returns true when one was honored.
   *
   * Arriving EARLY still uses the booking: the app offers "in 30 min / in 1
   * hour" starts, and a holder who drives in before startAt is the same visit.
   * Requiring startAt <= now left the booking CONFIRMED through the whole stay
   * and still shown after exit.
   */
  async consumeForEntry(
    tx: Prisma.TransactionClient,
    holder: { userId: string; vehicleId: string; zoneId: string },
    now: Date
  ): Promise<Notification[]> {
    const active = await tx.reservation.findFirst({
      where: {
        userId: holder.userId,
        vehicleId: holder.vehicleId,
        zoneId: holder.zoneId,
        status: { in: ["PENDING", "CONFIRMED", "ACTIVE"] },
        endAt: { gte: now },
      },
      orderBy: { startAt: "asc" },
    });
    if (active && active.status !== "ACTIVE") {
      await tx.reservation.update({
        where: { id: active.id },
        data: { status: "ACTIVE" },
      });
    }
    return this.releaseOthers(tx, holder, now, active?.id ?? null);
  }

  /**
   * Once the vehicle is parked, every OTHER live booking it holds is released
   * (CANCELLED) so those spaces go back to other drivers, and the driver is
   * told (owner decision 2026-11-30). That covers a booking in another zone
   * (they parked elsewhere) and a second booking in this zone (one visit uses
   * one booking). `keepId` is the booking this entry consumed. Returns the
   * notifications for the caller to publish after commit.
   */
  private async releaseOthers(
    tx: Prisma.TransactionClient,
    holder: { userId: string; vehicleId: string; zoneId: string },
    now: Date,
    keepId: string | null
  ): Promise<Notification[]> {
    const elsewhere = await tx.reservation.findMany({
      where: {
        vehicleId: holder.vehicleId,
        ...(keepId ? { id: { not: keepId } } : {}),
        status: { in: ["PENDING", "CONFIRMED"] },
        endAt: { gte: now },
      },
      include: reservationInclude,
    });
    if (elsewhere.length === 0) return [];
    const entered = await tx.parkingZone.findUnique({ where: { id: holder.zoneId }, select: { name: true } });
    const notifications: Notification[] = [];
    for (const r of elsewhere) {
      const flipped = await tx.reservation.updateMany({
        where: { id: r.id, status: { in: ["PENDING", "CONFIRMED"] } },
        data: { status: "CANCELLED" },
      });
      if (flipped.count !== 1) continue;
      notifications.push(
        await tx.notification.create({
          data: {
            zoneId: r.zoneId,
            userId: r.userId,
            type: "PLAN_RELEASED",
            message:
              r.zoneId === holder.zoneId
                ? `Your other reservation in ${r.zone.name} was released because ${r.vehicle.plateNumber} is already parked there.`
                : `Your reservation in ${r.zone.name} was released because ${r.vehicle.plateNumber} parked in ${entered?.name ?? "another zone"}.`,
            targetRole: "USER",
          },
        })
      );
    }
    return notifications;
  }

  async create(
    userId: string,
    input: { zoneId: string; vehicleId: string; startAt?: string }
  ) {
    const windowMinutes = await this.config.getReservationWindowMinutes();

    const vehicle = await requireOwnedActiveVehicle(userId, input.vehicleId);

    const zone = await prisma.parkingZone.findUnique({ where: { id: input.zoneId } });
    if (!zone || zone.status !== "ACTIVE") {
      throw new NotFoundError(`Zone '${input.zoneId}' not found.`);
    }

    const now = new Date();
    // A reservation is for a near-future arrival. Default: arrive "now".
    // The server owns the window: endAt is always startAt + arrival window.
    const startAt = input.startAt ? new Date(input.startAt) : now;
    if (Number.isNaN(startAt.getTime())) {
      throw new BadRequestError("'startAt' must be a valid date.");
    }
    if (startAt.getTime() < now.getTime() - CLOCK_SKEW_MS) {
      throw new BadRequestError("'startAt' cannot be in the past.");
    }
    if (startAt.getTime() > now.getTime() + MAX_RESERVATION_LEAD_MINUTES * MINUTE_MS + CLOCK_SKEW_MS) {
      throw new BadRequestError(`A reservation can start at most ${MAX_RESERVATION_LEAD_MINUTES} minutes from now.`);
    }
    const endAt = new Date(startAt.getTime() + windowMinutes * MINUTE_MS);

    try {
      return await prisma.$transaction(async (tx) => {
        // One current plan per driver. Taken before the zone lock (the assignment
        // path takes only this one), so the two paths cannot deadlock.
        await lockUserPlan(tx, userId);

        // Serialize reservations for THIS zone. Two concurrent creates for the
        // same zone must not both pass the capacity check, so each creator
        // takes a PostgreSQL advisory transaction lock keyed by the zone id.
        // The lock is transaction-scoped (auto-released on commit/rollback),
        // zone-granular (Zone B is never blocked by Zone A), and requires no
        // schema or infrastructure change.
        await lockZonePlans(tx, zone.id);

        // Expire overdue reservations first so stale ones stop protecting capacity.
        await this.expireOverdue(windowMinutes, tx);

        // Re-read the zone inside the transaction: the outer `zone` was fetched
        // before this transaction opened, so it can no longer be trusted for the
        // capacity check — an occupancy change (e.g. a camera entry) may have
        // committed in between.
        const currentZone = await tx.parkingZone.findUnique({ where: { id: zone.id } });
        // Status re-checked under the zone lock: an admin may have closed it.
        if (!currentZone || currentZone.status !== "ACTIVE") {
          throw new NotFoundError(`Zone '${zone.id}' not found.`);
        }

        // Duplicate-booking guard: while holding the zone lock, reject a new
        // reservation that overlaps an existing non-terminal reservation by the
        // same user for the same vehicle in the same zone. The zone lock makes
        // this check-then-insert race-free. Non-overlapping bookings (different
        // windows) and different vehicles are still allowed. Expired/cancelled
        // reservations (flipped by expireOverdue above) never block a re-book.
        const conflicting = await tx.reservation.findFirst({
          where: {
            userId,
            vehicleId: vehicle.id,
            zoneId: zone.id,
            status: { in: ["PENDING", "CONFIRMED", "ACTIVE"] },
            startAt: { lt: endAt },
            endAt: { gt: startAt },
          },
          select: { id: true },
        });
        if (conflicting) {
          throw new ConflictError("A reservation for this vehicle in this zone already overlaps the requested window.");
        }
        await assertNoOtherPlan(tx, userId, "RESERVATION");

        // Holds whose arrival windows overlap THIS booking's arrival, not
        // now: two "in 1 hour" bookings for the last space must collide.
        const protecting = await this.countActiveProtection(tx, zone.id, windowMinutes, startAt);
        if (currentZone.occupiedCount + protecting >= currentZone.capacity) {
          throw new ConflictError(`Zone '${zone.id}' has no available reservation capacity.`, {
            occupiedCount: currentZone.occupiedCount,
            reservedCount: protecting,
            capacity: currentZone.capacity,
          });
        }

        const reservation = await tx.reservation.create({
          data: {
            userId,
            vehicleId: vehicle.id,
            zoneId: zone.id,
            startAt,
            endAt,
            status: "CONFIRMED",
          },
          include: {
            zone: { select: { id: true, name: true, code: true } },
            vehicle: { select: { id: true, plateNumber: true, vehicleType: true } },
          },
        });

        return reservationResponse(reservation);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        throw new BadRequestError("Could not create reservation.");
      }
      throw err;
    }
  }

  async list(userId: string): Promise<ReservationResponse[]> {
    const windowMinutes = await this.config.getReservationWindowMinutes();
    await prisma.$transaction(async (tx) => {
      await this.expireOverdue(windowMinutes, tx);
    });
    const rows = await prisma.reservation.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      include: {
        zone: { select: { id: true, name: true, code: true } },
        vehicle: { select: { id: true, plateNumber: true, vehicleType: true } },
      },
    });
    return rows.map(reservationResponse);
  }

  async get(userId: string, reservationId: string): Promise<ReservationResponse> {
    const row = await prisma.reservation.findFirst({
      where: { id: reservationId, userId },
      include: {
        zone: { select: { id: true, name: true, code: true } },
        vehicle: { select: { id: true, plateNumber: true, vehicleType: true } },
      },
    });
    if (!row) {
      throw new NotFoundError("Reservation not found.");
    }
    return reservationResponse(row);
  }

  async cancel(userId: string, reservationId: string): Promise<ReservationResponse> {
    const existing = await prisma.reservation.findFirst({
      where: { id: reservationId, userId },
    });
    if (!existing) {
      throw new NotFoundError("Reservation not found.");
    }
    // ACTIVE means the vehicle is parked on this booking; the exit completes it.
    if (existing.status !== "PENDING" && existing.status !== "CONFIRMED") {
      throw new ForbiddenError("This reservation can no longer be cancelled.");
    }
    // Guarded: a concurrent entry/expiry that moved it first wins.
    const flipped = await prisma.reservation.updateMany({
      where: { id: reservationId, status: { in: ["PENDING", "CONFIRMED"] } },
      data: { status: "CANCELLED" },
    });
    if (flipped.count !== 1) {
      throw new ForbiddenError("This reservation can no longer be cancelled.");
    }
    const updated = await prisma.reservation.findUniqueOrThrow({
      where: { id: reservationId },
      include: {
        zone: { select: { id: true, name: true, code: true } },
        vehicle: { select: { id: true, plateNumber: true, vehicleType: true } },
      },
    });
    return reservationResponse(updated);
  }

  /**
   * Background sweep (owner decision 2026-11-30), run every minute by the API
   * process. Lazy expiry alone never told the app anything, and the
   * "Reservation expiring" alert was never sent.
   *   - expiring: one RESERVATION_EXPIRING notification per booking, sent
   *     RESERVATION_EXPIRING_NOTICE_MINUTES before its arrival window closes;
   *   - expired: no-shows past the window flip to EXPIRED.
   * Returns what changed so the caller can publish it after the writes.
   */
  async sweep(now: Date = new Date()): Promise<{ expired: ReservationResponse[]; notifications: Notification[] }> {
    const windowMs = (await this.config.getReservationWindowMinutes()) * MINUTE_MS;
    const noticeMs = RESERVATION_EXPIRING_NOTICE_MINUTES * MINUTE_MS;

    const notifications: Notification[] = [];
    const closing = await prisma.reservation.findMany({
      where: {
        status: { in: ["PENDING", "CONFIRMED"] },
        expiringNotifiedAt: null,
        // window closes at startAt + window: within the notice, not yet past
        startAt: { lte: new Date(now.getTime() - windowMs + noticeMs), gt: new Date(now.getTime() - windowMs) },
      },
      include: reservationInclude,
    });
    for (const r of closing) {
      const minutesLeft = Math.max(1, Math.ceil((r.startAt.getTime() + windowMs - now.getTime()) / MINUTE_MS));
      const sent = await prisma.$transaction(async (tx) => {
        // Guarded claim: a second sweeper (or a retry) can never double-send.
        const claimed = await tx.reservation.updateMany({
          where: { id: r.id, expiringNotifiedAt: null, status: { in: ["PENDING", "CONFIRMED"] } },
          data: { expiringNotifiedAt: now },
        });
        if (claimed.count !== 1) return null;
        return tx.notification.create({
          data: {
            zoneId: r.zoneId,
            userId: r.userId,
            type: "RESERVATION_EXPIRING",
            message: `Your reserved space in ${r.zone.name} is released in ${minutesLeft} min if ${r.vehicle.plateNumber} has not arrived.`,
            targetRole: "USER",
          },
        });
      });
      if (sent) notifications.push(sent);
    }

    const overdue = await prisma.reservation.findMany({
      where: { status: { in: ["PENDING", "CONFIRMED"] }, startAt: { lte: new Date(now.getTime() - windowMs) } },
      select: { id: true },
    });
    const ids = overdue.map((r) => r.id);
    if (ids.length > 0) {
      await prisma.reservation.updateMany({
        where: { id: { in: ids }, status: { in: ["PENDING", "CONFIRMED"] } },
        data: { status: "EXPIRED" },
      });
    }
    const expired = ids.length
      ? await prisma.reservation.findMany({ where: { id: { in: ids }, status: "EXPIRED" }, include: reservationInclude })
      : [];
    return { expired: expired.map(reservationResponse), notifications };
  }

  async adminList(): Promise<(ReservationResponse & { user: { id: string; name: string; email: string } })[]> {
    const windowMinutes = await this.config.getReservationWindowMinutes();
    await prisma.$transaction(async (tx) => this.expireOverdue(windowMinutes, tx));
    const rows = await prisma.reservation.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        user: { select: { id: true, name: true, email: true } },
        zone: { select: { id: true, name: true, code: true } },
        vehicle: { select: { id: true, plateNumber: true, vehicleType: true } },
      },
    });
    return rows.map((row) => ({ ...reservationResponse(row), user: row.user }));
  }

  async adminCancel(reservationId: string): Promise<ReservationResponse & { user: { id: string; name: string; email: string } }> {
    const existing = await prisma.reservation.findUnique({ where: { id: reservationId } });
    if (!existing) throw new NotFoundError("Reservation not found.");
    if (existing.status !== "PENDING" && existing.status !== "CONFIRMED") {
      throw new ForbiddenError("This reservation can no longer be cancelled.");
    }
    const updated = await prisma.reservation.update({
      where: { id: reservationId },
      data: { status: "CANCELLED" },
      include: {
        user: { select: { id: true, name: true, email: true } },
        zone: { select: { id: true, name: true, code: true } },
        vehicle: { select: { id: true, plateNumber: true, vehicleType: true } },
      },
    });
    return { ...reservationResponse(updated), user: updated.user };
  }
}
