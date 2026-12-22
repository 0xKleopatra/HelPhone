import { CRITICAL_FIELD_STATUSES, FIELD_STATUS } from './statusVocabulary.js';

/**
 * Compact 2-letter wire status codes (ISP-135: localized strings compress to
 * codes over 150-byte radio frames). A pure codec over statusVocabulary.js.
 *
 * Codes are shared between instances on different versions, so the table is
 * append-only: add a code for a new status, never reassign or remove one.
 */

export const STATUS_CODES = Object.freeze({
  [FIELD_STATUS.SOS]: "S0",
  [FIELD_STATUS.PENDING]: "PD",
  [FIELD_STATUS.ENROUTE]: "EN",
  [FIELD_STATUS.ARRIVED]: "AR",
  [FIELD_STATUS.RESOLVED]: "RS",
  [FIELD_STATUS.CANCELLED]: "CC",
  [FIELD_STATUS.QUEUED]: "QU",
  [FIELD_STATUS.DUPLICATE]: "DP",
  [FIELD_STATUS.RADIO]: "RD",
  [FIELD_STATUS.NFC]: "NF",
  [FIELD_STATUS.ONLINE]: "ON",
  [FIELD_STATUS.DEGRADED]: "DG",
  [FIELD_STATUS.OFFLINE]: "OF",
  [FIELD_STATUS.STAGED_IN]: "IN",
  [FIELD_STATUS.STAGED_OUT]: "OT",
  [FIELD_STATUS.UNKNOWN]: "UN",
});

const STATUS_BY_CODE = new Map(Object.entries(STATUS_CODES).map(([status, code]) => [code, status]));

export function statusCode(name) {
  return STATUS_CODES[name] || STATUS_CODES[FIELD_STATUS.UNKNOWN];
}

/**
 * Reads a wire code. A code this version does not know (a newer sender, or
 * corruption) is `unknown` and `degraded`, never another status.
 */
export function decodeStatusCode(code) {
  const key = typeof code === "string" ? code.trim().toUpperCase() : "";
  const status = STATUS_BY_CODE.get(key) ?? FIELD_STATUS.UNKNOWN;
  return { status, degraded: status === FIELD_STATUS.UNKNOWN };
}

/**
 * Applies a received code to the status already held. An unreadable code never
 * replaces a critical status; it only marks it as degraded.
 */
export function applyStatusCode(current, code) {
  const received = decodeStatusCode(code);
  if (received.degraded && CRITICAL_FIELD_STATUSES.includes(current)) {
    return { status: current, degraded: true };
  }
  return received;
}
