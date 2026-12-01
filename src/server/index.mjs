import { readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertContracts } from '../../sdk/harness/contracts.mjs'
import { createDatabase } from './db.mjs'
import { createOrchestrator } from './orchestrator.mjs'
import { registerMcpTools } from './mcp-tools.mjs'
import { startMcpSelfHeal } from './mcp-selfheal.mjs'
import { registerAllRpcs } from './rpc-handlers.mjs'
import { runHostStartupCheck } from './host-compat.mjs'

function loadContract() {
  // Works both from dist/server.mjs (../contracts/plugin.json) and src/server/index.mjs (../../contracts/plugin.json)
  const candidates = [
    new URL('../contracts/plugin.json', import.meta.url),
    new URL('../../contracts/plugin.json', import.meta.url),
  ]
  for (const url of candidates) {
    if (existsSync(url)) {
      return assertContracts(JSON.parse(readFileSync(url, 'utf8')))
    }
  }
  throw new Error('Could not locate contracts/plugin.json')
}

const contract = loadContract()

/** @param {import('@ekko-studio/plugin-sdk').PluginContext} ctx */
export function apply(ctx) {
  const dataDir = ctx.paths?.dataDir || join(tmpdir(), 'ekko-todo-data')
  const db = createDatabase(dataDir, {
    maxConcurrentBuilds: ctx.config?.maxConcurrentBuilds,
    // 0.9.70 (#85): seeds of the stall watchdog settings (a user changes them in the settings panel).
    buildStallWatchdog: ctx.config?.buildStallWatchdog,
    buildStallWarnMs: ctx.config?.buildStallWarnMs,
    buildStallHealMs: ctx.config?.buildStallHealMs,
    buildStallCooldownMs: ctx.config?.buildStallCooldownMs,
    // #183 C: startup self-heal of buried chief replies (default on).
    topicSeqSelfHeal: ctx.config?.topicSeqSelfHeal,
    log: ctx.log,
  })
  const orchestrator = createOrchestrator({
    db,
    dataDir,
    config: ctx.config || {},
    log: ctx.log,
    pluginVersion: String(ctx.plugin?.version || ''),
  })

  const disposers = []

  // 1. Register UI RPC handlers
  disposers.push(...registerAllRpcs(ctx, contract, orchestrator))

  // 2. Register the 34 MCP tools on the dedicated `ekko-todo` server
  const toolDisposers = registerMcpTools(ctx, { db, orchestrator })
  disposers.push(...toolDisposers)

  // 2b. #122: after a Web UI restart the host may list 0 tools for this server and never ask again; look at
  // our own server for a short while and reload only it. Started here (apply), on the plugin-level host:
  // a timer started inside an RPC or event callback would lose the host once that callback returns.
  try {
    if (typeof ctx.host?.request === 'function') {
      disposers.push(startMcpSelfHeal({ request: (path, options) => ctx.host.request(path, options), log: ctx.log }))
    }
  } catch (err) {
    ctx.log?.warn?.('[mcp-selfheal] not started', { error: err?.message })
  }

  // 2c. #133: refuse host memory calls of a Chief topic session before they run. The host calls this hook only
  // in sessions of its built-in agent; a Hermes session is handled after the call (orchestrator, tool events).
  // Not registered (old host, or a manifest without the `hooks` permission) = that second path only.
  let hookError = ''
  const disposersBeforeHook = disposers.length
  try {
    if (typeof ctx.extensions?.hooks?.register === 'function') {
      disposers.push(ctx.extensions.hooks.register('tool.before', (value, run) => orchestrator.chiefToolBefore(value, run)))
    }
  } catch (err) {
    hookError = String(err?.message || err || '')
    ctx.log?.warn?.(`[chief-memory] tool.before hook not registered: ${hookError}`)
  }
  const hookRegistered = disposers.length > disposersBeforeHook

  // 3. Subscribe to real-time host session events (instant build/chief settlement)
  // P0-1: the host gives this callback 120 s and ends its handle with it. A run end is only recorded here and
  // settled by the `run-end` action below (fresh handle, own budget). `deferRunEnd: false` in the plugin
  // config is the rollback switch: run ends are then settled inside the callback again, as before.
  const deferRunEnd = ctx.config?.deferRunEnd !== false
    && typeof ctx.scheduler?.every === 'function' && typeof ctx.extensions?.actions?.register === 'function'
  if (ctx.events?.on) {
    disposers.push(
      ctx.events.on('chat.*', async (event, run) => {
        try {
          if (deferRunEnd) await orchestrator.handleHostEventDeferred(event, run)
          else await orchestrator.handleHostEvent(event, run)
        } catch (err) {
          ctx.log?.warn?.('Event reconciliation error', { type: event?.type, error: err?.message })
        }
      }),
    )
  }

  // 4. Register background reconciliation action & periodic crash-safe scheduler
  if (ctx.extensions?.actions?.register) {
    disposers.push(
      ctx.extensions.actions.register({
        name: 'reconcile',
        description: 'Reconcile active Ekko ToDo build, review, and Chief sessions and trigger idempotent wakes.',
        inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
        async execute(_input, run) {
          return orchestrator.reconcileActiveRuns(run)
        },
      }),
    )
    // Follow-up syncs after a Chief turn ends. A scheduler action gets its own host handle on every tick;
    // a timer started inside an event or RPC callback would lose the host once that callback returns.
    disposers.push(
      ctx.extensions.actions.register({
        name: 'settle',
        description: 'Copy the last messages of Chief turns that just ended into their topics and clear stale running flags.',
        inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
        async execute(_input, run) {
          return orchestrator.settlePendingTopics(run)
        },
      }),
    )
    // P0-1: settles the run ends recorded by the event callback.
    disposers.push(
      ctx.extensions.actions.register({
        name: 'run-end',
        description: 'Settle the Chief turns and worker runs whose end the host reported (transcript, test gate, review, next turn).',
        inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
        async execute(_input, run) {
          return orchestrator.processRunEnds(run)
        },
      }),
    )
    // C3 (#157): daily low-peak retention on the same scheduler (no new process). The action ticks every
    // 15 minutes and runs only inside `retentionHourLocal`, at most once per 20 h; `retentionEnabled: false`
    // turns it off.
    disposers.push(
      ctx.extensions.actions.register({
        name: 'retention',
        description: 'Daily low-peak retention: wake_log TTL, finished-card watches, old system receipts, cold topic messages, trimmed diffs of old finished cards, incremental vacuum.',
        inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
        async execute(_input, run) {
          return orchestrator.runRetentionIfDue(run)
        },
      }),
    )
    if (ctx.scheduler?.every) {
      disposers.push(ctx.scheduler.every('retention-loop', 900000, 'retention', {}))
      const intervalMs = Math.max(2000, Math.min(60000, Number(ctx.config?.reconcileIntervalMs) || 6000))
      disposers.push(ctx.scheduler.every('reconcile-loop', intervalMs, 'reconcile', {}))
      disposers.push(ctx.scheduler.every('settle-loop', 2000, 'settle', {}))
      disposers.push(ctx.scheduler.every('run-end-loop', 2000, 'run-end', {}))
    }
  }

  // 5. #141: one-shot startup compatibility check (logs a single summary line, never spams)
  const startupCheck = runHostStartupCheck(ctx, {
    hookRegistered,
    hookError,
    mcpToolCount: toolDisposers.length,
    deferRunEnd,
  })
  orchestrator.setStartupCheck?.(startupCheck)

  const cleanup = () => {
    for (const dispose of disposers) {
      try { dispose?.() } catch {}
    }
    try { orchestrator.dispose() } catch {}
    try { db.close() } catch {}
  }

  ctx.lifecycle?.add?.(cleanup)
  return cleanup
}
