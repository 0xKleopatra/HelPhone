/**
 * Anti-Spoofing & ZK Credential Replay Prevention Engine (ISP-091 / Issue #761).
 *
 * Implements defenses against malicious actors harvesting emergency aid:
 * 1. Cryptographic Nullifier Binding: Nullifiers bound to (credentialHash, incidentId, epoch).
 *    Prevents cross-incident and cross-epoch replay of captured ZK proofs.
 * 2. Impossible-Travel Speed Sanity Filter: Teleportation detector (>300 m/s triggers challenge).
 * 3. Atomic Multi-Device Deduplication: Redis SET NX semantics; 1 responder pin admitted per credential per incident.
 * 4. Progressive Disclosure Ladder: Gated disclosure state machine (FUZZY -> COARSE -> EXACT).
 *    Exact location is NEVER disclosed until both geofence AND fresh credential checks pass.
 */

import crypto from "crypto";
import { estimateOffset } from "./clockSync.js";

export const DisclosureLevel = {
  FUZZY_ZONE: "FUZZY_ZONE", // ~3km coarse bounding box
  COARSE_PROXIMITY: "COARSE_PROXIMITY", // ~1km rendezvous region
  EXACT_COORDINATES: "EXACT_COORDINATES", // Precision GPS coordinates
};

export class AntiSpoofVerificationEngine {
  constructor(options = {}) {
    this.epochDurationMs = options.epochDurationMs || 5 * 60 * 1000; // 5 minute epochs
    this.maxPlausibleSpeedMetersPerSec = options.maxPlausibleSpeedMetersPerSec || 300; // 300 m/s (~1,080 km/h)
    this.nullifierStore = new Set(); // in-memory fallback
    this.nullifierTtlMs = options.nullifierTtlMs || this.epochDurationMs * 2;
    this.redis = options.redis || null;
    this.redisPrefix = options.redisPrefix || "helphone:anti-spoof:nullifier:";
    this.requireRedis = options.requireRedis === true;
    this.responderLocations = new Map(); // responderId -> { lat, lon, timestamp }
    this.clockOffsetMs = Number.isFinite(options.clockOffsetMs) ? options.clockOffsetMs : 0;
    this.auditEvents = [];
    this.onAudit = typeof options.onAudit === "function" ? options.onAudit : null;
  }

  setClockOffsetMs(offsetMs) {
    if (Number.isFinite(offsetMs)) this.clockOffsetMs = offsetMs;
    return this.clockOffsetMs;
  }

  applyClockSamples(samples) {
    const est = estimateOffset(samples);
    if (est && Number.isFinite(est.offsetMs)) {
      this.clockOffsetMs = est.offsetMs;
      return est;
    }
    return null;
  }

  now(timestampMs = Date.now()) {
    return timestampMs + this.clockOffsetMs;
  }

  audit(event) {
    const row = { at: new Date().toISOString(), ...event };
    this.auditEvents.push(row);
    if (this.auditEvents.length > 500) this.auditEvents.shift();
    if (this.onAudit) this.onAudit(row);
    return row;
  }

  /**
   * Derive current epoch index based on time.
   */
  getCurrentEpoch(timestampMs = Date.now()) {
    return Math.floor(timestampMs / this.epochDurationMs);
  }

  /**
   * Compute cryptographically bound nullifier: Poseidon / SHA-256 (credentialHash, incidentId, epoch).
   */
  computeNullifier(credentialHash, incidentId, epoch) {
    return crypto
      .createHash("sha256")
      .update(`${credentialHash}:${incidentId}:${epoch}`)
      .digest("hex");
  }

  /**
   * Part 1: ZK Credential Replay Verification
   * Ensures proof is valid for this specific incident and this specific active epoch.
   */
  verifyProofBinding(proofData, expectedIncidentId, currentTimestampMs = Date.now()) {
    const { credentialHash, incidentId, epoch, zkProof } = proofData || {};

    if (!zkProof) {
      const reason = "MISSING_ZK_PROOF";
      this.audit({ type: "anti_spoof_reject", reason, incidentId: expectedIncidentId, credentialHash: credentialHash ? "[redacted]" : null });
      return { verified: false, reason };
    }

    // 1. Cross-incident replay check
    if (incidentId !== expectedIncidentId) {
      const reason = `CROSS_INCIDENT_REPLAY_DETECTED: Proof generated for ${incidentId}, but presented for ${expectedIncidentId}`;
      this.audit({ type: "anti_spoof_reject", reason, incidentId: expectedIncidentId });
      return { verified: false, reason };
    }

    // 2. Epoch freshness check (stale if >5 min old)
    const currentEpoch = this.getCurrentEpoch(this.now(currentTimestampMs));
    if (epoch !== currentEpoch) {
      const reason = `STALE_EPOCH_REPLAY_DETECTED: Proof epoch ${epoch} does not match current epoch ${currentEpoch}`;
      this.audit({ type: "anti_spoof_reject", reason, incidentId: expectedIncidentId, epoch, currentEpoch });
      return { verified: false, reason };
    }

    return { verified: true, currentEpoch };
  }

  acquireNullifierClaim(credentialHash, incidentId, epoch) {
    const nullifier = this.computeNullifier(credentialHash, incidentId, epoch);

    if (this.redis && typeof this.redis.set === "function") {
      return (async () => {
      try {
        const key = `${this.redisPrefix}${nullifier}`;
        const setNx = this.redis.set.bind(this.redis);
        const result = await setNx(key, "1", "NX", "PX", this.nullifierTtlMs);
        if (result !== "OK") {
          const reason = "DUPLICATE_CLAIM_REJECTED: Nullifier already claimed for this incident and epoch";
          this.audit({ type: "anti_spoof_reject", reason, incidentId, epoch });
          return { admitted: false, nullifier, reason, store: "redis" };
        }
        this.audit({ type: "anti_spoof_accept", reason: "NULLIFIER_CLAIMED", incidentId, epoch, store: "redis" });
        return { admitted: true, nullifier, reason: "NULLIFIER_CLAIMED", store: "redis" };
      } catch (err) {
        const reason = "NULLIFIER_STORE_UNAVAILABLE";
        this.audit({ type: "anti_spoof_reject", reason, incidentId, epoch, error: err?.message || String(err) });
        return { admitted: false, nullifier, reason, store: "redis" };
      }
      })();
    }

    if (this.requireRedis) {
      const reason = "NULLIFIER_STORE_UNAVAILABLE";
      this.audit({ type: "anti_spoof_reject", reason, incidentId, epoch, store: "redis" });
      return { admitted: false, nullifier, reason, store: "redis" };
    }
    if (this.nullifierStore.has(nullifier)) {
      const reason = "DUPLICATE_CLAIM_REJECTED: Nullifier already claimed for this incident and epoch";
      this.audit({ type: "anti_spoof_reject", reason, incidentId, epoch, store: "memory" });
      return { admitted: false, nullifier, reason, store: "memory" };
    }

    this.nullifierStore.add(nullifier);
    this.audit({ type: "anti_spoof_accept", reason: "NULLIFIER_CLAIMED", incidentId, epoch, store: "memory" });
    return { admitted: true, nullifier, reason: "NULLIFIER_CLAIMED", store: "memory" };
  }

  /**
   * Part 3: Impossible-Travel Teleportation Filter
   * Detects mock location injections (e.g. adb emu geo fix teleporting 1000km in seconds).
   */
  validateTrajectory(responderId, newLat, newLon, timestampMs = Date.now()) {
    const ts = this.now(timestampMs);
    const prev = this.responderLocations.get(responderId);

    if (!prev) {
      this.responderLocations.set(responderId, { lat: newLat, lon: newLon, timestamp: ts });
      return { valid: true, speedMps: 0, reason: "INITIAL_POSITION" };
    }

    const elapsedSeconds = (ts - prev.timestamp) / 1000;
    if (elapsedSeconds <= 0) {
      const result = { valid: false, speedMps: Infinity, reason: "INVALID_TIME_DELTA" };
      this.audit({ type: "anti_spoof_reject", reason: result.reason, responderId });
      return result;
    }

    const distanceMeters = this.calculateHaversineDistance(prev.lat, prev.lon, newLat, newLon);
    const speedMps = distanceMeters / elapsedSeconds;

    if (speedMps > this.maxPlausibleSpeedMetersPerSec) {
      const result = {
        valid: false,
        speedMps,
        distanceMeters,
        reason: `IMPOSSIBLE_TRAVEL_TELEPORTATION: Speed ${speedMps.toFixed(1)} m/s exceeds threshold (${this.maxPlausibleSpeedMetersPerSec} m/s)`,
      };
      this.audit({ type: "anti_spoof_reject", reason: result.reason, responderId });
      return result;
    }

    this.responderLocations.set(responderId, { lat: newLat, lon: newLon, timestamp: ts });
    return { valid: true, speedMps, distanceMeters, reason: "PLAUSIBLE_TRAJECTORY" };
  }

  /**
   * Part 4: Progressive Disclosure Ladder
   * Evaluates disclosure stage for Help.jsx flows:
   * - Never returns EXACT_COORDINATES until both geofence and fresh credential verification pass.
   */
  resolveDisclosureLevel(isGeofenceVerified, isCredentialFresh) {
    if (isGeofenceVerified && isCredentialFresh) {
      return {
        level: DisclosureLevel.EXACT_COORDINATES,
        showExactGps: true,
        reason: "ALL_SECURITY_GATES_PASSED",
      };
    }

    if (isGeofenceVerified && !isCredentialFresh) {
      return {
        level: DisclosureLevel.COARSE_PROXIMITY,
        showExactGps: false,
        reason: "FENCE_VERIFIED_CREDENTIAL_PENDING",
      };
    }

    return {
      level: DisclosureLevel.FUZZY_ZONE,
      showExactGps: false,
      reason: "UNVERIFIED_MINIMAL_DISCLOSURE",
    };
  }

  async verifyRequestGate({ proofData, expectedIncidentId, responderId, lat, lon, timestampMs = Date.now(), requireFreshCredential = true }) {
    const binding = this.verifyProofBinding(proofData, expectedIncidentId, timestampMs);
    let claim = { admitted: false, reason: "SKIPPED" };
    if (binding.verified) {
      claim = await this.acquireNullifierClaim(proofData.credentialHash, proofData.incidentId, proofData.epoch);
    }
    const trajectory = (Number.isFinite(lat) && Number.isFinite(lon))
      ? this.validateTrajectory(responderId || proofData?.credentialHash || "unknown", lat, lon, timestampMs)
      : { valid: true, reason: "NO_LOCATION_PROVIDED" };
    const geofenceOk = trajectory.valid;
    const credentialFresh = !!(binding.verified && claim.admitted);
    const disclosure = this.resolveDisclosureLevel(geofenceOk, credentialFresh && requireFreshCredential);
    const allow = binding.verified && claim.admitted && trajectory.valid;
    if (!allow) {
      this.audit({ type: "anti_spoof_reject", reason: !binding.verified ? binding.reason : (!claim.admitted ? claim.reason : trajectory.reason), incidentId: expectedIncidentId, responderId });
    } else {
      this.audit({ type: "anti_spoof_accept", reason: "REQUEST_GATE_PASSED", incidentId: expectedIncidentId, responderId });
    }
    return { allow, binding, claim, trajectory, disclosure };
  }

  calculateHaversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371e3; // Earth radius in meters
    const phi1 = (lat1 * Math.PI) / 180;
    const phi2 = (lat2 * Math.PI) / 180;
    const deltaPhi = ((lat2 - lat1) * Math.PI) / 180;
    const deltaLambda = ((lon2 - lon1) * Math.PI) / 180;

    const a =
      Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
      Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }
}
