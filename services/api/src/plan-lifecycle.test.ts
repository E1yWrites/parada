/**
 * Reservation / assignment / violation lifecycle regressions (2026-11-30 audit):
 * wrong-zone release, lead-time limits, future overbooking, zone closure,
 * the expiry sweep, the full-zone edit off-by-one, and appeal races.
 * Real HTTP API against the real test database.
 */
import request from "supertest";
import { prisma } from "@parada/database";
import { createApp } from "./app";
import { AuthService } from "./domain/auth";
import { ConfigService } from "./domain/config";
import { ReservationService } from "./domain/reservation";
import { MemoryMailer } from "./mail/mailer";
import { RealtimeHub, type RealtimeClient } from "./realtime/hub";
import { runReservationSweep } from "./realtime/reservationSweep";

const TABLES = [
  "verification_tokens", "user_avatars", "guest_sessions", "violation_appeals", "violations",
  "parking_fees", "reservations", "zone_assignments", "occupancy_anomalies", "occupancy_history",
  "notifications", "parking_sessions", "occupancy_events", "parking_slots", "cameras", "vehicles",
  "users", "parking_zones", "establishment_config", "revoked_tokens",
];
const CAMERA_API_KEY = "plan-lifecycle-key";
const MIN = 60_000;
const auth = new AuthService(
  { secret: "test-secret-key-for-testing-only-32chars", issuer: "parada-api-test", expiresIn: "1d" },
  { mailer: new MemoryMailer() }
);

let seq = 0;
async function driver() {
  seq += 1;
  const user = await prisma.user.create({ data: { name: `D${seq}`, email: `d${seq}@test.local`, passwordHash: "x", role: "USER" } });
  const car = await prisma.vehicle.create({
    data: { userId: user.id, plateNumber: `PL-${seq}`, normalizedPlate: `PL${seq}`, vehicleType: "CAR" },
  });
  const as = (req: request.Test) => req.set("Authorization", `Bearer ${auth.tokens.sign({ id: user.id, role: "USER" }).token}`);
  return { user, car, as };
}
async function admin() {
  const row = await prisma.user.create({ data: { name: "Admin", email: `admin${++seq}@test.local`, passwordHash: "x", role: "ADMIN" } });
  return (req: request.Test) => req.set("Authorization", `Bearer ${auth.tokens.sign({ id: row.id, role: "ADMIN" }).token}`);
}
function listen(hub: RealtimeHub, userId: string, role: "USER" | "ADMIN" = "USER") {
  const frames: string[] = [];
  const client: RealtimeClient = { id: `${userId}-${Math.random()}`, userId, role, write: (c) => frames.push(c) };
  hub.subscribe(client);
  return (type: string) => frames.filter((f) => f.includes(`\nevent: ${type}\n`)).map((f) => JSON.parse(f.split("data: ")[1]!));
}

beforeEach(async () => {
  for (const table of TABLES) await prisma.$executeRawUnsafe(`DELETE FROM "${table}";`);
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe("plan lifecycle", () => {
  it("parking in another zone releases the booking held elsewhere and tells the driver", async () => {
    const hub = new RealtimeHub();
    const app = createApp({ auth, realtimeHub: hub, cameraApiKey: CAMERA_API_KEY });
    const zoneA = await prisma.parkingZone.create({ data: { name: "Zone A", code: "LA", capacity: 1 } });
    const zoneB = await prisma.parkingZone.create({ data: { name: "Zone B", code: "LB", capacity: 2 } });
    await prisma.camera.create({ data: { zoneId: zoneB.id, name: "B In", identifier: "lb-in", gateType: "ENTRY", status: "ONLINE" } });
    const d = await driver();
    const events = listen(hub, d.user.id);
    const watcher = listen(hub, "someone-else");

    const booking = await d.as(request(app).post("/reservations")).send({ zoneId: zoneA.id, vehicleId: d.car.id }).expect(201);
    await request(app)
      .post(`/zones/${zoneB.id}/events`)
      .set("X-API-Key", CAMERA_API_KEY)
      .send({ cameraIdentifier: "lb-in", sourceEventId: "b-in-1", eventType: "ENTRY", detectedPlate: d.car.plateNumber, ocrConfidence: 0.9 })
      .expect(201);

    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: booking.body.data.id } })).status).toBe("CANCELLED");
    const notices = events("NOTIFICATION_CREATED").filter((e) => e.payload.type === "PLAN_RELEASED");
    expect(notices).toHaveLength(1);
    expect(notices[0].payload.message).toContain("Zone A");
    // Zone A's held space is visible again to everyone.
    const zoneASnapshots = watcher("ZONE_OCCUPANCY_UPDATED").filter((e) => e.payload.zoneId === zoneA.id);
    expect(zoneASnapshots.length).toBeGreaterThan(0);
  });

  it("a driver's own entry in another zone releases the booking too", async () => {
    const app = createApp({ auth });
    const zoneA = await prisma.parkingZone.create({ data: { name: "Zone A", code: "MA", capacity: 1 } });
    const zoneB = await prisma.parkingZone.create({ data: { name: "Zone B", code: "MB", capacity: 2 } });
    const d = await driver();
    const booking = await d.as(request(app).post("/reservations")).send({ zoneId: zoneA.id, vehicleId: d.car.id }).expect(201);
    await d.as(request(app).post("/sessions/entry")).send({ zoneId: zoneB.id, vehicleId: d.car.id }).expect(201);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: booking.body.data.id } })).status).toBe("CANCELLED");
    expect(await prisma.notification.count({ where: { userId: d.user.id, type: "PLAN_RELEASED" } })).toBe(1);
  });

  it("one visit uses one booking: a second booking in the same zone is released at entry", async () => {
    const app = createApp({ auth });
    const zone = await prisma.parkingZone.create({ data: { name: "Twice", code: "TW", capacity: 3 } });
    const d = await driver();
    const now = await d.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: d.car.id }).expect(201);
    const later = await d.as(request(app).post("/reservations"))
      .send({ zoneId: zone.id, vehicleId: d.car.id, startAt: new Date(Date.now() + 30 * MIN).toISOString() })
      .expect(201);
    const entry = await d.as(request(app).post("/sessions/entry")).send({ zoneId: zone.id, vehicleId: d.car.id }).expect(201);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: now.body.data.id } })).status).toBe("ACTIVE");
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: later.body.data.id } })).status).toBe("CANCELLED");
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: d.user.id, type: "PLAN_RELEASED" } });
    expect(notice.message).toContain("already parked");

    await d.as(request(app).post(`/sessions/${entry.body.data.session.id}/exit`)).send({}).expect(200);
    const live = (await d.as(request(app).get("/reservations")).expect(200)).body.data.filter(
      (r: { status: string }) => ["PENDING", "CONFIRMED", "ACTIVE"].includes(r.status)
    );
    expect(live).toHaveLength(0);
  });

  it("a booking or assignment cannot land in a zone an admin is closing", async () => {
    const app = createApp({ auth });
    const asAdmin = await admin();
    const zone = await prisma.parkingZone.create({ data: { name: "Race", code: "RC", capacity: 5 } });
    const booker = await driver();
    const assignee = await driver();
    const [close, booking, assignment] = await Promise.all([
      asAdmin(request(app).patch(`/admin/zones/${zone.id}`)).send({ status: "INACTIVE" }),
      booker.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: booker.car.id }),
      assignee.as(request(app).post("/assignments")).send({ zoneId: zone.id, vehicleId: assignee.car.id }),
    ]);
    expect(close.status).toBe(200);
    // Whatever order the three ran in, nothing is left live in the closed zone.
    expect([201, 404]).toContain(booking.status);
    expect([201, 404]).toContain(assignment.status);
    expect(await prisma.reservation.count({ where: { zoneId: zone.id, status: { in: ["PENDING", "CONFIRMED"] } } })).toBe(0);
    expect(await prisma.zoneAssignment.count({ where: { zoneId: zone.id, status: "ACTIVE" } })).toBe(0);
    // And once closed, new ones are refused.
    const late = await driver();
    await late.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: late.car.id }).expect(404);
  });

  it("reservations start within the next hour, never in the past, and the server sets the end", async () => {
    const app = createApp({ auth });
    const zone = await prisma.parkingZone.create({ data: { name: "Lead", code: "LD", capacity: 3 } });
    const d = await driver();
    const post = (body: Record<string, unknown>) => d.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: d.car.id, ...body });

    await post({ startAt: new Date(Date.now() - 30 * MIN).toISOString() }).expect(400);
    await post({ startAt: new Date(Date.now() + 2 * 60 * MIN).toISOString() }).expect(400);
    await post({ endAt: new Date(Date.now() + 24 * 60 * MIN).toISOString() }).expect(400);
    const ok = await post({ startAt: new Date(Date.now() + 60 * MIN).toISOString() }).expect(201);
    expect(new Date(ok.body.data.endAt).getTime() - new Date(ok.body.data.startAt).getTime()).toBe(15 * MIN);
  });

  it("two bookings for the same future arrival cannot both take the last space", async () => {
    const app = createApp({ auth });
    const zone = await prisma.parkingZone.create({ data: { name: "Last", code: "LS", capacity: 1 } });
    const first = await driver();
    const second = await driver();
    const inAnHour = new Date(Date.now() + 60 * MIN).toISOString();
    await first.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: first.car.id, startAt: inAnHour }).expect(201);
    await second.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: second.car.id, startAt: inAnHour }).expect(409);
    // Arriving now does not collide with the hold an hour out.
    await second.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: second.car.id }).expect(201);
  });

  it("a booking in use (vehicle parked) cannot be cancelled by the driver", async () => {
    const app = createApp({ auth });
    const zone = await prisma.parkingZone.create({ data: { name: "Use", code: "US", capacity: 2 } });
    const d = await driver();
    const booking = await d.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: d.car.id }).expect(201);
    await d.as(request(app).post("/sessions/entry")).send({ zoneId: zone.id, vehicleId: d.car.id }).expect(201);
    await d.as(request(app).patch(`/reservations/${booking.body.data.id}/cancel`)).expect(403);
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: booking.body.data.id } })).status).toBe("ACTIVE");
  });

  it("closing a zone cancels its upcoming bookings and assignments and notifies each driver", async () => {
    const hub = new RealtimeHub();
    const app = createApp({ auth, realtimeHub: hub });
    const asAdmin = await admin();
    const zone = await prisma.parkingZone.create({ data: { name: "Closing", code: "CL", capacity: 3 } });
    const booker = await driver();
    const assigned = await driver();
    const bookerEvents = listen(hub, booker.user.id);
    const assignedEvents = listen(hub, assigned.user.id);
    const booking = await booker.as(request(app).post("/reservations")).send({ zoneId: zone.id, vehicleId: booker.car.id }).expect(201);
    const assignment = await assigned.as(request(app).post("/assignments")).send({ zoneId: zone.id, vehicleId: assigned.car.id }).expect(201);
    // A long-lapsed assignment (still ACTIVE in the table) and a parked driver
    // must not be told their plan was cancelled.
    const old = await driver();
    const lapsed = await prisma.zoneAssignment.create({
      data: { userId: old.user.id, vehicleId: old.car.id, zoneId: zone.id, status: "ACTIVE", expiresAt: new Date(Date.now() - 60 * MIN) },
    });
    const parked = await driver();
    const parkedAssignment = await parked.as(request(app).post("/assignments")).send({ zoneId: zone.id, vehicleId: parked.car.id }).expect(201);
    await parked.as(request(app).post("/sessions/entry")).send({ zoneId: zone.id, vehicleId: parked.car.id }).expect(201);

    await asAdmin(request(app).patch(`/admin/zones/${zone.id}`)).send({ status: "INACTIVE" }).expect(200);

    expect((await prisma.zoneAssignment.findUniqueOrThrow({ where: { id: lapsed.id } })).status).toBe("EXPIRED");
    expect((await prisma.zoneAssignment.findUniqueOrThrow({ where: { id: parkedAssignment.body.data.id } })).status).toBe("ACTIVE");

    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: booking.body.data.id } })).status).toBe("CANCELLED");
    expect((await prisma.zoneAssignment.findUniqueOrThrow({ where: { id: assignment.body.data.id } })).status).toBe("REVOKED");
    expect(bookerEvents("RESERVATION_CANCELLED")).toHaveLength(1);
    expect(assignedEvents("ASSIGNMENT_CANCELLED")).toHaveLength(1);
    expect(bookerEvents("NOTIFICATION_CREATED")[0].payload.type).toBe("PLAN_RELEASED");
    expect(assignedEvents("NOTIFICATION_CREATED")[0].payload.type).toBe("PLAN_RELEASED");

    // Saving again (still inactive) releases nothing more.
    await asAdmin(request(app).patch(`/admin/zones/${zone.id}`)).send({ status: "INACTIVE" }).expect(200);
    expect(await prisma.notification.count({ where: { type: "PLAN_RELEASED" } })).toBe(2);
  });

  it("an admin can edit a full zone when the form resends its current capacity", async () => {
    const app = createApp({ auth });
    const asAdmin = await admin();
    const zone = await prisma.parkingZone.create({ data: { name: "Full", code: "FU", capacity: 2, occupiedCount: 2 } });
    const renamed = await asAdmin(request(app).patch(`/admin/zones/${zone.id}`)).send({ name: "Full North", capacity: 2 }).expect(200);
    expect(renamed.body.data.name).toBe("Full North");
    // A real reduction below occupancy is still refused.
    await asAdmin(request(app).patch(`/admin/zones/${zone.id}`)).send({ capacity: 1 }).expect(409);
  });

  it("the sweep sends one expiring alert, expires no-shows, and publishes both live", async () => {
    const hub = new RealtimeHub();
    const service = new ReservationService(new ConfigService());
    const zone = await prisma.parkingZone.create({ data: { name: "Sweep", code: "SW", capacity: 3 } });
    const closing = await driver();
    const lapsed = await driver();
    const closingEvents = listen(hub, closing.user.id);
    const lapsedEvents = listen(hub, lapsed.user.id);
    const watcher = listen(hub, "watcher");
    // Window is 15 min: closes in 3 min (inside the 5-min notice) / closed 1 min ago.
    const soon = await prisma.reservation.create({
      data: { userId: closing.user.id, vehicleId: closing.car.id, zoneId: zone.id, startAt: new Date(Date.now() - 12 * MIN), endAt: new Date(Date.now() + 3 * MIN), status: "CONFIRMED" },
    });
    const gone = await prisma.reservation.create({
      data: { userId: lapsed.user.id, vehicleId: lapsed.car.id, zoneId: zone.id, startAt: new Date(Date.now() - 16 * MIN), endAt: new Date(Date.now() - MIN), status: "CONFIRMED" },
    });

    await runReservationSweep(service, hub);
    await runReservationSweep(service, hub);

    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: soon.id } })).status).toBe("CONFIRMED");
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: gone.id } })).status).toBe("EXPIRED");
    const alerts = closingEvents("NOTIFICATION_CREATED").filter((e) => e.payload.type === "RESERVATION_EXPIRING");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].payload.message).toContain("3 min");
    expect(await prisma.notification.count({ where: { type: "RESERVATION_EXPIRING" } })).toBe(1);
    expect(lapsedEvents("RESERVATION_EXPIRED")).toHaveLength(1);
    expect(watcher("ZONE_OCCUPANCY_UPDATED").some((e) => e.payload.zoneId === zone.id)).toBe(true);
  });

  it("concurrent appeal reviews decide once; concurrent appeals open one", async () => {
    const app = createApp({ auth });
    const asAdmin = await admin();
    const zone = await prisma.parkingZone.create({ data: { name: "Fine", code: "FN", capacity: 2 } });
    const d = await driver();
    const violation = await prisma.violation.create({
      data: { userId: d.user.id, vehicleId: d.car.id, zoneId: zone.id, violationType: "WRONG_ZONE", fineAmount: 100 },
    });

    const appeals = await Promise.all(
      [1, 2].map(() => d.as(request(app).post(`/violations/${violation.id}/appeal`)).send({ reason: "Gate misread" }))
    );
    // The loser is refused either by the pre-check (409 already appealed) or
    // by the guarded status flip (403 no longer appealable), depending on timing.
    const statuses = appeals.map((r) => r.status).sort();
    expect(statuses[0]).toBe(201);
    expect([403, 409]).toContain(statuses[1]);
    expect(await prisma.violationAppeal.count()).toBe(1);

    const appeal = await prisma.violationAppeal.findFirstOrThrow();
    const reviews = await Promise.all([
      asAdmin(request(app).patch(`/admin/appeals/${appeal.id}/status`)).send({ status: "APPROVED" }),
      asAdmin(request(app).patch(`/admin/appeals/${appeal.id}/status`)).send({ status: "REJECTED" }),
    ]);
    expect(reviews.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.notification.count({ where: { type: "VIOLATION_APPEAL_RESULT" } })).toBe(1);
    const settled = await prisma.violation.findUniqueOrThrow({ where: { id: violation.id } });
    const winner = reviews.find((r) => r.status === 200)!;
    expect(settled.status).toBe(winner.body.data.status === "APPROVED" ? "DISMISSED" : "UPHELD");
  });
});
