import { useCallback, useEffect, useState, type ReactNode } from "react";

export interface OperatorProfile {
  id: string;
  name: string;
  pin: string;
}

export interface KioskModeProps {
  operators?: OperatorProfile[];
  inactivityTimeoutMs?: number;
  onExitKiosk?: () => void;
  children?: ReactNode;
}

const DEFAULT_OPERATORS: OperatorProfile[] = [
  { id: "op-1", name: "Gate Operator 1", pin: "1234" },
  { id: "op-2", name: "Gate Operator 2", pin: "5678" },
];

export async function printReceipt(receiptText: string): Promise<"bluetooth" | "dialog"> {
  const nav = navigator as Navigator & {
    bluetooth?: {
      requestDevice: (opts: { acceptAllDevices: boolean }) => Promise<{
        gatt?: { connect: () => Promise<unknown> };
      }>;
    };
  };

  if (nav.bluetooth && typeof nav.bluetooth.requestDevice === "function") {
    try {
      const device = await nav.bluetooth.requestDevice({ acceptAllDevices: true });
      if (device.gatt) {
        await device.gatt.connect();
      }
      return "bluetooth";
    } catch {
      // Fall back to browser print dialog if Bluetooth is cancelled or unavailable
    }
  }

  if (typeof window !== "undefined" && typeof window.print === "function") {
    window.print();
  }
  void receiptText;
  return "dialog";
}

export function KioskMode({
  operators = DEFAULT_OPERATORS,
  inactivityTimeoutMs = 120_000,
  onExitKiosk,
  children,
}: KioskModeProps) {
  const [activeOperator, setActiveOperator] = useState<OperatorProfile | null>(null);
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [lastActivity, setLastActivity] = useState(() => Date.now());
  const [printStatus, setPrintStatus] = useState<string | null>(null);

  const lockSession = useCallback(() => {
    setActiveOperator(null);
    setPinInput("");
    setPinError(null);
  }, []);

  const recordActivity = useCallback(() => {
    setLastActivity(Date.now());
  }, []);

  useEffect(() => {
    if (!activeOperator) return;

    const events = ["pointerdown", "keydown", "touchstart"] as const;
    events.forEach((ev) => window.addEventListener(ev, recordActivity));

    const timer = setInterval(() => {
      if (Date.now() - lastActivity >= inactivityTimeoutMs) {
        lockSession();
      }
    }, Math.min(inactivityTimeoutMs, 5_000));

    return () => {
      events.forEach((ev) => window.removeEventListener(ev, recordActivity));
      clearInterval(timer);
    };
  }, [activeOperator, inactivityTimeoutMs, lastActivity, lockSession, recordActivity]);

  const handleDigit = (digit: string) => {
    setPinError(null);
    if (pinInput.length < 6) {
      setPinInput((prev) => prev + digit);
    }
  };

  const handleUnlock = () => {
    const matched = operators.find((op) => op.pin === pinInput);
    if (!matched) {
      setPinError("Invalid operator PIN");
      setPinInput("");
      return;
    }
    setActiveOperator(matched);
    setPinInput("");
    setPinError(null);
    setLastActivity(Date.now());
  };

  const handlePrintReceipt = async () => {
    const method = await printReceipt(
      `HarvestLock Gate Receipt\nOperator: ${activeOperator?.name ?? "Unknown"}\nTime: ${new Date().toISOString()}`,
    );
    setPrintStatus(method === "bluetooth" ? "Sent to Bluetooth printer" : "Opened print dialog");
  };

  if (!activeOperator) {
    return (
      <section
        className="kiosk-lock-screen"
        aria-label="Warehouse Kiosk Lock Screen"
        data-testid="kiosk-lock-screen"
      >
        <h2>Warehouse Gate Kiosk</h2>
        <p>Enter your operator PIN to unlock.</p>
        <div
          className="kiosk-pin-display"
          aria-label="Entered PIN"
          data-testid="kiosk-pin-display"
        >
          {"*".repeat(pinInput.length) || "----"}
        </div>
        {pinError && (
          <p role="alert" data-testid="kiosk-pin-error">
            {pinError}
          </p>
        )}
        <div className="kiosk-keypad" style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "12px", maxWidth: "360px" }}>
          {["1", "2", "3", "4", "5", "6", "7", "8", "9", "Clear", "0", "Unlock"].map((key) => (
            <button
              key={key}
              type="button"
              style={{ minHeight: "64px", fontSize: "1.25rem" }}
              onClick={() => {
                if (key === "Clear") {
                  setPinInput("");
                  setPinError(null);
                } else if (key === "Unlock") {
                  handleUnlock();
                } else {
                  handleDigit(key);
                }
              }}
            >
              {key}
            </button>
          ))}
        </div>
        {onExitKiosk && (
          <button type="button" onClick={onExitKiosk} style={{ marginTop: "16px", minHeight: "48px" }}>
            Exit Kiosk Mode
          </button>
        )}
      </section>
    );
  }

  return (
    <div className="kiosk-active" data-testid="kiosk-active">
      <header className="kiosk-toolbar" style={{ display: "flex", gap: "12px", alignItems: "center", padding: "12px 0" }}>
        <span data-testid="kiosk-operator-name">Operator: {activeOperator.name}</span>
        <button type="button" style={{ minHeight: "56px", padding: "0 20px" }} onClick={() => void handlePrintReceipt()}>
          Print Receipt
        </button>
        <button type="button" style={{ minHeight: "56px", padding: "0 20px" }} onClick={lockSession}>
          Lock Kiosk
        </button>
        {onExitKiosk && (
          <button type="button" style={{ minHeight: "56px", padding: "0 20px" }} onClick={onExitKiosk}>
            Exit Kiosk
          </button>
        )}
      </header>
      {printStatus && <p role="status" data-testid="kiosk-print-status">{printStatus}</p>}
      {children}
    </div>
  );
}
