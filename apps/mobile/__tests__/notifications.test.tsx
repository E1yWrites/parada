import { __router } from "expo-router";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/src/test/utils";
import NotificationsScreen from "@/app/notifications";
import { api, ApiError } from "@/lib/api/client";
import type { NotificationResponse } from "@parada/types";

jest.mock("@/lib/api/client", () => {
  const actual = jest.requireActual("@/lib/api/client");
  return {
    ...actual,
    api: {
      notifications: jest.fn(),
      markNotificationRead: jest.fn(),
      markAllNotificationsRead: jest.fn(),
    },
  };
});

const zone = { id: "z1", name: "Zone A", code: "A" };

const base = (over: Partial<NotificationResponse>): NotificationResponse => ({
  id: "n1",
  zoneId: "z1",
  type: "WRONG_ZONE_WARNING",
  message: "You entered Zone C — you're assigned Zone A.",
  read: false,
  createdAt: "2026-09-06T10:00:00.000Z",
  zone,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  (api.markNotificationRead as jest.Mock).mockResolvedValue({ id: "n1", read: true });
});

describe("notifications screen", () => {
  it("groups notifications into Today and Earlier", async () => {
    const justNow = new Date(Date.now() - 60_000).toISOString();
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    (api.notifications as jest.Mock).mockResolvedValue({
      notifications: [
        base({ id: "n1", createdAt: justNow, message: "Today's alert" }),
        base({ id: "n2", createdAt: tenDaysAgo, message: "Older alert", type: "VIOLATION_ISSUED" }),
      ],
      unreadCount: 1,
    });

    await renderWithProviders(<NotificationsScreen />);

    expect(await screen.findByText("TODAY")).toBeOnTheScreen();
    expect(screen.getByText("EARLIER")).toBeOnTheScreen();
    expect(screen.getByText("Today's alert")).toBeOnTheScreen();
    expect(screen.getByText("Older alert")).toBeOnTheScreen();
  });

  it("shows an empty state with no notifications", async () => {
    (api.notifications as jest.Mock).mockResolvedValue({ notifications: [], unreadCount: 0 });
    await renderWithProviders(<NotificationsScreen />);

    expect(await screen.findByText("No notifications yet")).toBeOnTheScreen();
  });

  it("shows an error state and retries", async () => {
    (api.notifications as jest.Mock)
      .mockRejectedValueOnce(new ApiError("NETWORK", "Cannot reach the PARADA server.", 0))
      .mockResolvedValueOnce({ notifications: [], unreadCount: 0 });
    await renderWithProviders(<NotificationsScreen />);

    expect(await screen.findByText("Cannot reach the PARADA server.")).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId("notifications-error-retry"));
    await waitFor(() => expect(screen.getByText("No notifications yet")).toBeOnTheScreen());
  });

  it("marks an unread notification as read on tap", async () => {
    (api.notifications as jest.Mock).mockResolvedValue({
      notifications: [base({ id: "n1", read: false })],
      unreadCount: 1,
    });
    await renderWithProviders(<NotificationsScreen />);

    await fireEvent.press(await screen.findByTestId("notification-n1"));
    await waitFor(() => expect(api.markNotificationRead).toHaveBeenCalledWith("n1"));
  });

  it("marks everything read with one bulk request and no per-row calls", async () => {
    (api.markAllNotificationsRead as jest.Mock).mockResolvedValue({ updated: 2 });
    (api.notifications as jest.Mock).mockResolvedValue({
      notifications: [base({ id: "n1", read: false }), base({ id: "n2", read: false })],
      unreadCount: 2,
    });
    await renderWithProviders(<NotificationsScreen />);

    await fireEvent.press(await screen.findByTestId("notifications-mark-all-read"));
    await waitFor(() => expect(api.markAllNotificationsRead).toHaveBeenCalledTimes(1));
    expect(api.markNotificationRead).not.toHaveBeenCalled();
  });

  it("gives Mark all read a 44pt target and exposes its busy state", async () => {
    (api.markAllNotificationsRead as jest.Mock).mockReturnValue(new Promise(() => {}));
    (api.notifications as jest.Mock).mockResolvedValue({
      notifications: [base({ id: "n1", read: false })],
      unreadCount: 1,
    });
    await renderWithProviders(<NotificationsScreen />);

    const button = await screen.findByTestId("notifications-mark-all-read");
    const style = [button.props.style].flat(Infinity).reduce((a, x) => ({ ...a, ...(x || {}) }), {});
    expect(style.minHeight).toBeGreaterThanOrEqual(44);
    await fireEvent.press(button);
    await waitFor(() =>
      expect(screen.getByTestId("notifications-mark-all-read").props.accessibilityState).toMatchObject({
        busy: true,
        disabled: true,
      }),
    );
  });

  it("opens History (where session receipts are) from a Parking complete notification", async () => {
    __router.push.mockClear();
    (api.notifications as jest.Mock).mockResolvedValue({
      notifications: [base({ id: "n1", type: "SESSION_COMPLETED", message: "Your parking session ended. Parking fee: PHP 20.00." })],
      unreadCount: 1,
    });
    await renderWithProviders(<NotificationsScreen />);

    fireEvent.press(await screen.findByTestId("notification-n1"));

    expect(__router.push).toHaveBeenCalledWith("/sessions");
    await waitFor(() => expect(api.markNotificationRead).toHaveBeenCalledWith("n1"));
  });

  it("does not re-mark an already-read notification", async () => {
    (api.notifications as jest.Mock).mockResolvedValue({
      notifications: [base({ id: "n1", read: true })],
      unreadCount: 0,
    });
    await renderWithProviders(<NotificationsScreen />);

    await fireEvent.press(await screen.findByTestId("notification-n1"));
    expect(api.markNotificationRead).not.toHaveBeenCalled();
  });
});
