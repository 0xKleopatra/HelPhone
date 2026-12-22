/**
 * Real-time fan-out (#1076): Server-Sent Events, the clustered WebSocket relay,
 * the telemetry WebSocket and the Redis event bus.
 *
 * The indexer (`./indexer.ts`) calls `broadcast()` for each new contract event;
 * this module owns every open connection so `shutdown.ts` can close them.
 */

import type { Express, Request, Response } from 'express'
import type { Server } from 'node:http'
import { attachWebSocketRelay } from '../routes/wsCluster.js'
import { attachTelemetryWebSocket } from '../telemetry.js'
import { closeEventBus, connectEventBus, publishContractEvent } from '../lib/redisPubSub.js'

export interface ContractEventMessage {
  topic: string
  ledger: number
  id: string
}

const sseClients = new Set<Response>()

/** Publish to other replicas (Redis) and to this replica's SSE clients. */
export function broadcast(event: ContractEventMessage): void {
  void publishContractEvent(event).catch((err: Error) => console.error('[events] relay publish failed:', err.message || err))
  const payload = `data: ${JSON.stringify(event)}\n\n`
  for (const res of sseClients) res.write(payload)
}

export function installRealtimeRoutes(app: Express): void {
  app.get('/events/stream', (req: Request, res: Response) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    res.write('retry: 3000\n\n')
    sseClients.add(res)
    req.on('close', () => sseClients.delete(res))
  })
}

export interface RealtimeHandle {
  close(): Promise<void>
}

/** Attach the WebSocket endpoints to a listening HTTP server. */
export function attachRealtime(server: Server, { deployManager }: { deployManager: unknown }): RealtimeHandle {
  void connectEventBus().catch((err: Error) => console.error('[events] Redis relay unavailable:', err.message))
  const relay = attachWebSocketRelay(server, { deployManager })
  // The telemetry frame stream (index.js's undefined `frameStream`).
  const frameStream = attachTelemetryWebSocket(server)

  return {
    async close() {
      for (const res of sseClients) res.end()
      sseClients.clear()
      await Promise.allSettled([
        relay.close().catch((err: Error) => console.error('[events] WebSocket shutdown failed:', err.message)),
        frameStream.close().catch((err: Error) => console.error('[telemetry] frame stream shutdown failed:', err.message)),
        closeEventBus().catch((err: Error) => console.error('[events] Redis shutdown failed:', err.message)),
      ])
    },
  }
}
