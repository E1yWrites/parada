import type { ReservationService } from "../domain/reservation";
import type { RealtimeHub } from "./hub";
import { publishNotifications, publishZoneSnapshot } from "./occupancyEvents";

/**
 * One sweep: "Reservation expiring" alerts and no-show expiry, published live.
 * Expired holds free a space, so each affected zone's snapshot is pushed too.
 */
export async function runReservationSweep(reservations: ReservationService, hub: RealtimeHub): Promise<void> {
  const { expired, notifications } = await reservations.sweep();
  const occurredAt = new Date().toISOString();
  for (const r of expired) {
    hub.publish({ type: "RESERVATION_EXPIRED", occurredAt, payload: r }, { audience: "USER", userId: r.userId });
  }
  publishNotifications(hub, notifications, occurredAt);
  for (const zoneId of new Set(expired.map((r) => r.zoneId))) {
    await publishZoneSnapshot(hub, zoneId, undefined, occurredAt);
  }
}

/** Runs the sweep every `intervalMs` in this process. Never overlaps itself; a failed sweep is logged and retried next tick. */
export function startReservationSweeper(
  reservations: ReservationService,
  hub: RealtimeHub,
  intervalMs: number
): () => void {
  // ponytail: in-process timer, fine for the single API instance; move to a DB-locked job if the API is scaled out (the guarded claims already prevent double alerts).
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runReservationSweep(reservations, hub)
      .catch((err: unknown) => console.error("[api] reservation sweep failed:", err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
