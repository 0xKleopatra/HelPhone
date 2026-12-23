# Field Readiness Checklist — Long-Shift Responder Mode

Applies to: `src/lib/powerManager.js`, `src/hooks/useFieldPowerManager.js`  
Relates to: spike #768, issue #1105

---

## Before Your Shift

1. **Charge to 100 %** before deploying. The power budget targets ≥ 20 % remaining
   after 12 hours; starting below 80 % reduces that buffer proportionally.
2. **Enable Rugged Mode** in the field tools card (Help → Field Tools → Rugged ON).
   The high-contrast dark theme reduces screen power draw by roughly 30 % on OLED
   panels.
3. **Pre-cache offline map tiles** via the Offline Route panel before leaving mobile
   coverage. Tile fetches over cellular are the second-largest radio drain after
   WebSocket heartbeats.
4. **Close background apps.** The GPS power model assumes the OS grants the app
   full foreground priority; competing apps that hold GPS wakelocks defeat the
   adaptive sampling tier.
5. **Confirm your incident assignment** is loaded. The sampling tier only drops to
   STATIONARY (0.016 Hz) once the app knows the incident location; without it the
   engine defaults to EN_ROUTE until a fix is received.

---

## During Your Shift

6. **Keep the device in a shaded holster** when ambient temperature exceeds 30 °C.
   The ZK proving engine defers WASM execution above 40 °C (SERIOUS tier) and
   sheds all discretionary CPU above 45 °C (CRITICAL). The UI shows a
   "Proving deferred — device too hot" banner when this triggers.
7. **GPS accuracy is automatic.** Within 100 m of the incident the engine raises
   to 1 Hz high-accuracy mode. Outside that radius it drops back to balanced or
   low-power. No manual adjustment is needed.
8. **Audio alerts wake the phone automatically.** The dispatcher alert acquires a
   transient wakelock capped at 5 seconds so the phone can ring from a pocket.
   Do not hold additional wakelocks via third-party apps.
9. **Doze gaps are handled.** If the phone enters Android Doze during a lull,
   the server grace period (DOZE_SUSPECTED state, 30-minute window) prevents
   your incident being reassigned. Reconnect within 30 minutes to stay ACTIVE.
10. **ZK proof caching is active.** Once a location proof is generated for an epoch,
    it is cached for reuse. If the device overheats mid-shift the cached proof
    satisfies subsequent proof requests without re-running WASM.

---

## End of Shift

11. **Power telemetry uploads on dock.** The fleet dashboard receives
    battery level, thermal state, and sampling tier — not exact location — once you
    return to connectivity. No manual export is required.
12. **Report thermal shutdowns.** If the device skin temperature exceeded 45 °C and
    an automatic shutdown occurred, file an incident note so the fleet operator can
    flag the device for cooling inspection before the next deployment.

---

## Technical Reference

| Component | Power budget (12 h optimised) | Mechanism |
|---|---|---|
| GPS / GNSS | ~504 mAh | Adaptive tier (1 Hz / 0.05 Hz / 0.016 Hz) |
| WASM ZK proving | ~110 mAh | Epoch-cache reuse + thermal deferral |
| Cellular / WebSocket | ~456 mAh | Coalesced heartbeats + Doze grace |
| Audio wakelocks | ~25 mAh | Transient lock ≤ 5 s per alert |
| Screen | ~225 mAh | High-contrast theme + auto-timeout |
| OS standby | ~300 mAh | Baseline (unchanged) |
| **Total** | **~1,620 mAh** | 46 % of a 3,500 mAh battery |

Source: spike #768 battery historian simulation.

---

*Last updated: issue #1105 — initial wiring of PowerManager into field mode.*
