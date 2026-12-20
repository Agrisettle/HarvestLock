/**
 * RFC 5545 (iCalendar) output for the per-party deadline feed (#608).
 * Pure functions only; persistence lives in db/calendarFeeds.ts.
 */

export interface IcsEvent {
  uid: string;
  /** Unix seconds. */
  start: number;
  summary: string;
  description: string;
  sequence: number;
  /** Unix seconds of the last change to this event. */
  stamp: number;
  cancelled?: boolean;
}

const CRLF = "\r\n";

/** TEXT escaping per RFC 5545 section 3.3.11. */
export function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
}

/** Folds a content line at 75 octets without splitting a UTF-8 sequence (section 3.1). */
export function foldLine(line: string): string {
  const out: string[] = [];
  let current = "";
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > limit) {
      out.push(current);
      current = " ";
      bytes = 1;
      limit = 75;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join(CRLF);
}

export function formatUtc(unixSecs: number): string {
  return new Date(unixSecs * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function buildIcs(calendarName: string, events: IcsEvent[]): string {
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//HarvestLock//Deadline Feed//EN",
    "CALSCALE:GREGORIAN",
    `X-WR-CALNAME:${escapeText(calendarName)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];
  for (const e of events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${e.uid}`,
      `DTSTAMP:${formatUtc(e.stamp)}`,
      `DTSTART:${formatUtc(e.start)}`,
      "DURATION:PT1H",
      `SUMMARY:${escapeText(e.summary)}`,
      `DESCRIPTION:${escapeText(e.description)}`,
      `SEQUENCE:${e.sequence}`,
      `STATUS:${e.cancelled ? "CANCELLED" : "CONFIRMED"}`,
      "TRANSP:TRANSPARENT",
    );
    if (!e.cancelled) {
      lines.push(
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-P1D",
        `DESCRIPTION:${escapeText(e.summary)}`,
        "END:VALARM",
      );
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join(CRLF) + CRLF;
}

import type { Commitment } from "./stellar/client.js";

const TERMINAL = new Set(["Settled", "Cancelled", "Defaulted", "Forfeited"]);

export interface DeadlineEvent {
  uid: string;
  start: number;
  summary: string;
  description: string;
}

/**
 * The open deadlines of one commitment, from the contract's own fields. A
 * deadline is listed only while it still matters (not claimed, not funded,
 * commitment not finished), so completing the step removes the event.
 * Contains only on-chain commitment terms: no phone numbers, names or other
 * parties' off-chain data.
 */
export function deadlineEvents(contractId: string, c: Commitment): DeadlineEvent[] {
  if (TERMINAL.has(c.status)) return [];
  const short = `${contractId.slice(0, 6)}…${contractId.slice(-4)}`;
  const out: DeadlineEvent[] = [];
  const add = (kind: string, secs: bigint, summary: string, what: string) => {
    if (secs <= 0n) return;
    out.push({
      uid: `${contractId}-${kind}@harvestlock`,
      start: Number(secs),
      summary: `${summary} (${short})`,
      description: `${what} Commitment ${contractId}, status ${c.status}.`,
    });
  };
  if (!c.advance1_claimed && !c.advance1_expired) {
    add("advance1", c.advance1_deadline, "HarvestLock: advance 1 claim deadline", "The first advance must be claimed by this time.");
  }
  if (!c.advance2_claimed && !c.advance2_expired) {
    add("advance2", c.advance2_deadline, "HarvestLock: advance 2 claim deadline", "The second advance must be claimed by this time.");
  }
  if (!c.remainder_funded) {
    add("remainder", c.remainder_deadline, "HarvestLock: remainder funding deadline", "The buyer must fund the remainder by this time.");
  }
  if (c.status !== "Delivered") {
    add("delivery", c.delivery_deadline, "HarvestLock: delivery deadline", "Delivery must be confirmed by this time.");
  }
  if (c.fx_resolved && c.fx_shortfall_amount > 0n && !c.fx_shortfall_funded) {
    add("fx-shortfall", c.fx_shortfall_deadline, "HarvestLock: FX shortfall funding deadline", "The currency shortfall must be funded by this time.");
  }
  if (c.status === "Disputed") {
    add("dispute", c.dispute_deadline, "HarvestLock: dispute window", "The dispute window closes at this time.");
  }
  return out;
}
