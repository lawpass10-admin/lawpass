"use strict";

const express = require("express");

const { usageTracking } = require("./middleware/usage");
const cors = require("cors");

const { env } = require("./config/env");
const { pingDatabase } = require("./config/supabase");
const { checkAiCredentials } = require("./lib/ai/startup-check");
const routes = require("./routes");
const { notFound, errorHandler } = require("./middleware/error-handler");

const app = express();

/**
 * Any localhost port, but only outside production.
 *
 * CORS_ORIGINS is a fixed list, and in development the Next dev server's port
 * is not fixed: it takes 3000 when it can and silently moves to 3001, 3002 …
 * when something else already has it. The allowlist then no longer matches
 * the frontend, every API call is refused by the browser, and what the
 * developer sees is "שגיאה בטעינת הנתונים" — a data error, with the real
 * cause only visible in the console. That has now cost a debugging session.
 *
 * PRODUCTION IS UNCHANGED: there, `env.corsOrigins` is the whole answer and
 * no host is trusted for being named localhost. Widening is scoped to
 * NODE_ENV !== "production" precisely so it cannot follow a deploy out.
 */
const LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const isDev = env.nodeEnv !== "production";

function corsOrigin(origin, callback) {
  // No Origin header: curl, health probes, server-to-server. Nothing for CORS
  // to protect, since the browser is what enforces it.
  if (!origin) return callback(null, true);
  if (env.corsOrigins.includes(origin)) return callback(null, true);
  if (isDev && LOCALHOST.test(origin)) return callback(null, true);

  // `false`, not an Error: an error here becomes a 500 and buries the real
  // reason. Omitting the header lets the browser report it as the CORS
  // refusal it is, while this line names the origin in the server log.
  console.warn(`[cors] refused origin ${origin}`);
  return callback(null, false);
}

app.use(cors({ origin: corsOrigin, credentials: true }));
app.use(express.json({ limit: "1mb" }));

// Lightweight request log. Replace with structured logging in Slice 7.
// The `:<port>` makes it obvious in the terminal that the request actually
// reached THIS Express server (port 4000 in dev), not the Next.js server.
app.use((req, _res, next) => {
  console.info(`[server] :${env.port} ${req.method} ${req.originalUrl}`);
  next();
});

// Counts each request by device and endpoint, after the response is sent.
// See middleware/usage.js — it never delays or fails a request.
app.use(usageTracking);

// Liveness probe — unauthenticated.
app.get("/health", (_req, res) =>
  res.json({ ok: true, service: "lawpass_server" })
);

// All API endpoints live under /api.
app.use("/api", routes);

app.use(notFound);
app.use(errorHandler);

app.listen(env.port, async () => {
  console.info(
    `[server] lawpass_server listening on http://localhost:${env.port} (${env.nodeEnv})`
  );
  console.info(`[server] env loaded from: ${env.envFile ?? "process env (no .env file)"}`);

  // Confirm the DB is actually reachable before we claim it is.
  const db = await pingDatabase();
  if (db.ok) {
    console.info("[server] connected to Supabase DB");
  } else {
    console.warn(`[server] WARNING: could not reach Supabase DB — ${db.error}`);
  }

  // And the AI key, for the same reason. Grading runs in the background after a
  // student submits, so without this a rejected key shows up only as failed
  // answers — never in the deploy log, where it would be caught at once.
  await checkAiCredentials();
});

module.exports = app;
