// routes/monitoring.js  (ES module, maintenance backend)
// Lets logged-in maintenance users (service engineers etc.) see the charger health monitoring.
// The browser never gets the monitoring token: this server calls the OCPP hub with it.
//
// Login is checked inside this file (router.use(authenticate)), like your other route files.
// Mount it like the ticket routes, with no extra middleware:
//   import monitoringRoutes from "./routes/monitoring.js";
//   app.use("/api/monitoring", monitoringRoutes);
//
// ENV
//   TECH_TOKEN                 required: token of the dedicated monitoring account on the OCPP hub
//   HEALTH_API_BASE            default https://ocpphub.eeil.online/api/v1/technical/monitoring
//   MONITORING_ROLES           roles allowed to see monitoring (default admin,customer_support_manager,technical_manager,service_engineer)
//   MONITORING_CACHE_SECONDS   default 30 (many people opening the page = one call to the hub)
// import { Router } from "express";
// import { authenticate } from "../middlewares/auth.js";
// import { logger } from "../utils/logger.js";

// const cfg = () => ({
//   base: (process.env.HEALTH_API_BASE || "https://ocpphub.eeil.online/api/v1/technical/monitoring").replace(/\/+$/, ""),
//   token: process.env.TECH_TOKEN || "",
//   roles: String(process.env.MONITORING_ROLES || "admin,customer_support_manager,technical_manager,service_engineer,cc_executive").split(",").map((s) => s.trim()).filter(Boolean),
//   ttlMs: (process.env.MONITORING_CACHE_SECONDS === undefined || process.env.MONITORING_CACHE_SECONDS === ""
//     ? 30 : Number(process.env.MONITORING_CACHE_SECONDS) || 0) * 1000,
// });

// const OVERVIEW_QUERY = ["station_id", "stationId", "severity", "category", "online", "limit", "offset"];
// const SUMMARY_QUERY = ["station_id", "stationId"];
// const MAX_CACHE = 200;

// const cache = new Map();    // url -> { at, body }
// const inflight = new Map(); // url -> Promise (several requests for the same page share one call)

// function allowed(user, roles) {
//   const perms = user?.role?.permissions || [];
//   return perms.includes("*") || perms.includes("monitoring:view") || roles.includes(user?.role?.name);
// }

// async function callHub(url, token) {
//   const res = await fetch(url, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(30000) });
//   let body = null;
//   try { body = await res.json(); } catch (e) { /* not JSON */ }
//   return { status: res.status, body };
// }

// async function forward(req, res, path, allowedQuery) {
//   const c = cfg();
//   if (!c.token) return res.status(503).json({ message: "Monitoring is not configured on the server" });

//   const qs = new URLSearchParams();
//   allowedQuery.forEach((k) => { if (req.query[k] !== undefined && req.query[k] !== "") qs.set(k, String(req.query[k])); });
//   qs.sort(); // same page = same cache key
//   const url = c.base + path + (qs.toString() ? "?" + qs.toString() : "");

//   const hit = cache.get(url);
//   if (hit && Date.now() - hit.at < c.ttlMs) return res.json(hit.body);

//   try {
//     if (!inflight.has(url)) inflight.set(url, callHub(url, c.token).finally(() => inflight.delete(url)));
//     const { status, body } = await inflight.get(url);

//     if (status === 200 && body) {
//       if (c.ttlMs > 0) {
//         if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
//         cache.set(url, { at: Date.now(), body });
//       }
//       return res.json(body);
//     }
//     if (status === 400 || status === 404) return res.status(status).json({ message: (body && body.message) || "Request not accepted" });
//     // 401/403/5xx from the hub: never pass 401 on, the browser would think the engineer's own login expired
//     logger.error({ component: "Monitoring" }, `hub answered ${status} for ${path}${status === 401 || status === 403 ? " - check TECH_TOKEN" : ""}`);
//     return res.status(502).json({ message: "Monitoring service is unavailable" });
//   } catch (e) {
//     logger.error({ component: "Monitoring", err: e }, `hub call failed for ${path}: ${e.message}`);
//     return res.status(e.name === "TimeoutError" ? 504 : 502).json({ message: "Monitoring service is unavailable" });
//   }
// }

// const router = Router();

// router.use(authenticate);

// router.use((req, res, next) => {
//   if (!req.user) return res.status(401).json({ message: "Not logged in" });
//   if (!allowed(req.user, cfg().roles)) return res.status(403).json({ message: "You do not have access to monitoring" });
//   next();
// });

// router.get("/overview", (req, res) => forward(req, res, "/overview", OVERVIEW_QUERY));
// router.get("/summary", (req, res) => forward(req, res, "/summary", SUMMARY_QUERY));

// // GET /api/monitoring/chargers - dropdown-friendly charger list (name, stationId, connectors)
// // Placed BEFORE /:ocppId so Express matches this static route first.
// router.get("/chargers", async (req, res) => {
//   const c = cfg();
//   if (!c.token) return res.status(503).json({ message: "Monitoring is not configured on the server" });

//   // Pagination params (defaults + caps)
//   const page = Math.max(1, parseInt(req.query.page) || 1);
//   const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));

//   // Search filter (case-insensitive, matches chargerName or stationName)
//   const search = (req.query.search || "").trim().toLowerCase();

//   const url = c.base + "/overview?limit=2000";

//   // Cache key includes page + limit + search so different pages/filters are cached separately
//   const cacheKey = `${url}|page=${page}|limit=${limit}|search=${search}`;
//   const hit = cache.get(cacheKey);
//   if (hit && Date.now() - hit.at < c.ttlMs) return res.json(hit.body);

//   try {
//     if (!inflight.has(url)) inflight.set(url, callHub(url, c.token).finally(() => inflight.delete(url)));
//     const { status, body } = await inflight.get(url);

//     if (status === 200 && body) {
//       const raw = body.data;
//       const chargers = Array.isArray(raw) ? raw : (raw.data || []);

//       const transformed = chargers
//         .map((ch) => ({
//           ocppId: ch.ocppId,
//           chargerName: ch.chargerName,
//           stationId: ch.station_id || ch.stationId || ch.station,
//           stationName: ch.stationName || ch.station,
//           connectors: ch.connectors || [],
//           isOnline: ch.online !== false,
//           severity: ch.severity,
//         }))
//         // Apply search filter after transformation (case-insensitive partial match)
//         .filter((ch) => {
//           if (!search) return true;
//           return (
//             (ch.chargerName || "").toLowerCase().includes(search) ||
//             (ch.stationName || "").toLowerCase().includes(search)
//           );
//         });

//       const total = transformed.length;
//       const totalPages = Math.ceil(total / limit);
//       const start = (page - 1) * limit;
//       const paginated = transformed.slice(start, start + limit);

//       const response = {
//         chargers: paginated,
//         pagination: { page, limit, total, totalPages },
//       };

//       if (c.ttlMs > 0) {
//         if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
//         cache.set(cacheKey, { at: Date.now(), body: response });
//       }
//       return res.json(response);
//     }
//     if (status === 400 || status === 404) return res.status(status).json({ message: (body && body.message) || "Request not accepted" });
//     logger.error({ component: "Monitoring" }, `hub answered ${status} for /chargers${status === 401 || status === 403 ? " - check TECH_TOKEN" : ""}`);
//     return res.status(502).json({ message: "Monitoring service is unavailable" });
//   } catch (e) {
//     logger.error({ component: "Monitoring", err: e }, `hub call failed for /chargers: ${e.message}`);
//     return res.status(e.name === "TimeoutError" ? 504 : 502).json({ message: "Monitoring service is unavailable" });
//   }
// });

// router.get("/:ocppId", (req, res) => forward(req, res, "/" + encodeURIComponent(req.params.ocppId), []));

// export default router;


import { Router } from "express";
import { authenticate } from "../middlewares/auth.js";
import { logger } from "../utils/logger.js";

const cfg = () => ({
  base: (process.env.HEALTH_API_BASE || "https://ocpphub.eeil.online/api/v1/technical/monitoring").replace(/\/+$/, ""),
  token: process.env.TECH_TOKEN || "",
  roles: String(process.env.MONITORING_ROLES || "admin,customer_support_manager,technical_manager,service_engineer,cc_executive").split(",").map((s) => s.trim()).filter(Boolean),
  commandRoles: String(process.env.MONITORING_COMMAND_ROLES || "admin,technical_manager,service_engineer").split(",").map((s) => s.trim()).filter(Boolean),
  ttlMs: (process.env.MONITORING_CACHE_SECONDS === undefined || process.env.MONITORING_CACHE_SECONDS === ""
    ? 30 : Number(process.env.MONITORING_CACHE_SECONDS) || 0) * 1000,
});

const OVERVIEW_QUERY = ["station_id", "stationId", "severity", "category", "online", "search", "limit", "offset"];
const SUMMARY_QUERY = ["station_id", "stationId"];
const LOGS_QUERY = ["page", "limit", "type", "startDate", "endDate", "search", "connectorId", "transactionId", "status", "errorCode"];
const COMMAND_PASSTHROUGH = [400, 404, 409, 422]; // hub messages the engineer should see
const MAX_CACHE = 200;

const cache = new Map();    // url -> { at, body }
const inflight = new Map(); // url -> Promise (several requests for the same page share one call)

function allowed(user, roles) {
  const perms = user?.role?.permissions || [];
  return perms.includes("*") || perms.includes("monitoring:view") || roles.includes(user?.role?.name);
}

function canCommand(user, roles) {
  const perms = user?.role?.permissions || [];
  return perms.includes("*") || perms.includes("monitoring:control") || roles.includes(user?.role?.name);
}

async function callHub(url, token, { method = "GET", body } = {}) {
  const headers = { Authorization: "Bearer " + token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  let json = null;
  try { json = await res.json(); } catch (e) { /* not JSON */ }
  return { status: res.status, body: json };
}

async function forward(req, res, path, allowedQuery, { cache: useCache = true } = {}) {
  const c = cfg();
  if (!c.token) return res.status(503).json({ message: "Monitoring is not configured on the server" });

  const qs = new URLSearchParams();
  allowedQuery.forEach((k) => { if (req.query[k] !== undefined && req.query[k] !== "") qs.set(k, String(req.query[k])); });
  qs.sort(); // same page = same cache key
  const url = c.base + path + (qs.toString() ? "?" + qs.toString() : "");

  const hit = useCache ? cache.get(url) : null;
  if (hit && Date.now() - hit.at < c.ttlMs) return res.json(hit.body);

  try {
    if (!inflight.has(url)) inflight.set(url, callHub(url, c.token).finally(() => inflight.delete(url)));
    const { status, body } = await inflight.get(url);

    if (status === 200 && body) {
      if (useCache && c.ttlMs > 0) {
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
        cache.set(url, { at: Date.now(), body });
      }
      return res.json(body);
    }
    if (status === 400 || status === 404) return res.status(status).json({ message: (body && body.message) || "Request not accepted" });
    // 401/403/5xx from the hub: never pass 401 on, the browser would think the engineer's own login expired
    logger.error({ component: "Monitoring" }, `hub answered ${status} for ${path}${status === 401 || status === 403 ? " - check TECH_TOKEN" : ""}`);
    return res.status(502).json({ message: "Monitoring service is unavailable" });
  } catch (e) {
    logger.error({ component: "Monitoring", err: e }, `hub call failed for ${path}: ${e.message}`);
    return res.status(e.name === "TimeoutError" ? 504 : 502).json({ message: "Monitoring service is unavailable" });
  }
}

// POST commands (reset, clear-cache): never cached, never shared between requests
async function sendCommand(req, res, action, payload) {
  const c = cfg();
  if (!c.token) return res.status(503).json({ message: "Monitoring is not configured on the server" });

  const ocppId = req.params.ocppId;
  const url = `${c.base}/${encodeURIComponent(ocppId)}/${action}`;
  try {
    const { status, body } = await callHub(url, c.token, { method: "POST", body: payload });
    logger.info(
      { component: "Monitoring", user: req.user?._id || req.user?.id, ocppId, action, hubStatus: status },
      `charger command ${action} for ${ocppId} -> ${status}`
    );

    if (status === 200 && body) return res.json(body);
    if (COMMAND_PASSTHROUGH.includes(status)) {
      return res.status(status).json({ message: (body && body.message) || "Command not accepted", data: body && body.data });
    }
    logger.error({ component: "Monitoring" }, `hub answered ${status} for ${action}${status === 401 || status === 403 ? " - check TECH_TOKEN" : ""}`);
    return res.status(502).json({ message: "Monitoring service is unavailable" });
  } catch (e) {
    logger.error({ component: "Monitoring", err: e }, `hub ${action} failed for ${ocppId}: ${e.message}`);
    return res.status(e.name === "TimeoutError" ? 504 : 502).json({ message: "Monitoring service is unavailable" });
  }
}

function requireCommand(req, res, next) {
  if (!canCommand(req.user, cfg().commandRoles)) {
    return res.status(403).json({ message: "You do not have permission to send charger commands" });
  }
  next();
}

const router = Router();

router.use(authenticate);

router.use((req, res, next) => {
  if (!req.user) return res.status(401).json({ message: "Not logged in" });
  if (!allowed(req.user, cfg().roles)) return res.status(403).json({ message: "You do not have access to monitoring" });
  next();
});

router.get("/overview", (req, res) => forward(req, res, "/overview", OVERVIEW_QUERY));
router.get("/summary", (req, res) => forward(req, res, "/summary", SUMMARY_QUERY));

// GET /api/monitoring/chargers - dropdown-friendly charger list (name, stationId, connectors)
// Placed BEFORE /:ocppId so Express matches this static route first.
router.get("/chargers", async (req, res) => {
  const c = cfg();
  if (!c.token) return res.status(503).json({ message: "Monitoring is not configured on the server" });

  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
  const search = (req.query.search || "").trim().toLowerCase();

  const url = c.base + "/overview?limit=2000";

  const cacheKey = `${url}|page=${page}|limit=${limit}|search=${search}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < c.ttlMs) return res.json(hit.body);

  try {
    if (!inflight.has(url)) inflight.set(url, callHub(url, c.token).finally(() => inflight.delete(url)));
    const { status, body } = await inflight.get(url);

    if (status === 200 && body) {
      const raw = body.data;
      const chargers = Array.isArray(raw) ? raw : (raw.data || []);

      const transformed = chargers
        .map((ch) => ({
          ocppId: ch.ocppId,
          chargerName: ch.chargerName,
          stationId: ch.station_id || ch.stationId || ch.station,
          stationName: ch.stationName || ch.station,
          connectors: ch.connectors || [],
          isOnline: ch.online !== false,
          severity: ch.severity,
        }))
        .filter((ch) => {
          if (!search) return true;
          return (
            (ch.chargerName || "").toLowerCase().includes(search) ||
            (ch.stationName || "").toLowerCase().includes(search)
          );
        });

      const total = transformed.length;
      const totalPages = Math.ceil(total / limit);
      const start = (page - 1) * limit;
      const paginated = transformed.slice(start, start + limit);

      const response = {
        chargers: paginated,
        pagination: { page, limit, total, totalPages },
      };

      if (c.ttlMs > 0) {
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
        cache.set(cacheKey, { at: Date.now(), body: response });
      }
      return res.json(response);
    }
    if (status === 400 || status === 404) return res.status(status).json({ message: (body && body.message) || "Request not accepted" });
    logger.error({ component: "Monitoring" }, `hub answered ${status} for /chargers${status === 401 || status === 403 ? " - check TECH_TOKEN" : ""}`);
    return res.status(502).json({ message: "Monitoring service is unavailable" });
  } catch (e) {
    logger.error({ component: "Monitoring", err: e }, `hub call failed for /chargers: ${e.message}`);
    return res.status(e.name === "TimeoutError" ? 504 : 502).json({ message: "Monitoring service is unavailable" });
  }
});

// NEW: logs, reset, clear-cache. These must stay ABOVE "/:ocppId", otherwise they never match.
router.get("/:ocppId/logs", (req, res) =>
  forward(req, res, "/" + encodeURIComponent(req.params.ocppId) + "/logs", LOGS_QUERY, { cache: false }));

router.post("/:ocppId/reset", requireCommand, (req, res) =>
  sendCommand(req, res, "reset", { type: req.body?.type }));

router.post("/:ocppId/clear-cache", requireCommand, (req, res) =>
  sendCommand(req, res, "clear-cache", {}));

router.get("/:ocppId", (req, res) => forward(req, res, "/" + encodeURIComponent(req.params.ocppId), []));

export default router;