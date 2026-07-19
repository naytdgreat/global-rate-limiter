/**
 * server.js
 * =========
 * Custom Next.js server with Socket.io integration.
 *
 * Next.js doesn't support Socket.io natively — we wrap the Next.js
 * request handler with a plain http.Server, attach Socket.io to it,
 * and handle all socket events server-side here.
 *
 * Socket.io events emitted to clients:
 *   'stats:update' — pushed every 2 seconds with real-time counters per client
 *
 * Socket.io events from clients:
 *   'subscribe' — subscribe to a specific clientId's real-time stats
 */

const { createServer } = require('http');
const { parse }        = require('url');
const next             = require('next');
const { Server }       = require('socket.io');
const { Pool }         = require('pg');

const PORT        = parseInt(process.env.PORT ?? '3001', 10);
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/ratelimiter';
const isDev       = process.env.NODE_ENV !== 'production';

const app     = next({ dev: isDev });
const handle  = app.getRequestHandler();

// ---------------------------------------------------------------------------
// DB pool for real-time queries
// ---------------------------------------------------------------------------
const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
});

/**
 * Query real-time stats for a client from the last 60 seconds.
 * Used to push live counter updates to the dashboard.
 */
async function getLiveStats(clientId) {
  const q = `
    SELECT
      COUNT(*)                              AS total,
      COUNT(*) FILTER (WHERE allowed)       AS allowed,
      COUNT(*) FILTER (WHERE NOT allowed)   AS denied,
      AVG(response_time_ms)                 AS avg_response_ms,
      MAX(response_time_ms)                 AS max_response_ms
    FROM request_logs
    WHERE client_id = $1
      AND timestamp > NOW() - INTERVAL '60 seconds'
  `;
  const { rows } = await pool.query(q, [clientId]);
  return rows[0] ?? { total: 0, allowed: 0, denied: 0, avg_response_ms: null };
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
app.prepare().then(() => {
  const httpServer = createServer((req, res) => {
    const parsedUrl = parse(req.url, true);
    handle(req, res, parsedUrl);
  });

  // Attach Socket.io to the same HTTP server
  const io = new Server(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  });

  // ---------------------------------------------------------------------------
  // Socket.io event handlers
  // ---------------------------------------------------------------------------
  io.on('connection', (socket) => {
    console.log(`[socket] Client connected: ${socket.id}`);
    let subscription = null;  // currently subscribed clientId
    let pushInterval = null;  // setInterval handle for real-time push

    /**
     * Subscribe to real-time stats for a specific clientId.
     * Replaces any existing subscription.
     */
    socket.on('subscribe', (clientId) => {
      if (!clientId || typeof clientId !== 'string') return;

      subscription = clientId;
      console.log(`[socket] ${socket.id} subscribed to client: ${clientId}`);

      // Clear previous interval
      if (pushInterval) clearInterval(pushInterval);

      // Push stats immediately on subscribe
      getLiveStats(clientId)
        .then((stats) => socket.emit('stats:update', { clientId, ...stats }))
        .catch(console.error);

      // Push stats every 2 seconds
      pushInterval = setInterval(async () => {
        try {
          const stats = await getLiveStats(clientId);
          socket.emit('stats:update', { clientId, ...stats });
        } catch (err) {
          console.error('[socket] getLiveStats error:', err);
        }
      }, 2000);
    });

    socket.on('disconnect', () => {
      console.log(`[socket] Client disconnected: ${socket.id}`);
      if (pushInterval) clearInterval(pushInterval);
    });
  });

  httpServer.listen(PORT, () => {
    console.log(`✅ Dashboard server running on http://localhost:${PORT}`);
  });
});
