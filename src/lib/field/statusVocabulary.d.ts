export type FieldStatus =
  | "sos" | "pending" | "enroute" | "arrived" | "resolved" | "cancelled" | "queued" | "duplicate"
  | "radio" | "nfc" | "online" | "degraded" | "offline" | "unknown" | "staged_in" | "staged_out";

export declare const FIELD_STATUS: Readonly<Record<Uppercase<FieldStatus>, FieldStatus>>;
export declare const FIELD_STATUS_LABELS: Readonly<Record<FieldStatus, string>>;
export declare const CRITICAL_FIELD_STATUSES: readonly FieldStatus[];
export declare const INCIDENT_STATUS: Readonly<{
  OPEN: "open";
  ASSIGNED: "assigned";
  ACKNOWLEDGED: "acknowledged";
  RESOLVED: "resolved";
}>;
export declare const INCIDENT_STATUS_VALUES: readonly ["open", "assigned", "acknowledged", "resolved"];

export declare function getFieldStatusLabel(status: string): string;
export declare function getFieldStatusKey(status: string): string;
export declare function isFieldStatus(status: unknown): status is FieldStatus;
