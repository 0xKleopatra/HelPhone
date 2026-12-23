// Canonical module (#901): imported by server/bootstrap/routes.ts with the
// `{ readiness }` option it uses; the unused positional-argument `health.ts`
// twin was removed.
import { Router } from "express";

/**
 * @param {object} [options]
 * @param {() => boolean} [options.readiness] gates GET /health/ready.
 * @param {() => object} [options.dispatch] active ADR-020 dispatch bounds for
 *   GET /health/dispatch (#1077). Reported in the `public/config.json` shape so
 *   a client that resolves the same file gets an identical object.
 */
export function createHealthRouter({ readiness = () => true, dispatch } = {}) {
  const healthRouter = Router();
  healthRouter.get("/live", (_req, res) => res.json({ status: "ok" }));
  healthRouter.get("/ready", (_req, res) => {
    const ready = readiness();
    res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "not_ready" });
  });
  if (dispatch) {
    healthRouter.get("/dispatch", (_req, res) => {
      res.set("Cache-Control", "no-store").json(dispatch());
    });
  }
  healthRouter.get("/ops", async (_req, res) => {
    try {
      const { getOpsSnapshot } = await import("../opsMetrics.ts");
      const snapshot = getOpsSnapshot();
      res.set("Cache-Control", "no-store").json({
        rpc: snapshot.rpc,
        footprint: snapshot.footprint,
        renewer: snapshot.renewer,
        restoreRequiredCount: snapshot.restoreRequiredCount,
        txFailures: snapshot.txFailures,
        indexer: snapshot.indexer,
        pool: snapshot.pool,
        streamer: snapshot.streamer,
        partitions: snapshot.partitions,
        exporter: snapshot.exporter,
        maintenance: snapshot.maintenance,
      });
    } catch (err) {
      res.status(503).json({ error: "ops metrics unavailable" });
    }
  });
  return healthRouter;
}
