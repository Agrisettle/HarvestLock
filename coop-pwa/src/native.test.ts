import { describe, it, expect, vi, beforeEach } from "vitest";

const pluginListeners = vi.hoisted(() => ({
  sms: {
    isAvailable: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    addListener: vi.fn(),
  },
  sync: {
    schedule: vi.fn(),
    cancel: vi.fn(),
  },
  native: true,
  platform: "android",
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => pluginListeners.native,
    getPlatform: () => pluginListeners.platform,
  },
  registerPlugin: (name: string) => (name === "SmsOtpAutofill" ? pluginListeners.sms : pluginListeners.sync),
}));

const { enableBackgroundSync, disableBackgroundSync, isNativeAndroid, startSmsOtpAutofill } = await import("./native");

beforeEach(() => {
  vi.clearAllMocks();
  pluginListeners.native = true;
  pluginListeners.platform = "android";
  pluginListeners.sms.isAvailable.mockResolvedValue({ available: true });
  pluginListeners.sms.start.mockResolvedValue(undefined);
  pluginListeners.sms.stop.mockResolvedValue(undefined);
  pluginListeners.sms.addListener.mockResolvedValue({ remove: vi.fn() });
  pluginListeners.sync.schedule.mockResolvedValue(undefined);
  pluginListeners.sync.cancel.mockResolvedValue(undefined);
});

describe("Capacitor native bridge (#623)", () => {
  it("detects native Android only when running inside the wrapper", () => {
    expect(isNativeAndroid()).toBe(true);
    pluginListeners.native = false;
    expect(isNativeAndroid()).toBe(false);
    pluginListeners.native = true;
    pluginListeners.platform = "web";
    expect(isNativeAndroid()).toBe(false);
  });

  it("starts SMS OTP autofill and forwards only valid 6-digit codes", async () => {
    let emit: ((event: { code?: string }) => void) | undefined;
    pluginListeners.sms.addListener.mockImplementation((_event: string, cb: (e: { code?: string }) => void) => {
      emit = cb;
      return Promise.resolve({ remove: vi.fn() });
    });
    const onOtp = vi.fn();
    const stop = await startSmsOtpAutofill(onOtp);

    expect(pluginListeners.sms.start).toHaveBeenCalledWith({ otpLength: 6 });
    emit?.({ code: "123456" });
    emit?.({ code: "12345" });
    emit?.({ code: "abcdef" });
    expect(onOtp).toHaveBeenCalledTimes(1);
    expect(onOtp).toHaveBeenCalledWith("123456");

    stop();
    expect(pluginListeners.sms.stop).toHaveBeenCalled();
  });

  it("is a no-op on the web where no native plugin exists", async () => {
    pluginListeners.native = false;
    const stop = await startSmsOtpAutofill(vi.fn());
    expect(typeof stop).toBe("function");
    expect(pluginListeners.sms.start).not.toHaveBeenCalled();
    await expect(enableBackgroundSync()).resolves.toBe(false);
    await expect(disableBackgroundSync()).resolves.toBeUndefined();
  });

  it("schedules background sync at no less than 15 minutes", async () => {
    await expect(enableBackgroundSync(5)).resolves.toBe(true);
    expect(pluginListeners.sync.schedule).toHaveBeenCalledWith({ intervalMinutes: 15 });
    await expect(enableBackgroundSync(60)).resolves.toBe(true);
    expect(pluginListeners.sync.schedule).toHaveBeenCalledWith({ intervalMinutes: 60 });
    await disableBackgroundSync();
    expect(pluginListeners.sync.cancel).toHaveBeenCalled();
  });
});
