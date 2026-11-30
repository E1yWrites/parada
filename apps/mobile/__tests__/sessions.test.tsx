import { StyleSheet } from "react-native";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/src/test/utils";
import SessionsScreen from "@/app/(tabs)/sessions";
import { PopupProvider } from "@/src/providers/PopupProvider";
import { api, ApiError, type SessionDto } from "@/lib/api/client";

// The receipt sheet lives in PopupProvider; its realtime feed is not under test here.
jest.mock("@/src/lib/realtime", () => ({ subscribeRealtimeEvents: () => () => undefined }));

jest.mock("@/lib/api/client", () => {
  const actual = jest.requireActual("@/lib/api/client");
  return {
    ...actual,
    api: {
      me: jest.fn(),
      login: jest.fn(),
      register: jest.fn(),
      logout: jest.fn(),
      zones: jest.fn(),
      vehicles: jest.fn(),
      createVehicle: jest.fn(),
      sessions: jest.fn(),
      activeSession: jest.fn(),
    },
  };
});

const session = (over: Partial<SessionDto>): SessionDto => ({
  id: "s1",
  zoneId: "z1",
  userId: "u1",
  vehicleId: "v1",
  entryEventId: "e1",
  exitEventId: "e2",
  // Local-part timestamps so "2026-09-01 10:00" assertions hold in any TZ.
  enteredAt: new Date(2026, 8, 1, 10, 0, 0).toISOString(),
  exitedAt: new Date(2026, 8, 1, 10, 51, 0).toISOString(),
  durationSeconds: 3060,
  feeAmount: null,
  status: "COMPLETED",
  zone: { id: "z1", name: "Zone A", code: "A" },
  vehicle: { id: "v1", plateNumber: "XYZ-5678", vehicleType: "MOTORCYCLE" },
  entryEvent: { id: "e1", detectedAt: new Date(2026, 8, 1, 10, 0, 0).toISOString() },
  exitEvent: { id: "e2", detectedAt: new Date(2026, 8, 1, 10, 51, 0).toISOString() },
  ...over,
});

const active = session({
  id: "sa",
  exitEventId: null,
  exitedAt: null,
  durationSeconds: null,
  status: "ACTIVE",
  vehicle: { id: "v9", plateNumber: "ACT-100", vehicleType: "CAR" },
  entryEvent: { id: "ea", detectedAt: new Date(2026, 8, 1, 10, 0, 0).toISOString() },
  exitEvent: null,
});

const completed = session({});

beforeEach(() => {
  jest.clearAllMocks();
  (api.sessions as jest.Mock).mockResolvedValue([active, completed]);
});

describe("sessions screen", () => {
  it("opens a completed session's receipt (duration and fee) when its row is tapped", async () => {
    (api.sessions as jest.Mock).mockResolvedValue([session({ feeAmount: 30 })]);
    await renderWithProviders(
      <PopupProvider>
        <SessionsScreen />
      </PopupProvider>,
    );

    fireEvent.press(await screen.findByTestId("session-s1"));

    expect(await screen.findByTestId("popup-sheet-ended")).toBeOnTheScreen();
    expect(screen.getByText("Session ended")).toBeOnTheScreen();
    expect(screen.getByTestId("popup-ended-duration")).toHaveTextContent("51m");
    expect(screen.getByTestId("popup-ended-fee")).toHaveTextContent(/30/);
  });

  it("spaces history cards by the list gap alone (no separator doubling it)", async () => {
    await renderWithProviders(<SessionsScreen />);
    await waitFor(() => expect(screen.getByText("1 completed")).toBeOnTheScreen());
    const list = screen.container.queryAll((node) => node.type === "RCTScrollView")[0]!;
    // contentContainerStyle's gap already separates cells; a separator on top
    // of it rendered 24pt between cards instead of the 12pt design step.
    expect(list.props.ItemSeparatorComponent).toBeUndefined();
    expect(StyleSheet.flatten(list.props.contentContainerStyle)).toMatchObject({ gap: 12 });
  });

  it("is history only: completed sessions, and no active-session banner (that lives on Now)", async () => {
    await renderWithProviders(<SessionsScreen />);

    await waitFor(() => expect(screen.getByText("1 completed")).toBeOnTheScreen());
    expect(screen.queryByTestId("active-session")).not.toBeOnTheScreen();
    expect(screen.queryByText("ACT-100")).not.toBeOnTheScreen();
    expect(screen.getByTestId("sessions-screen-title")).toHaveTextContent("History");
    // History is all completed: no per-card "Completed" badge, only live sessions are marked.
    expect(screen.queryByText("Completed")).not.toBeOnTheScreen();
  });

  it("shows completed session details (times, duration)", async () => {
    await renderWithProviders(<SessionsScreen />);

    await waitFor(() => expect(screen.getByText("XYZ-5678")).toBeOnTheScreen());
    const entered = screen.getAllByText("2026-09-01 10:00");
    expect(entered.length).toBeGreaterThan(0);
    expect(screen.getByText("51m")).toBeOnTheScreen();
  });

  it("shows an empty state when there are no sessions", async () => {
    (api.sessions as jest.Mock).mockResolvedValue([]);
    await renderWithProviders(<SessionsScreen />);

    expect(await screen.findByText("No completed sessions yet")).toBeOnTheScreen();
  });

  it("shows a single primary error state when loading fails", async () => {
    (api.sessions as jest.Mock).mockRejectedValue(new ApiError("BAD_GATEWAY", "Sessions unavailable.", 502));
    await renderWithProviders(<SessionsScreen />);

    await waitFor(() => expect(screen.getByTestId("sessions-error")).toBeOnTheScreen());
    expect(screen.getAllByText("Sessions unavailable.")).toHaveLength(1);
    expect(screen.getByTestId("sessions-error-retry")).toBeOnTheScreen();
    expect(screen.queryByTestId("sessions-header-state")).not.toBeOnTheScreen();
  });

  it("renders GUEST identity for an account-less session", async () => {
    (api.sessions as jest.Mock).mockResolvedValue([
      session({ id: "sg", userId: null, vehicleId: null, vehicle: null }),
    ]);
    await renderWithProviders(<SessionsScreen />);

    await waitFor(() => expect(screen.getByTestId("session-sg-plate")).toHaveTextContent("GUEST"));
    expect(screen.queryByText("null")).not.toBeOnTheScreen();
    expect(screen.queryByText("undefined")).not.toBeOnTheScreen();
    expect(screen.queryByText("INVALID_SESSION_RESPONSE")).not.toBeOnTheScreen();
  });

  it("shows the backend fee for a completed session", async () => {
    (api.sessions as jest.Mock).mockResolvedValue([session({ id: "sf", feeAmount: 30 })]);
    await renderWithProviders(<SessionsScreen />);

    await waitFor(() => expect(screen.getByTestId("session-sf-fee")).toHaveTextContent("₱30.00"));
  });

  it("does not show a fee row when feeAmount is null", async () => {
    await renderWithProviders(<SessionsScreen />);

    await waitFor(() => expect(screen.getByTestId("session-s1")).toBeOnTheScreen());
    expect(screen.queryByTestId("session-s1-fee")).not.toBeOnTheScreen();
  });
});