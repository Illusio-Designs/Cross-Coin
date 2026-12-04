// Environment first (incl. the admin API copy reading the main app's .env).
const envLoad = require('./config/loadEnv.js');
// Sentry — must be first so the SDK instruments everything below it.
// No-op unless SENTRY_DSN is set (see instrument.js).
const Sentry = require('./instrument.js');
const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const { sequelize } = require('./config/db.js');
const routesManager = require('./routes/routesManager.js');
const { join } = require('path');
const { initializeSeoData } = require('./utils/initializeSeoData.js');
const fs = require('fs');
const { setupDatabase } = require('./scripts/setupDatabase.js');
const corsOptions = require('./config/corsConfig.js');
const { logger } = require('./config/logging.js');
const path = require('path');



// Initialize dotenv
dotenv.config();

// ── Startup env validation ────────────────────────────────────────────────────
// Fail fast only for secrets that MUST come from env (not DB-backed per-brand settings).
// Razorpay / WhatsApp / MSG91 / Shipping creds are loaded per-brand from brand_settings
// via settingsHelper — they are NOT env vars and should not be validated here.
const REQUIRED_ENV = ['JWT_SECRET'];
const missingRequired = REQUIRED_ENV.filter(k => !process.env[k]);
let setupBroken = false;
if (missingRequired.length) {
    console.error(`[Startup] FATAL — missing required environment variables: ${missingRequired.join(', ')}`);
    if (String(process.env.APP_ROLE || '').toLowerCase() !== 'admin') process.exit(1);
    // The admin API copy: say WHY on every request instead of exiting into the
    // host's bare 503 (usually: the main API hasn't written its settings yet).
    setupBroken = true;
    const { looked = [], found = [] } = envLoad.diagnostics || {};
    const body = JSON.stringify({
        success: false,
        message: `Admin API is not set up yet: missing ${missingRequired.join(', ')}.`,
        fix: found.length
            ? 'A settings file was found but has no JWT_SECRET. Restart the main API app in cPanel so it rewrites it, then restart this app.'
            : 'Restart the main API app in cPanel once (it writes Backend/.env.shared.json), then restart this app. Or set SHARED_ENV_FILE on this app to the main app\'s settings file.',
        looked_for: looked,
        found,
    }, null, 2);
    require('http').createServer((req, res) => {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(body);
    }).listen(process.env.PORT || 5000);
}
// Nothing else can start without the settings (Node allows a top-level
// return in a CommonJS module).
if (setupBroken) return;

// Debug environment variables on startup (only in development)
if (process.env.NODE_ENV !== 'production') {
    console.log('Environment variables loaded:', {
        API_URL: process.env.API_URL,
        BACKEND_URL: process.env.BACKEND_URL,
        NODE_ENV: process.env.NODE_ENV,
        PORT: process.env.PORT,
        DB_HOST: process.env.DB_HOST,
        DB_DATABASE: process.env.DB_DATABASE
    });
}

const app = express();

// Trust reverse proxy (Nginx) — required for correct IP in rate limiting and req.ip
app.set('trust proxy', 1);

// Server Watch: counts every request (incl. 429s and CORS refusals) for the
// dashboard's Server logs page and the alert watchdog. First, so it sees all.
const serverWatch = require('./services/serverWatchService.js');
app.use(serverWatch.recorder);
serverWatch.start();

// Security headers - MUST be first middleware
const helmet = require('helmet');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https://ik.imagekit.io", "https://www.facebook.com"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
    }
  },
  hsts: process.env.NODE_ENV === 'production' ? { maxAge: 31536000, includeSubDomains: true } : false
}));

// Rate limiting — granular per route type.
// In India many mobile customers reach us from ONE shared IP (carrier NAT),
// so a per-IP budget is shared by every shopper on that network. Limits here
// are sized for that: customer-facing budgets are per IP + account where it
// matters (login), generous per IP everywhere else, and checkout / payments /
// orders have no per-IP limit of their own.
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

// Login, sign-up, OTP: 10 tries / 15 min per IP + account (email or phone),
// so password guessing on one account is stopped while two customers on the
// same shared IP don't block each other. Needs the parsed body, so these are
// mounted after express.json() below. Plus a looser per-IP ceiling against one
// address hammering many accounts.
const authAccount = (req) => String(req.body?.email || req.body?.phone || req.body?.username || '').trim().toLowerCase().slice(0, 120);
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `auth:${ipKeyGenerator(req.ip)}:${authAccount(req)}`,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please try again in a few minutes.' } },
});
const authIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many attempts. Please try again in a few minutes.' } },
});

// Who signed this request, from its Bearer token (signature checked, so it
// can't be faked). Only used to pick a rate-limit budget — the routes still
// run their own auth checks. Cached on the request.
const jwt = require('jsonwebtoken');
const signedUser = (req) => {
  if (req._rlUser !== undefined) return req._rlUser;
  let user = null;
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ') && process.env.JWT_SECRET) {
    try {
      const d = jwt.verify(h.slice(7), process.env.JWT_SECRET);
      if (d && d.id) user = d;
    } catch (_) { user = null; }
  }
  req._rlUser = user;
  return user;
};
const isStaffRequest = (req) => {
  const u = signedUser(req);
  return !!u && require('./middleware/authMiddleware').STAFF_ROLES.includes(u.role);
};

// Public, cached, read-only GET endpoints. The storefront renders server-side
// on Vercel, so every SSR call reaches this API from a small pool of Vercel IPs
// — with IP-based limiting that whole stream looks like one client and can trip
// the general limiter, 429-ing the storefront under load. These endpoints are
// idempotent and already edge/Redis-cached, so rate-limiting them buys little
// abuse protection; we skip them (GET only) to keep the storefront reliable.
// Writes (POST/PUT/DELETE) to the same paths, and every sensitive/auth endpoint,
// still go through the limiter.
const PUBLIC_READ_PREFIXES = [
  '/api/sliders', '/api/categories', '/api/products', '/api/seo',
  '/api/public', '/api/blogs', '/api/reviews',
  '/api/policies',
];
const isPublicReadGet = (req) => {
  if ((req.method || 'GET').toUpperCase() !== 'GET') return false;
  const path = (req.originalUrl || req.url || '').split('?')[0];
  return PUBLIC_READ_PREFIXES.some((p) => path.startsWith(p));
};

// The admin dashboard keeps a long-poll open on /api/notifications/poll for
// near-instant new-order / WhatsApp alerts. It's authenticated + staff-only
// (not an abuse vector), and a 429 there breaks live notifications and can
// trigger a client reconnect storm. Exempt it from the general limiter.
const isNotificationPoll = (req) => {
  const path = (req.originalUrl || req.url || '').split('?')[0];
  return path.startsWith('/api/notifications/poll');
};

// Inbound provider webhooks (Meta WhatsApp, couriers, payments) arrive in
// bursts from a few provider IPs; a 429 makes Meta/couriers drop or delay
// deliveries. They are signature-verified by their own middleware, so exempt
// them from the per-IP general limiter.
const WEBHOOK_PATHS = [
  '/whatsapp/webhook', '/orders/shipping/webhook', '/orders/fship/webhook',
  '/payment/razorpay/webhook', '/payments/razorpay/webhook', '/custom-checkout/order-webhook',
  '/custom-checkout/abandoned-webhook',
];
const isProviderWebhook = (req) => {
  const path = (req.originalUrl || req.url || '').split('?')[0].replace(/^\/api(\/v1)?/, '');
  return WEBHOOK_PATHS.some((p) => path === p || path.endsWith(p));
};

// The storefront edge visit counter (POST /api/i/v) sends one ping per page
// load from Vercel's small pool of egress IPs, so per-IP limiting would drop
// most visits under load. Exempt it only when VISIT_INGEST_KEY is configured
// and the request carries it; without a key the endpoint is public, so it
// stays rate-limited like any other route.
const { visitKeyOk } = require('./utils/visitKey');
const isEdgeVisitPing = (req) => {
  if (!process.env.VISIT_INGEST_KEY) return false;
  if ((req.method || '').toUpperCase() !== 'POST') return false;
  const path = (req.originalUrl || req.url || '').split('?')[0];
  return path.replace(/^\/api(\/v1)?/, '') === '/i/v' && visitKeyOk(req);
};

// Tracking beacons the storefront fires on every page (visit ping, pixel
// events, Meta CAPI): 3–6 per page view. Their own per-IP budget so a busy
// shared IP's tracking never uses up its shoppers' cart / checkout budget.
const BEACON_PATHS = ['/i/v', '/i/e', '/facebook-pixel/track'];
const isBeacon = (req) => {
  if ((req.method || '').toUpperCase() !== 'POST') return false;
  const path = (req.originalUrl || req.url || '').split('?')[0].replace(/^\/api(\/v1)?/, '');
  return BEACON_PATHS.includes(path);
};
const beaconLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `beacon:${ipKeyGenerator(req.ip)}`,
  skip: (req) => !isBeacon(req) || isEdgeVisitPing(req),
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests.' } },
});

// General: all other API routes (600 req / min per IP — shared by every
// shopper on that IP), skipping public cached reads and tracking beacons.
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isPublicReadGet(req) || isBeacon(req) || isNotificationPoll(req) || isProviderWebhook(req) || isEdgeVisitPing(req) || isStaffRequest(req),
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests.' } },
});

// Staff (admin dashboard): their own budget per person instead of sharing the
// office IP's 600/min — the dashboard loads many panels at once. Still a cap,
// so a runaway loop can't flood the server.
const staffLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `staff:${signedUser(req).id}`,
  skip: (req) => !isStaffRequest(req) || isNotificationPoll(req),
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests.' } },
});

// CORS middleware — MUST run before the rate limiters. A rate-limited (429)
// response, or an OPTIONS preflight intercepted by a limiter, would otherwise
// be sent WITHOUT the Access-Control-Allow-Origin header, and the browser
// reports that as a CORS failure ("No 'Access-Control-Allow-Origin' header is
// present") — masking the real 429. Applying CORS first guarantees every
// response (including preflights and 429s) carries the correct CORS headers.
app.use(cors(corsOptions));


// General
app.use('/api/', beaconLimiter);
app.use('/api/', generalLimiter);
app.use('/api/', staffLimiter);

// Body parsing middleware. Image files never travel as JSON (they go through
// multipart upload endpoints), so 1mb is normally plenty — but blog posts save
// their full rich-text `sections` as a JSON body, and a long article (or one an
// admin built before inline images were uploaded as URLs) can exceed 1mb and
// get rejected with 413 on save. Raise the JSON limit to a safe 5mb so genuine
// content saves; urlencoded stays tight since no large form bodies use it.
app.use(express.json({
    limit: '5mb',
    verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Login / sign-up / OTP limits (per IP + account) — after body parsing.
for (const p of ['/api/users/login', '/api/users/register', '/api/auth/otp']) {
  app.use(p, authIpLimiter, authLimiter);
}

// Compression middleware
app.use(compression());

// Cache-Control middleware (Requirement 2.5)
// Public read-only GET endpoints get public cache; authenticated/write endpoints get no-store
app.use((req, res, next) => {
    // The same API host serves every brand, distinguished only by the
    // X-Brand-Name request header. Any response marked `public` therefore varies
    // by that header — advertise it with Vary so browsers (and any CDN that
    // honours Vary) never serve one brand's cached response to another. This is
    // the standards-correct guard; a shared CDN like Cloudflare should ALSO add
    // X-Brand-Name to its cache key, since Cloudflare's free tier ignores Vary.
    res.vary('X-Brand-Name');

    const originalJson = res.json.bind(res);
    res.json = (body) => {
        if (!res.getHeader('Cache-Control')) {
            const isPublicGet = req.method === 'GET' && !req.headers.authorization && !req.headers['x-brand-name'];
            if (isPublicGet) {
                res.set('Cache-Control', 'public, max-age=300, s-maxage=600, stale-while-revalidate=600');
            } else {
                res.set('Cache-Control', 'no-store');
            }
        }
        return originalJson(body);
    };
    next();
});

app.use(cookieParser());

// Structured request logging (replaces morgan)
const { requestLogger } = require('./config/logging.js');
app.use(requestLogger);

// Passport + session removed — using JWT-only auth

// Create uploads directory if it doesn't exist
const uploadsDir = require('./utils/uploadsDir.js');
const seoUploadsDir = join(uploadsDir, 'seo');

if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}
if (!fs.existsSync(seoUploadsDir)) {
    fs.mkdirSync(seoUploadsDir, { recursive: true });
}

// Serve static files with Cache-Control and ETag headers (Requirement 4.4).
// These are PUBLIC images embedded cross-origin — the storefronts
// (crosscoin.in, morbixsocks.com, …) load them via <img> from this API host
// (api.crosscoin.in). helmet() sets a global "Cross-Origin-Resource-Policy:
// same-origin", which makes the browser BLOCK such cross-origin loads
// (net::ERR_BLOCKED_BY_RESPONSE.NotSameOrigin) even though the file serves
// with 200. Override it to cross-origin so uploaded/fallback images display
// everywhere, matching how ImageKit's CDN serves them. (ImageKit was never
// blocked because its responses already send cross-origin.)
const uploadsHeaders = (req, res, next) => {
    // Product photos get unique timestamped names, so browsers may keep them
    // for a year; everything else for a day.
    res.set('Cache-Control', /^\/products\//.test(req.path) ? 'public, max-age=31536000, immutable' : 'public, max-age=86400');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Access-Control-Allow-Origin', '*');
    next();
};

// Static uploads are served under BOTH /uploads and /api/uploads. On the
// production host (cPanel/Passenger) only the Node app receives /api/* — bare
// /uploads/* requests are handled by the fronting web server from its docroot,
// which doesn't contain these files, so they 404 ("File not found") even though
// the file exists in the app's uploads/ dir. Serving the same directory under
// /api/uploads guarantees the request reaches Node. When ImageKit is over quota
// and images fall back to local storage, their URLs use /api/uploads so they
// load reliably from the server.
// ?tr=w-…,q-…,f-auto on an uploaded image → a resized WebP copy (see
// utils/imageResizer.js); without a transform the original file is served.
const resizeUpload = require('./utils/imageResizer.js')(uploadsDir);
app.use('/uploads', resizeUpload, uploadsHeaders, express.static(uploadsDir));
app.use('/api/uploads', resizeUpload, uploadsHeaders, express.static(uploadsDir));

// Handle trailing slashes in uploads URLs - ONLY if URL actually ends with /
const uploadsTrailingSlash = (req, res, next) => {
    // Only redirect if the URL actually ends with a trailing slash
    if (req.originalUrl.endsWith('/') && !/\/(?:api\/)?uploads\/$/.test(req.originalUrl)) {
        logger.debug('Trailing slash detected in uploads URL:', req.originalUrl);
        const newUrl = req.originalUrl.slice(0, -1);
        logger.debug('Redirecting to:', newUrl);
        return res.redirect(301, newUrl);
    }
    next();
};
app.use('/uploads', uploadsTrailingSlash);
app.use('/api/uploads', uploadsTrailingSlash);

// ── robots.txt — tell crawlers this is an API, not a website ─────────────────
app.get('/robots.txt', (req, res) => {
    // The public product images in the Merchant Center feed use this host.
    res.type('text/plain').send([
        'User-agent: Googlebot',
        'User-agent: Googlebot-Image',
        'Allow: /api/uploads/products/',
        'Allow: /uploads/products/',
        'Disallow: /',
        '',
        'User-agent: *',
        'Disallow: /',
        '',
    ].join('\n'));
});

// ── Health check endpoints ────────────────────────────────────────────────────

// Main health check
// Ultra-cheap keep-warm ping — NO database, NO Redis, returns instantly.
// Point a free uptime monitor (UptimeRobot / cron-job.org) or a cPanel cron at
// https://<host>/api/ping every 3-4 minutes so Passenger never idles the Node
// app out. That removes the multi-second cold-start the inbox hits on first
// open after a quiet spell. (Do NOT use /api/health for this — it hits the DB.)
const pong = (req, res) => res.type('text/plain').set('Cache-Control', 'no-store').send('pong');
app.get('/api/ping', pong);
app.get('/api/v1/ping', pong);

app.get('/api/health', async (req, res) => {
    const mem = process.memoryUsage();
    const dbOk = await sequelize.authenticate().then(() => true).catch(() => false);
    const redisService = require('./services/redisService.js');
    const redisOk = redisService.isReady();
    const allOk = dbOk; // Redis is optional

    res.status(allOk ? 200 : 503).json({
        status: allOk ? 'ok' : 'degraded',
        uptime: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
        environment: process.env.NODE_ENV,
        version: process.env.npm_package_version || '1.0.0',
        build: require('./utils/buildInfo.js').buildInfo(),
        services: {
            database: dbOk ? 'connected' : 'disconnected',
            redis: redisOk ? 'connected' : 'disconnected',
        },
        memory: {
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
            rssMB: Math.round(mem.rss / 1024 / 1024),
        },
    });
});

// DB-only health check (for deployment readiness probes)
app.get('/api/health/db', async (req, res) => {
    try {
        await sequelize.authenticate();
        const [result] = await sequelize.query('SELECT 1 as ok');
        res.json({ status: 'ok', latency: 'fast' });
    } catch (e) {
        res.status(503).json({ status: 'error', error: e.message });
    }
});

// Operator metrics — counts and rates for the in-process integration queue,
// memory, uptime. Restricted to ADMIN_METRICS_TOKEN header so it's safe to
// leave on a public host.
app.get('/api/metrics', async (req, res) => {
    // Fail-closed token gate — never expose queue/memory/infra metrics publicly.
    const { checkToken } = require('./middleware/adminAuth.js');
    const gate = checkToken({
        presented: (req.headers['x-metrics-token'] || req.query.token || '').toString(),
        expected: process.env.ADMIN_METRICS_TOKEN,
        isProduction: process.env.NODE_ENV === 'production',
    });
    if (!gate.ok) return res.status(gate.status).json({ success: false, message: gate.message });
    try {
        const integrationQueue = require('./services/integrationQueue.js');
        const queueStats = await integrationQueue.getStats();
        const mem = process.memoryUsage();
        const cpu = process.cpuUsage();
        const redisService = require('./services/redisService.js');

        res.json({
            success: true,
            data: {
                uptime_seconds: Math.round(process.uptime()),
                memory: {
                    heap_used_mb: Math.round(mem.heapUsed / 1024 / 1024),
                    heap_total_mb: Math.round(mem.heapTotal / 1024 / 1024),
                    rss_mb: Math.round(mem.rss / 1024 / 1024),
                    external_mb: Math.round(mem.external / 1024 / 1024),
                },
                cpu: {
                    user_us: cpu.user,
                    system_us: cpu.system,
                },
                integration_queue: queueStats,
                redis_connected: redisService.isReady(),
                node_version: process.version,
                env: process.env.NODE_ENV || 'development',
            },
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// Redis-only health check
app.get('/api/health/redis', async (req, res) => {
    try {
        const redisService = require('./services/redisService.js');
        if (!redisService.isReady()) throw new Error('Redis not connected');
        await redisService.set('health_check', 'ok', 'EX', 10);
        const val = await redisService.get('health_check');
        res.json({ status: val === 'ok' ? 'ok' : 'error', connected: redisService.isReady() });
    } catch (e) {
        res.status(503).json({ status: 'error', error: e.message });
    }
});

// CSRF token endpoint — frontend calls this on dashboard load to get a
// token to mirror into X-CSRF-Token on subsequent state-changing requests.
// Token issuance only — server-side enforcement is not enabled.
const { csrfTokenHandler } = require('./middleware/csrf.js');
app.get('/api/csrf/token', csrfTokenHandler);
app.get('/api/v1/csrf/token', csrfTokenHandler);

// OpenAPI spec + Swagger UI. Gated by ADMIN_METRICS_TOKEN when set.
// Skipped if the optional swagger packages aren't installed.
try {
    const { mountSwagger } = require('./config/openapi.js');
    mountSwagger(app);
    logger.info('✓ OpenAPI docs at /api/docs');
} catch (err) {
    logger.warn('OpenAPI mount skipped: ' + err.message);
}

// Client-side error sink — receives drained entries from the storefront
// errorReporter (ErrorBoundary catches + unhandled rejections + window
// errors). Logs at WARN so they end up in logs/app.log alongside other
// operational signals. No DB write — keep it cheap; if volume grows,
// swap the body of the handler for a Sentry call.
app.post('/api/client-errors', (req, res) => {
    try {
        const e = req.body || {};
        const ua = (e.ua || '').toString().slice(0, 200);
        const msg = (e.message || 'unknown').toString().slice(0, 500);
        logger.warn(`[client-error:${e.kind || 'unknown'}] ${msg} | ${e.href || ''} | ${ua}`);
    } catch { /* never throw from a logging endpoint */ }
    res.status(204).end();
});

// Root endpoint for basic connectivity test
app.get('/', (req, res) => {
    res.json({
        message: 'CrossCoin API is running',
        version: process.env.npm_package_version || '1.0.0',
        build: require('./utils/buildInfo.js').buildInfo(),
        environment: process.env.NODE_ENV,
        timestamp: new Date().toISOString()
    });
});

// All routes under /api and /api/v1 (both supported)
app.use('/api/v1', routesManager);
app.use('/api', routesManager);  // backward compat


// 404 handler for API routes only
app.use(/^\/api\/v1\//, (req, res) => {
    res.status(404).json({
        success: false,
        message: 'API endpoint not found',
        path: req.originalUrl
    });
});

// 404 handler for non-API routes (static files, etc.)
app.use((req, res) => {
    res.status(404).send('File not found');
});

// Sentry Express error handler — must be registered AFTER all routes but
// BEFORE the centralized error middleware, so it sees every error the
// controllers throw. No-op unless SENTRY_DSN is set.
Sentry.setupExpressErrorHandler(app);

// Centralized error handling — catches all AppError + Sequelize + unknown errors
const errorMiddleware = require('./middleware/errorMiddleware.js');
app.use(errorMiddleware);

const PORT = process.env.PORT || 5000;

const startServer = async () => {
    try {
        logger.info('Starting CrossCoin API server...');
        logger.info(`Environment: ${process.env.NODE_ENV}`);
        logger.info(`Port: ${PORT}`);
        
        // Memory monitor — warn at 300MB (safe ceiling on 2GB shared server)
        // API + Worker + MySQL + Redis should all fit under 1.5GB total
        const logMemoryUsage = () => {
            const used = process.memoryUsage();
            const heapUsedMB = Math.round(used.heapUsed / 1024 / 1024);
            const rssMB = Math.round(used.rss / 1024 / 1024);

            if (heapUsedMB > 300) {
                logger.warn(`[Memory] HIGH — heap: ${heapUsedMB}MB rss: ${rssMB}MB`);
                if (global.gc) global.gc();
            } else {
                logger.info(`[Memory] heap: ${heapUsedMB}MB rss: ${rssMB}MB`);
            }
        };

        // Check every 30 minutes
        setInterval(logMemoryUsage, 30 * 60 * 1000);
        
        // Initialize Redis — skip cache flush on boot (wastes memory and time)
        const redisService = require('./services/redisService.js');
        try {
            await redisService.initialize();
            logger.info('✓ Redis connected');
        } catch (error) {
            logger.warn('Redis unavailable — caching disabled: ' + error.message);
        }
        
        // Test database connection first
        logger.info('Testing database connection...');
        await sequelize.authenticate();
        logger.info('✓ Database connection successful');

        // Create all tables — only runs when schema version changes. Runs BEFORE
        // the migration gate so a fresh database has tables for it to alter.
        const SCHEMA_VERSION = 'v2.0-landmark-and-address-hash';
        let needsSetup = false;
        try {
            await sequelize.query(`CREATE TABLE IF NOT EXISTS schema_version (version VARCHAR(50) PRIMARY KEY, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
            // Exact match: the table also holds the 'seo-init-*' marker row, and
            // an unqualified "first row" read returned that marker (it sorts
            // before 'v2…'), so setup re-ran on EVERY boot.
            const [rows] = await sequelize.query(
                `SELECT version FROM schema_version WHERE version = ? LIMIT 1`,
                { replacements: [SCHEMA_VERSION] }
            );
            needsSetup = rows.length === 0;
        } catch { needsSetup = true; }

        if (needsSetup) {
            logger.info('Setting up database (schema version changed)...');
            await setupDatabase();
            // Replace only the old schema version — keep the seo-init marker.
            await sequelize.query(`DELETE FROM schema_version WHERE version NOT LIKE 'seo-%'`);
            await sequelize.query(`INSERT IGNORE INTO schema_version (version) VALUES (?)`, { replacements: [SCHEMA_VERSION] });
            logger.info('✓ Database setup completed');
        } else {
            logger.info('✓ Database schema up-to-date, skipping setup');
        }

        // Order imports require this column even on databases that already
        // recorded the general startup migration version.
        const [stockColumns] = await sequelize.query(
            "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items' AND COLUMN_NAME = 'stock_deducted_quantity'"
        );
        if (!stockColumns.length) {
            try {
                await sequelize.query('ALTER TABLE order_items ADD COLUMN stock_deducted_quantity INT NULL');
                logger.info('✓ order_items.stock_deducted_quantity added');
            } catch (err) {
                // The storefront and admin workers can start concurrently.
                if (err.original?.code !== 'ER_DUP_FIELDNAME') throw err;
            }
        }

        // ── Startup-migration gate (perf) ──────────────────────────────────
        // The idempotent schema migrations + backfills below run dozens of
        // sequential information_schema checks on every boot. Because
        // app.listen() comes AFTER them, that delays the first request on each
        // restart and shows as "Request took too long" during a cold start.
        // Once they have all applied we set a flag and skip the whole block on
        // future restarts → fast cold starts. IMPORTANT: bump
        // STARTUP_MIGRATIONS_VERSION whenever you ADD a migration below, so it
        // runs once more to apply the new one.
        const STARTUP_MIGRATIONS_VERSION = 'startup-migrations-v32';
        let startupMigrationsApplied = false;
        try {
            await sequelize.query(`CREATE TABLE IF NOT EXISTS migration_flags (flag VARCHAR(64) PRIMARY KEY, applied_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`);
            const [done] = await sequelize.query(`SELECT 1 FROM migration_flags WHERE flag = ? LIMIT 1`, { replacements: [STARTUP_MIGRATIONS_VERSION] });
            startupMigrationsApplied = done.length > 0;
        } catch (e) { startupMigrationsApplied = false; }

        if (startupMigrationsApplied) {
            logger.info('✓ Startup migrations already applied — skipping (fast cold start)');
        } else {
            logger.info('Running one-time startup migrations…');
            // Every step catches + logs its own error. Count those so the gate
            // is only marked done when ALL steps succeeded; otherwise the
            // (idempotent) block simply runs again on the next boot.
            let migrationErrors = 0;
            const baseLogError = logger.error;
            logger.error = (...args) => { migrationErrors++; return baseLogError.apply(logger, args); };

            // Data seeds run ONCE EVER (own flag), not on every gate bump —
            // otherwise a row an admin deleted would reappear after each deploy
            // that adds a migration.
            const seedOnce = async (flag, fn) => {
                const [seeded] = await sequelize.query(`SELECT 1 FROM migration_flags WHERE flag = ? LIMIT 1`, { replacements: [flag] });
                if (seeded.length) return;
                await fn();
                await sequelize.query(`INSERT IGNORE INTO migration_flags (flag) VALUES (?)`, { replacements: [flag] });
            };

        // Keep Shiprocket's refund reference separate from its Razorpay ID.
        try {
            const [columns] = await sequelize.query(`SHOW COLUMNS FROM payments WHERE Field = 'razorpay_payment_id'`);
            if (!columns.length) await sequelize.query('ALTER TABLE payments ADD COLUMN razorpay_payment_id VARCHAR(68) NULL');
            const [indexes] = await sequelize.query(`SHOW INDEX FROM payments WHERE Key_name = 'idx_payments_razorpay_payment_id'`);
            if (!indexes.length) await sequelize.query('ALTER TABLE payments ADD INDEX idx_payments_razorpay_payment_id (razorpay_payment_id)');
        } catch (err) {
            logger.error('Razorpay payment reference migration failed: ' + err.message);
        }

        // ── Idempotent migration: visit_hits (server-counted storefront visits) ─
        // Aggregate per (brand, IST day, channel/campaign/geo/device) counts fed
        // by the storefront edge middleware via POST /api/i/v. The controller
        // also creates it lazily on first ping; same DDL, single source.
        try {
            await sequelize.query(require('./controller/visitController.js').VISIT_HITS_DDL);
            logger.info('✓ visit_hits table ensured');
        } catch (err) {
            logger.error('visit_hits ensure failed: ' + err.message);
        }

        // ── Idempotent migration: bundle_tiers table (pack / bundle pricing) ─
        // Per-brand buy-more-save-more tiers. Production doesn't run sequelize
        // sync, so create it here. CREATE TABLE IF NOT EXISTS → safe every boot.
        try {
            await sequelize.query(`CREATE TABLE IF NOT EXISTS bundle_tiers (
                id INT AUTO_INCREMENT PRIMARY KEY,
                brand_id INT NOT NULL DEFAULT 1,
                pairs INT NOT NULL DEFAULT 1,
                discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
                label VARCHAR(80) NULL,
                badge VARCHAR(40) NULL,
                display_order INT NOT NULL DEFAULT 0,
                is_active TINYINT(1) NOT NULL DEFAULT 1,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_bundle_lookup (brand_id, is_active, display_order),
                INDEX idx_bundle_brand_pairs (brand_id, pairs)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            logger.info('✓ bundle_tiers table ensured');
        } catch (err) {
            logger.error('bundle_tiers table migration failed: ' + err.message);
        }

        // ── Idempotent migration: bundle_tiers per-product columns ──────────
        // Move pack pricing to per-product exact prices: product_id + price.
        try {
            const [cols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bundle_tiers'
                   AND COLUMN_NAME IN ('product_id','price')`
            );
            const have = new Set(cols.map((c) => c.COLUMN_NAME));
            if (!have.has('product_id')) await sequelize.query(`ALTER TABLE bundle_tiers ADD COLUMN product_id INT NULL AFTER brand_id`);
            if (!have.has('price')) await sequelize.query(`ALTER TABLE bundle_tiers ADD COLUMN price DECIMAL(10,2) NULL AFTER pairs`);
            logger.info('✓ bundle_tiers per-product columns ensured');
        } catch (err) {
            logger.error('bundle_tiers per-product columns migration failed: ' + err.message);
        }

        try {
            await require('./services/iThinkPincodePriority.js').ensureTable();
        } catch (err) {
            logger.error('iThink pincode priority table migration failed: ' + err.message);
        }

        // ── Idempotent migration: users.roles (multi-role support) ─────────
        // Production doesn't run sequelize sync, so ensure the column exists
        // here. Guarded by information_schema → a no-op once applied and safe
        // on every boot. Runs BEFORE the server accepts requests, so the User
        // model's `roles` field never references a missing column (which would
        // otherwise break authentication).
        try {
            const [cols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'roles'`
            );
            if (!cols.length) {
                logger.info('Migrating: adding users.roles column…');
                await sequelize.query(`ALTER TABLE users ADD COLUMN roles JSON NULL AFTER role`);
                logger.info('✓ users.roles column added');
            }
        } catch (err) {
            logger.error('users.roles column migration failed: ' + err.message);
        }

        // ── Idempotent migration: users.age_confirmed (DPDP S9 age gate) ───
        // The 18+ self-declaration from registration. Production doesn't run
        // sequelize sync, so ensure the columns exist here before the User
        // model references them.
        try {
            const [cols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'age_confirmed'`
            );
            if (!cols.length) {
                logger.info('Migrating: adding users.age_confirmed columns…');
                await sequelize.query(`ALTER TABLE users ADD COLUMN age_confirmed TINYINT(1) NOT NULL DEFAULT 0`);
                await sequelize.query(`ALTER TABLE users ADD COLUMN age_confirmed_at DATETIME NULL`).catch(() => {});
                logger.info('✓ users.age_confirmed columns added');
            }
        } catch (err) {
            logger.error('users.age_confirmed column migration failed: ' + err.message);
        }

        // ── Idempotent migration: utm_tracking.brand_id ────────────────────
        // Stamps each visit with its storefront brand so the Traffic &
        // Conversion report can group sessions per brand. Backfills existing
        // rows from the order they converted into. Guarded by information_schema.
        try {
            const [utmCol] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'utm_tracking' AND COLUMN_NAME = 'brand_id'`
            );
            if (!utmCol.length) {
                logger.info('Migrating: adding utm_tracking.brand_id column…');
                await sequelize.query(`ALTER TABLE utm_tracking ADD COLUMN brand_id INT NULL AFTER session_id`);
                await sequelize.query(`ALTER TABLE utm_tracking ADD INDEX idx_utm_brand_created (brand_id, created_at)`).catch(() => {});
                // Backfill from the order this session converted into.
                await sequelize.query(
                    `UPDATE utm_tracking u
                     JOIN orders o ON o.utm_tracking_id = u.id
                     SET u.brand_id = o.brand_id
                     WHERE u.brand_id IS NULL AND o.brand_id IS NOT NULL`
                ).catch((e) => logger.warn('utm brand backfill skipped: ' + e.message));
                logger.info('✓ utm_tracking.brand_id column added + backfilled');
            }
        } catch (err) {
            logger.error('utm_tracking.brand_id migration failed: ' + err.message);
        }

        // ── Idempotent migration: utm_tracking.utm_creative ────────────────
        // Operator-defined creative code (utm_creative=…) captured from the ad
        // URL so the Traffic report can show which creative drove each order.
        // Guarded by information_schema; production doesn't run sequelize sync.
        try {
            const [crCol] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'utm_tracking' AND COLUMN_NAME = 'utm_creative'`
            );
            if (!crCol.length) {
                logger.info('Migrating: adding utm_tracking.utm_creative column…');
                await sequelize.query(`ALTER TABLE utm_tracking ADD COLUMN utm_creative VARCHAR(255) NULL AFTER utm_content`);
                logger.info('✓ utm_tracking.utm_creative column added');
            }
        } catch (err) {
            logger.error('utm_tracking.utm_creative migration failed: ' + err.message);
        }

        // ── Idempotent migration: funnel_events table ──────────────────────
        // First-party view/cart/checkout events for the Traffic & Conversion
        // funnel. Production doesn't run sequelize sync, so create it here.
        try {
            await sequelize.query(
                `CREATE TABLE IF NOT EXISTS funnel_events (
                    id BIGINT AUTO_INCREMENT PRIMARY KEY,
                    brand_id INT NULL,
                    session_id VARCHAR(255) NULL,
                    event VARCHAR(32) NOT NULL,
                    value DECIMAL(12,2) NULL,
                    product_id INT NULL,
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_fe_brand_event_created (brand_id, event, created_at),
                    INDEX idx_fe_session (session_id),
                    INDEX idx_fe_product_event_created (product_id, event, created_at)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
            );
        } catch (err) {
            logger.error('funnel_events table migration failed: ' + err.message);
        }

        // ── Idempotent migration: funnel_events.product_id ─────────────────
        // Product on view_item / add_to_cart events (per-product funnel).
        // Guarded by information_schema; eventsController also ensures it
        // lazily on first use in case this boot block was skipped.
        try {
            const { ensureProductIdColumn } = require('./controller/eventsController.js');
            if (!(await ensureProductIdColumn())) {
                logger.error('funnel_events.product_id migration failed (see warning above)');
            }
        } catch (err) {
            logger.error('funnel_events.product_id migration failed: ' + err.message);
        }

        // ── Idempotent migration: consent_logs table (DPDP S6) ─────────────
        // Append-only record of every cookie-consent decision. Production
        // doesn't run sequelize sync, so create it here.
        try {
            await sequelize.query(
                `CREATE TABLE IF NOT EXISTS consent_logs (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    user_id INT NULL,
                    session_id VARCHAR(255) NULL,
                    brand_id INT NULL,
                    essential TINYINT(1) NOT NULL DEFAULT 1,
                    analytics TINYINT(1) NOT NULL DEFAULT 0,
                    marketing TINYINT(1) NOT NULL DEFAULT 0,
                    action VARCHAR(24) NULL,
                    source VARCHAR(24) NULL,
                    notice_version VARCHAR(40) NULL,
                    ip_address VARCHAR(45) NULL,
                    user_agent TEXT NULL,
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_consent_user (user_id),
                    INDEX idx_consent_session (session_id),
                    INDEX idx_consent_brand_created (brand_id, created_at)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
            );
        } catch (err) {
            logger.error('consent_logs table migration failed: ' + err.message);
        }

        // ── Idempotent migration: contact_messages DPDP triage columns ────
        // type / status / resolved_at / admin_note so grievances (S13) can be
        // tracked to resolution. Production doesn't run sequelize sync.
        try {
            const [cols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'contact_messages' AND COLUMN_NAME = 'status'`
            );
            if (!cols.length) {
                logger.info('Migrating: adding contact_messages DPDP triage columns…');
                await sequelize.query(`ALTER TABLE contact_messages ADD COLUMN type VARCHAR(20) NOT NULL DEFAULT 'general'`);
                await sequelize.query(`ALTER TABLE contact_messages ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'open'`).catch(() => {});
                await sequelize.query(`ALTER TABLE contact_messages ADD COLUMN resolved_at DATETIME NULL`).catch(() => {});
                await sequelize.query(`ALTER TABLE contact_messages ADD COLUMN admin_note TEXT NULL`).catch(() => {});
                logger.info('✓ contact_messages triage columns added');
            }
        } catch (err) {
            logger.error('contact_messages triage column migration failed: ' + err.message);
        }

        // ── Idempotent migration: policies.brand_id must be NULLABLE ──────
        // Global (shared) policies use brand_id = NULL. If the production table
        // was created with brand_id NOT NULL, inserting a global fails silently
        // (both the seed below and the Dashboard "Global" option). Relax it.
        try {
            const [col] = await sequelize.query(
                `SELECT IS_NULLABLE FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'policies' AND COLUMN_NAME = 'brand_id'`
            );
            if (col.length && col[0].IS_NULLABLE === 'NO') {
                logger.info('Migrating: making policies.brand_id nullable…');
                await sequelize.query(`ALTER TABLE policies MODIFY COLUMN brand_id INT NULL`);
                logger.info('✓ policies.brand_id is now nullable');
            }
        } catch (err) {
            logger.error('policies.brand_id nullable migration failed: ' + err.message);
        }

        // ── Idempotent migration: order_status_history.status ENUM → VARCHAR (v23)
        // The ENUM only allowed pending/processing/shipped/delivered/cancelled,
        // but history is written for every order status. Existing values keep.
        try {
            const [col] = await sequelize.query(
                `SELECT DATA_TYPE FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_status_history' AND COLUMN_NAME = 'status'`
            );
            if (col.length && col[0].DATA_TYPE === 'enum') {
                await sequelize.query(`ALTER TABLE order_status_history MODIFY COLUMN status VARCHAR(40) NOT NULL`);
                logger.info('✓ order_status_history.status is now VARCHAR(40)');
            }
        } catch (err) {
            logger.error('order_status_history.status migration failed: ' + err.message);
        }

        // ── Idempotent migration: ndr_cases table (v24) ───────────────────
        try {
            await require('./services/ndrService.js').ensureTable();
        } catch (err) {
            logger.error('ndr_cases table migration failed: ' + err.message);
        }

        // ── Idempotent migration: product alert tables (v21) ──────────────
        try {
            await require('./services/productAlertService.js').ensureTables();
        } catch (err) {
            logger.error('product alert tables migration failed: ' + err.message);
        }

        // ── One-time seed: DPDP global policies (brand_id NULL) ───────────
        // Four shared policies served to every store (policyController fills a
        // global row for all brands and substitutes {{BRAND}} / {{GSTIN}}).
        // Seeded once on a database that has no global policies yet; after
        // that, admin edits, renames and deletions are permanent.
        try {
            await seedOnce('seed-dpdp-global-policies', async () => {
                const { Policy } = require('./model/policyModel.js');
                if (await Policy.count({ where: { brand_id: null } })) return;
                const seeds = require('./config/dpdpPolicySeeds.js');
                for (const seed of seeds) {
                    await Policy.create({ title: seed.title, content: seed.content, brand_id: null });
                    logger.info('Seeded global DPDP policy: ' + seed.title);
                }
            });
        } catch (err) {
            logger.error('DPDP global policy seed failed: ' + err.message);
        }

        // ── Idempotent migration: orders.scheduled_pickup_date ────────────
        try {
            const [cols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'scheduled_pickup_date'`
            );
            if (!cols.length) {
                logger.info('Migrating: adding orders.scheduled_pickup_date…');
                await sequelize.query(`ALTER TABLE orders ADD COLUMN scheduled_pickup_date DATE NULL`);
                logger.info('✓ orders.scheduled_pickup_date added');
            }
        } catch (err) {
            logger.error('orders.scheduled_pickup_date migration failed: ' + err.message);
        }

        // ── Idempotent migration: orders.pickup_hold_until ─────────────────
        // Holds an order from courier booking until a no-pickup day passes, so
        // the pickup lands a day later instead of on an admin-blocked date.
        try {
            const [cols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'pickup_hold_until'`
            );
            if (!cols.length) {
                logger.info('Migrating: adding orders.pickup_hold_until…');
                await sequelize.query(`ALTER TABLE orders ADD COLUMN pickup_hold_until DATE NULL`);
                logger.info('✓ orders.pickup_hold_until added');
            }
        } catch (err) {
            logger.error('orders.pickup_hold_until migration failed: ' + err.message);
        }

        // ── Idempotent migration: WhatsApp catalog columns ─────────────────
        // products.whatsapp_synced and product_variations.whatsapp_retailer_id
        // are otherwise added only inside the version-gated setupDatabase()
        // below — so on a DB whose schema_version already matches, they get
        // SKIPPED, and the product model / WhatsApp sync then reference columns
        // that don't exist (the "whatsapp_synced doesn't exist" error). Ensure
        // them here on every boot, guarded by information_schema (a no-op once
        // applied). ALTER … ADD COLUMN is metadata-only, so it's safe even when
        // the server disk is nearly full.
        try {
            const [wsCol] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'whatsapp_synced'`
            );
            if (!wsCol.length) {
                logger.info('Migrating: adding products.whatsapp_synced column…');
                await sequelize.query(
                    `ALTER TABLE products ADD COLUMN whatsapp_synced BOOLEAN DEFAULT false COMMENT 'Whether this product has been synced to WhatsApp catalog'`
                );
                logger.info('✓ products.whatsapp_synced column added');
            }
            const [wrCol] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_variations' AND COLUMN_NAME = 'whatsapp_retailer_id'`
            );
            if (!wrCol.length) {
                logger.info('Migrating: adding product_variations.whatsapp_retailer_id column…');
                await sequelize.query(
                    `ALTER TABLE product_variations ADD COLUMN whatsapp_retailer_id VARCHAR(255) UNIQUE COMMENT 'WhatsApp product_retailer_id in format {productId}_{variationId}'`
                );
                logger.info('✓ product_variations.whatsapp_retailer_id column added');
            }
        } catch (err) {
            logger.error('WhatsApp catalog column migration failed: ' + err.message);
        }

        // ── Idempotent migration: products.gst_rate ────────────────────────
        // Per-product GST rate used by the delivered-orders GST report. Default
        // 5% (socks). Guarded by information_schema → no-op once applied.
        try {
            const [gstCol] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'gst_rate'`
            );
            if (!gstCol.length) {
                logger.info('Migrating: adding products.gst_rate column…');
                await sequelize.query(
                    `ALTER TABLE products ADD COLUMN gst_rate DECIMAL(5,2) NOT NULL DEFAULT 5.00 COMMENT 'GST rate percent for this product'`
                );
                logger.info('✓ products.gst_rate column added');
            }
        } catch (err) {
            logger.error('products.gst_rate column migration failed: ' + err.message);
        }

        // ── Idempotent migration: whatsapp_messages.type ENUM (+reaction,+button) ─
        // Inbound reactions and quick-reply button taps use these types; without
        // them MySQL rejects the insert ("Data truncated for column 'type'") and
        // the message (incl. COD button confirmations) is silently dropped. Add
        // the values if missing — guarded so it's a no-op once applied.
        try {
            const [tc] = await sequelize.query(
                `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_messages' AND COLUMN_NAME = 'type'`
            );
            const colType = tc?.[0]?.COLUMN_TYPE || '';
            if (colType && (!colType.includes("'reaction'") || !colType.includes("'button'"))) {
                logger.info('Migrating: adding reaction/button to whatsapp_messages.type ENUM…');
                await sequelize.query(
                    `ALTER TABLE whatsapp_messages MODIFY COLUMN type
                     ENUM('text','template','image','document','audio','video','sticker','location','contacts','reaction','button')
                     NOT NULL DEFAULT 'text'`
                );
                logger.info('✓ whatsapp_messages.type ENUM updated');
            }
        } catch (err) {
            logger.error('whatsapp_messages.type ENUM migration failed: ' + err.message);
        }

        // Staff replies are persisted before the Meta request so the composer
        // can return immediately. Keep that in-flight state explicit until
        // Meta accepts the message or the background send fails.
        try {
            const [mc] = await sequelize.query(
                `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_messages' AND COLUMN_NAME = 'status'`
            );
            const colType = mc?.[0]?.COLUMN_TYPE || '';
            if (colType && !colType.includes("'sending'")) {
                await sequelize.query(
                    `ALTER TABLE whatsapp_messages MODIFY COLUMN status
                     ENUM('sent','delivered','read','failed','received','sending') DEFAULT 'sent'`
                );
                logger.info('✓ whatsapp_messages.status ENUM updated with sending');
            }
        } catch (err) {
            logger.error('whatsapp_messages.status ENUM migration failed: ' + err.message);
        }

        // ── Idempotent migration: whatsapp_conversations.status ENUM (+resolved) ─
        // The "Resolve" button sets status='resolved'; if the column was created
        // before that value existed, MySQL silently rejects/truncates the update
        // and the conversation never resolves. Ensure the ENUM has both values.
        try {
            const [sc] = await sequelize.query(
                `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_conversations' AND COLUMN_NAME = 'status'`
            );
            const colType = sc?.[0]?.COLUMN_TYPE || '';
            if (colType && (!colType.includes("'open'") || !colType.includes("'resolved'"))) {
                logger.info('Migrating: ensuring whatsapp_conversations.status ENUM has open/resolved…');
                await sequelize.query(
                    `ALTER TABLE whatsapp_conversations MODIFY COLUMN status
                     ENUM('open','resolved') NOT NULL DEFAULT 'open'`
                );
                logger.info('✓ whatsapp_conversations.status ENUM updated');
            }
        } catch (err) {
            logger.error('whatsapp_conversations.status ENUM migration failed: ' + err.message);
        }

        // ── Idempotent migration: whatsapp_canned_responses → utf8mb4 ──────────
        // Canned bodies contain emojis (📦 📍 💳 …). If the table was created
        // without utf8mb4, MySQL can't store 4-byte chars and every emoji became
        // "?". Convert the table so future writes keep emojis. (Existing "?" rows
        // are already lost — re-seed defaults to restore them.)
        try {
            const [cc] = await sequelize.query(
                `SELECT CCSA.character_set_name AS cs
                 FROM information_schema.TABLES T
                 JOIN information_schema.COLLATION_CHARACTER_SET_APPLICABILITY CCSA
                   ON CCSA.collation_name = T.table_collation
                 WHERE T.table_schema = DATABASE() AND T.table_name = 'whatsapp_canned_responses'`
            );
            const cs = cc?.[0]?.cs || '';
            if (cs && cs !== 'utf8mb4') {
                logger.info('Migrating whatsapp_canned_responses → utf8mb4 (emoji support)…');
                await sequelize.query(
                    `ALTER TABLE whatsapp_canned_responses CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
                );
                logger.info('✓ whatsapp_canned_responses converted to utf8mb4');
            }
        } catch (err) {
            logger.error('whatsapp_canned_responses charset migration failed: ' + err.message);
        }

        // ── Idempotent migration: whatsapp_conversations.awaiting_address_for ──
        // Tracks the order awaiting a corrected COD address (Wrong Address flow).
        try {
            const [aac] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_conversations' AND COLUMN_NAME = 'awaiting_address_for'`
            );
            if (!aac.length) {
                logger.info('Migrating: adding whatsapp_conversations.awaiting_address_for column…');
                await sequelize.query(`ALTER TABLE whatsapp_conversations ADD COLUMN awaiting_address_for VARCHAR(50) NULL`);
                logger.info('✓ whatsapp_conversations.awaiting_address_for column added');
            }
        } catch (err) {
            logger.error('whatsapp_conversations.awaiting_address_for migration failed: ' + err.message);
        }

        // ── Idempotent migration: push_subscriptions table (Web Push) ─────────
        try {
            await sequelize.query(
                `CREATE TABLE IF NOT EXISTS push_subscriptions (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    endpoint TEXT NOT NULL,
                    p256dh VARCHAR(255) NOT NULL,
                    auth VARCHAR(255) NOT NULL,
                    user_id INT NULL,
                    endpoint_hash VARCHAR(64) NOT NULL UNIQUE,
                    createdAt DATETIME NOT NULL,
                    updatedAt DATETIME NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
            );
        } catch (err) {
            logger.error('push_subscriptions table migration failed: ' + err.message);
        }

        // ── Idempotent migration: contact_messages table (contact form leads) ──
        try {
            await sequelize.query(
                `CREATE TABLE IF NOT EXISTS contact_messages (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    brand_id INT NULL,
                    name VARCHAR(120) NULL,
                    email VARCHAR(160) NULL,
                    phone VARCHAR(20) NULL,
                    message TEXT NULL,
                    createdAt DATETIME NOT NULL,
                    updatedAt DATETIME NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
            );
        } catch (err) {
            logger.error('contact_messages table migration failed: ' + err.message);
        }

        // ── Idempotent migration: returns table (Returns & Refunds) ───────────
        try {
            await sequelize.query(
                `CREATE TABLE IF NOT EXISTS returns (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    return_number VARCHAR(32) NOT NULL UNIQUE,
                    order_id INT NOT NULL,
                    user_id INT NULL,
                    brand_id INT NULL,
                    items JSON NULL,
                    reason VARCHAR(40) NOT NULL,
                    note TEXT NULL,
                    photos JSON NULL,
                    resolution ENUM('original','upi','exchange') NOT NULL DEFAULT 'original',
                    upi_id VARCHAR(80) NULL,
                    payout_phone VARCHAR(15) NULL,
                    status ENUM('requested','under_review','approved','rejected','pickup_scheduled','picked_up','received','refunded') NOT NULL DEFAULT 'requested',
                    is_cod TINYINT(1) NOT NULL DEFAULT 0,
                    requested_amount DECIMAL(10,2) NULL,
                    refund_amount DECIMAL(10,2) NULL,
                    charges_deducted DECIMAL(10,2) NULL,
                    payment_id INT NULL,
                    payout_proof VARCHAR(255) NULL,
                    pickup_provider VARCHAR(32) NULL,
                    pickup_awb VARCHAR(64) NULL,
                    pickup_status VARCHAR(40) NULL,
                    admin_note TEXT NULL,
                    reviewed_by INT NULL,
                    reviewed_at DATETIME NULL,
                    refunded_at DATETIME NULL,
                    created_at DATETIME NOT NULL,
                    updated_at DATETIME NOT NULL,
                    INDEX idx_returns_order (order_id),
                    INDEX idx_returns_user (user_id),
                    INDEX idx_returns_brand (brand_id),
                    INDEX idx_returns_status (status)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
            );
        } catch (err) {
            logger.error('returns table migration failed: ' + err.message);
        }

        // ── Idempotent migration: returns.payout_phone (v22) ──────────────
        // COD returns are refunded by UPI; staff need the customer's UPI ID
        // and the mobile number linked to it.
        try {
            const [cols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'returns' AND COLUMN_NAME = 'payout_phone'`
            );
            if (!cols.length) {
                await sequelize.query(`ALTER TABLE returns ADD COLUMN payout_phone VARCHAR(15) NULL AFTER upi_id`);
                logger.info('✓ returns.payout_phone added');
            }
        } catch (err) {
            logger.error('returns.payout_phone migration failed: ' + err.message);
        }

        // ── Idempotent migration: add 'partial_refund' to payment status enums ─
        // refundService writes 'partial_refund' on a part refund, but the ENUMs
        // never listed it. Extend them without dropping existing values/defaults:
        // read the live column definition and only add the value if it is missing.
        const ensureEnumValue = async (table, column, value) => {
            try {
                const [rows] = await sequelize.query(
                    `SELECT COLUMN_TYPE AS t, IS_NULLABLE AS n, COLUMN_DEFAULT AS d
                     FROM information_schema.COLUMNS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
                    { replacements: [table, column] }
                );
                if (!rows.length) return;
                const colType = rows[0].t;
                if (!/^enum\(/i.test(colType) || colType.indexOf(`'${value}'`) !== -1) return;
                const newType = colType.replace(/\)$/, `,'${value}')`);
                const nullSql = rows[0].n === 'NO' ? 'NOT NULL' : 'NULL';
                // MariaDB (unlike MySQL) reports COLUMN_DEFAULT as a quoted SQL
                // literal ('pending') or the word NULL; re-quoting that verbatim
                // produced an invalid default and the ALTER was rejected.
                let def = rows[0].d;
                if (def != null) {
                    def = String(def);
                    if (def.toUpperCase() === 'NULL') def = null;
                    else if (/^'[\s\S]*'$/.test(def)) def = def.slice(1, -1).replace(/''/g, "'");
                }
                const defSql = def != null ? ` DEFAULT '${def.replace(/'/g, "''")}'` : '';
                await sequelize.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${newType} ${nullSql}${defSql}`);
                logger.info(`✓ added '${value}' to ${table}.${column}`);
            } catch (err) {
                logger.warn(`ensureEnumValue ${table}.${column} skipped: ${err.message}`);
            }
        };
        await ensureEnumValue('orders', 'payment_status', 'partial_refund');
        await ensureEnumValue('payments', 'status', 'partial_refund');
        // The Global SEO Settings page saves SEO_* keys under category 'seo', but
        // the ENUM never listed it, so every save silently failed and the form
        // read back empty. Add it so the page can store and reload its values.
        await ensureEnumValue('brand_settings', 'category', 'seo');

        // ── Idempotent migration: shipment_webhook_events (raw + dedup) ───────
        // Stores every inbound shipping webhook verbatim for audit, and its
        // unique event_key deduplicates repeat deliveries so the same courier
        // event is never processed twice.
        try {
            await sequelize.query(
                `CREATE TABLE IF NOT EXISTS shipment_webhook_events (
                    id BIGINT AUTO_INCREMENT PRIMARY KEY,
                    provider VARCHAR(32) NOT NULL DEFAULT 'ithink',
                    event_key VARCHAR(255) NOT NULL UNIQUE,
                    waybill VARCHAR(100) NULL,
                    order_ref VARCHAR(100) NULL,
                    courier_status VARCHAR(150) NULL,
                    mapped_status VARCHAR(50) NULL,
                    payload LONGTEXT NULL,
                    processed BOOLEAN NOT NULL DEFAULT false,
                    processing_error TEXT NULL,
                    createdAt DATETIME NOT NULL,
                    processedAt DATETIME NULL,
                    INDEX idx_swe_waybill (waybill),
                    INDEX idx_swe_processed (processed)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
            );
        } catch (err) {
            logger.error('shipment_webhook_events table migration failed: ' + err.message);
        }

        // ── Idempotent migration: brand-scoped consumer accounts ─────────────
        // Each storefront gets its own consumer namespace so a customer of one
        // brand cannot log into another. This requires the identity columns to be
        // unique PER BRAND rather than globally: we backfill source_brand_id from
        // each user's earliest order, add the composite uniques, then drop the old
        // global uniques. Ordered so a guard always exists (add before drop) and
        // guarded by information_schema so the whole block is a no-op once applied.
        try {
            // 1. Backfill source_brand_id from the brand of each user's earliest
            //    order (smallest order id). Consumers with no orders / staff stay
            //    NULL and get adopted into a brand on first login.
            await sequelize.query(
                `UPDATE users u
                 JOIN (
                     SELECT o.user_id, o.brand_id
                     FROM orders o
                     JOIN (SELECT user_id, MIN(id) AS mid FROM orders
                           WHERE user_id IS NOT NULL GROUP BY user_id) m
                       ON m.user_id = o.user_id AND m.mid = o.id
                     WHERE o.brand_id IS NOT NULL
                 ) o ON o.user_id = u.id
                 SET u.source_brand_id = o.brand_id
                 WHERE u.source_brand_id IS NULL`
            );

            // 2. Add composite uniques (guarded by name). Safe to add: phone and
            //    email are globally unique today, so no (col, brand) pair collides.
            const addCompositeUnique = async (indexName, columns) => {
                const [rows] = await sequelize.query(
                    `SELECT 1 FROM information_schema.STATISTICS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND INDEX_NAME = ? LIMIT 1`,
                    { replacements: [indexName] }
                );
                if (!rows.length) {
                    logger.info(`Migrating: adding composite unique ${indexName} on users(${columns})…`);
                    await sequelize.query(`ALTER TABLE users ADD UNIQUE INDEX ${indexName} (${columns})`);
                    logger.info(`✓ ${indexName} added`);
                }
            };
            await addCompositeUnique('uniq_users_phone_brand', 'phone, source_brand_id');
            await addCompositeUnique('uniq_users_email_brand', 'email, source_brand_id');

            // 3. Drop the legacy single-column global uniques on phone / email
            //    (Sequelize may have created several duplicates: phone, phone_2…).
            //    Never touches the composite ones (2 columns) or PRIMARY.
            const dropSingleColUniques = async (column) => {
                const [idx] = await sequelize.query(
                    `SELECT INDEX_NAME FROM information_schema.STATISTICS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
                       AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY'
                     GROUP BY INDEX_NAME
                     HAVING COUNT(*) = 1 AND MAX(COLUMN_NAME) = ?`,
                    { replacements: [column] }
                );
                for (const r of idx) {
                    logger.info(`Migrating: dropping legacy global unique ${r.INDEX_NAME} on users(${column})…`);
                    await sequelize.query(`ALTER TABLE users DROP INDEX \`${r.INDEX_NAME}\``);
                    logger.info(`✓ dropped ${r.INDEX_NAME}`);
                }
            };
            await dropSingleColUniques('phone');
            await dropSingleColUniques('email');
            // 4. Drop the legacy global unique on `username`. It is only a display
            //    name — keeping it unique forced consumer names to be mangled with a
            //    "(phone·bN)" suffix. Identity is the composite phone/email+brand.
            await dropSingleColUniques('username');
        } catch (err) {
            logger.error('brand-scoped consumer migration failed: ' + err.message);
        }

        // ── Idempotent migration: WhatsApp inbox indexes (load speed) ─────────
        // The inbox was slow because these hot columns were unindexed: opening a
        // conversation scans whatsapp_messages by conversation_id, the inbound
        // webhook looks up conversations by customer_phone, and the list orders
        // by last_message_at. Add covering indexes (guarded by STATISTICS so it's
        // a no-op once applied). CREATE INDEX has no IF NOT EXISTS in MySQL.
        const ensureIndex = async (table, indexName, columns) => {
            try {
                const [rows] = await sequelize.query(
                    `SELECT 1 FROM information_schema.STATISTICS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
                    { replacements: [table, indexName] }
                );
                if (!rows.length) {
                    logger.info(`Migrating: adding index ${indexName} on ${table}(${columns})…`);
                    await sequelize.query(`ALTER TABLE ${table} ADD INDEX ${indexName} (${columns})`);
                    logger.info(`✓ index ${indexName} added`);
                }
            } catch (err) {
                logger.error(`index ${indexName} migration failed: ` + err.message);
            }
        };
        await ensureIndex('whatsapp_messages', 'idx_wam_conv_id', 'conversation_id, id');
        await ensureIndex('whatsapp_conversations', 'idx_wac_phone', 'customer_phone');
        await ensureIndex('whatsapp_conversations', 'idx_wac_brand_last', 'brand_id, last_message_at');
        await ensureIndex('whatsapp_conversations', 'idx_wac_last', 'last_message_at');

        // ── De-duplicate whatsapp_messages + enforce UNIQUE(wa_message_id) ──
        // Meta Cloud API webhooks are at-least-once: the same messages[].id is
        // redelivered on any timeout, which used to create duplicate inbox rows,
        // double-count unread, and re-fire auto-replies. The controller now skips
        // already-seen ids, and this unique index is the hard backstop. Delete
        // existing duplicates first (keep the earliest row per id), then upgrade
        // the plain index to unique. Guarded → a no-op once already unique.
        try {
            const [idxRows] = await sequelize.query(
                `SELECT NON_UNIQUE FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_messages'
                   AND INDEX_NAME = 'idx_wa_msg_wa_msg_id' LIMIT 1`
            );
            const idxExists = idxRows.length > 0;
            const alreadyUnique = idxExists && Number(idxRows[0].NON_UNIQUE) === 0;
            if (!alreadyUnique) {
                logger.info('Migrating: de-duplicating whatsapp_messages.wa_message_id…');
                await sequelize.query(
                    `DELETE m FROM whatsapp_messages m
                     JOIN (
                       SELECT wa_message_id, MIN(id) AS keep_id
                       FROM whatsapp_messages
                       WHERE wa_message_id IS NOT NULL
                       GROUP BY wa_message_id
                       HAVING COUNT(*) > 1
                     ) d ON m.wa_message_id = d.wa_message_id AND m.id <> d.keep_id`
                );
                if (idxExists) {
                    await sequelize.query(`ALTER TABLE whatsapp_messages DROP INDEX idx_wa_msg_wa_msg_id`);
                }
                await sequelize.query(`ALTER TABLE whatsapp_messages ADD UNIQUE INDEX idx_wa_msg_wa_msg_id (wa_message_id)`);
                logger.info('✓ whatsapp_messages.wa_message_id is now UNIQUE');
            }
        } catch (err) {
            logger.error('wa_message_id unique-index migration failed: ' + err.message);
        }

        // ── Merge duplicate WhatsApp conversations + UNIQUE(customer_phone) ──
        // "One thread per customer" is relied on by findOrCreate({where:{customer_phone}}).
        // Merge any existing duplicate rows for a phone (repoint their messages to
        // the earliest conversation, then delete the extras) and enforce the
        // invariant with a unique index. Guarded → no-op once already unique.
        try {
            const [cidx] = await sequelize.query(
                `SELECT NON_UNIQUE FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_conversations'
                   AND INDEX_NAME = 'uniq_wa_conv_phone' LIMIT 1`
            );
            if (!(cidx.length && Number(cidx[0].NON_UNIQUE) === 0)) {
                logger.info('Migrating: merging duplicate whatsapp_conversations by phone…');
                // Repoint messages from duplicate conversations onto the keeper
                // (earliest id per phone).
                await sequelize.query(
                    `UPDATE whatsapp_messages m
                     JOIN whatsapp_conversations c ON m.conversation_id = c.id
                     JOIN (SELECT customer_phone, MIN(id) AS keep_id
                           FROM whatsapp_conversations GROUP BY customer_phone HAVING COUNT(*) > 1) d
                       ON c.customer_phone = d.customer_phone
                     SET m.conversation_id = d.keep_id
                     WHERE m.conversation_id <> d.keep_id`
                );
                // Delete the now-redundant duplicate conversations.
                await sequelize.query(
                    `DELETE c FROM whatsapp_conversations c
                     JOIN (SELECT customer_phone, MIN(id) AS keep_id
                           FROM whatsapp_conversations GROUP BY customer_phone HAVING COUNT(*) > 1) d
                       ON c.customer_phone = d.customer_phone
                     WHERE c.id <> d.keep_id`
                );
                await sequelize.query(`ALTER TABLE whatsapp_conversations ADD UNIQUE INDEX uniq_wa_conv_phone (customer_phone)`);
                logger.info('✓ whatsapp_conversations.customer_phone is now UNIQUE');
            }
        } catch (err) {
            logger.error('whatsapp_conversations unique-phone migration failed: ' + err.message);
        }

        // The catalog listing batch-loads variation images by product_variation_id;
        // without this index that WHERE … IN (…) was a full product_images scan.
        await ensureIndex('product_images', 'idx_pi_variation_id', 'product_variation_id');
        await ensureIndex('order_status_history', 'idx_osh_status_created_order', 'status, created_at, order_id');

        // ── Storefront catalog listing (GET /api/products/catalog) ──
        // ProductService.getProductsList() runs:
        //   SELECT Product.*, Category.* FROM products
        //     LEFT JOIN categories
        //     INNER JOIN product_brands + brands   (brand filter: Brands.id = ?)
        //   WHERE Product.status = 'active'
        //   ORDER BY Product.createdAt DESC   LIMIT/OFFSET
        // The single-column indexes (products.status, products.createdAt,
        // product_brands.brand_id, product_brands.status) each help ONE half of
        // the query, but MySQL can only use one index per table — so it either
        // seeks the brand's products then filesorts by createdAt, or walks
        // createdAt and probes the junction row-by-row. Both degrade to the
        // 1–1.4s slow queries seen in prod. These composite indexes let the whole
        // "active products of a brand, newest first" pattern be index-ordered.
        await ensureIndex('product_brands', 'idx_pb_brand_status_product', 'brand_id, status, product_id');
        await ensureIndex('products', 'idx_prod_status_created', 'status, createdAt');
        // Category collection pages add categoryId to the same filter+sort.
        await ensureIndex('products', 'idx_prod_cat_status_created', 'categoryId, status, createdAt');

        // ── phone_hash columns + backfill (guest_users, shipping_addresses) ──
        // The phone is encrypted with a random IV, so it can't be queried. A
        // deterministic keyed hash lets phone-OTP login find a shopper's existing
        // guest record (real name/email + past orders) instead of leaving them as
        // a "User <phone>" placeholder. Add the column, backfill it by decrypting
        // existing rows in JS (SQL can't decrypt AES-GCM), then index it.
        const ensureColumn = async (table, column, ddl) => {
            try {
                const [rows] = await sequelize.query(
                    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
                    { replacements: [table, column] }
                );
                if (!rows.length) {
                    logger.info(`Migrating: adding ${table}.${column}…`);
                    await sequelize.query(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
                    logger.info(`✓ ${table}.${column} added`);
                }
            } catch (err) {
                logger.error(`column ${table}.${column} migration failed: ` + err.message);
            }
        };
        await ensureColumn('whatsapp_conversations', 'agent_notes', 'agent_notes TEXT NULL');
        await ensureColumn('guest_users', 'phone_hash', 'phone_hash VARCHAR(64) NULL');
        await ensureColumn('shipping_addresses', 'phone_hash', 'phone_hash VARCHAR(64) NULL');
        // Separate mobile slider artwork + blog card thumbnail (both optional).
        await ensureColumn('sliders', 'mobile_image', 'mobile_image VARCHAR(1000) NULL');
        await ensureColumn('blog_posts', 'thumbnail_image', 'thumbnail_image VARCHAR(1000) NULL');
        // Forgot-password tokens were never stored (the columns didn't exist).
        await ensureColumn('users', 'resetToken', 'resetToken VARCHAR(512) NULL');
        await ensureColumn('users', 'resetTokenExpiry', 'resetTokenExpiry DATETIME NULL');
        await ensureIndex('guest_users', 'idx_gu_phone_hash', 'phone_hash');
        await ensureIndex('shipping_addresses', 'idx_sa_phone_hash', 'phone_hash');
        try {
            const { phoneHash } = require('./utils/encryption.js');
            const { decrypt } = require('./utils/encryption.js');
            for (const table of ['guest_users', 'shipping_addresses']) {
                // Only rows still missing the hash — so this is a no-op once caught up.
                const [rows] = await sequelize.query(
                    `SELECT id, phone FROM ${table} WHERE phone_hash IS NULL AND phone IS NOT NULL LIMIT 5000`
                );
                let filled = 0;
                for (const r of rows) {
                    const h = phoneHash(decrypt(r.phone));
                    if (!h) continue;
                    await sequelize.query(`UPDATE ${table} SET phone_hash = ? WHERE id = ?`, { replacements: [h, r.id] });
                    filled++;
                }
                if (filled) logger.info(`✓ backfilled phone_hash for ${filled} ${table} rows`);
            }
        } catch (err) {
            logger.error('phone_hash backfill failed: ' + err.message);
        }

        // ── WhatsApp Studio (v27): settings table, automation tagging, inbox
        // filter columns, quick-reply categories, broadcast states ──────────
        // All additive + guarded: CREATE TABLE IF NOT EXISTS / ADD COLUMN only
        // when missing / ENUM widened only when the new values are absent.
        try {
            await sequelize.query(`CREATE TABLE IF NOT EXISTS whatsapp_settings (
                \`key\` VARCHAR(64) NOT NULL PRIMARY KEY,
                value TEXT NULL,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        } catch (err) {
            logger.error('whatsapp_settings table ensure failed: ' + err.message);
        }
        await ensureColumn('whatsapp_messages', 'automation_key', 'automation_key VARCHAR(64) NULL');
        await ensureColumn('whatsapp_messages', 'template_name', 'template_name VARCHAR(100) NULL');
        await ensureColumn('whatsapp_messages', 'sent_by', 'sent_by INT NULL');
        await ensureColumn('whatsapp_messages', 'error_reason', 'error_reason VARCHAR(255) NULL');
        await ensureIndex('whatsapp_messages', 'idx_wa_msg_auto_created', 'automation_key, createdAt');
        await ensureColumn('whatsapp_conversations', 'phone_hash', 'phone_hash VARCHAR(64) NULL');
        await ensureColumn('whatsapp_conversations', 'last_inbound_at', 'last_inbound_at DATETIME NULL');
        await ensureColumn('whatsapp_conversations', 'last_reply_at', 'last_reply_at DATETIME NULL');
        await ensureIndex('whatsapp_conversations', 'idx_wa_conv_phone_hash', 'phone_hash');
        await ensureColumn('whatsapp_canned_responses', 'category', "category VARCHAR(20) NOT NULL DEFAULT 'other'");
        await ensureColumn('whatsapp_canned_responses', 'uses', 'uses INT NOT NULL DEFAULT 0');
        await ensureColumn('whatsapp_broadcasts', 'skipped_count', 'skipped_count INT NOT NULL DEFAULT 0');
        // Review / upsell crons stamp the order so they never message twice.
        await ensureColumn('orders', 'review_requested_at', 'review_requested_at DATETIME NULL');
        await ensureColumn('orders', 'upsell_sent_at', 'upsell_sent_at DATETIME NULL');
        try {
            const [[col]] = await sequelize.query(
                `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_broadcasts' AND COLUMN_NAME = 'status' LIMIT 1`
            );
            if (col && !String(col.t).includes("'cancelled'")) {
                logger.info('Migrating: widening whatsapp_broadcasts.status…');
                await sequelize.query(`ALTER TABLE whatsapp_broadcasts MODIFY COLUMN status
                    ENUM('draft','scheduled','running','paused','done','failed','cancelled') NOT NULL DEFAULT 'draft'`);
            }
        } catch (err) {
            logger.error('whatsapp_broadcasts.status migration failed: ' + err.message);
        }
        try {
            // Fill the new inbox columns once from existing data (only rows
            // still NULL, so re-running is a no-op).
            await sequelize.query(`UPDATE whatsapp_conversations c
                JOIN (SELECT conversation_id, MAX(createdAt) AS at FROM whatsapp_messages
                       WHERE direction = 'inbound' GROUP BY conversation_id) m ON m.conversation_id = c.id
                 SET c.last_inbound_at = m.at
               WHERE c.last_inbound_at IS NULL`);
            await sequelize.query(`UPDATE whatsapp_conversations c
                JOIN (SELECT conversation_id, MAX(createdAt) AS at FROM whatsapp_messages
                       WHERE direction = 'outbound' AND automation_key IS NULL GROUP BY conversation_id) m ON m.conversation_id = c.id
                 SET c.last_reply_at = m.at
               WHERE c.last_reply_at IS NULL`);
            const { phoneHash } = require('./utils/encryption.js');
            const [convs] = await sequelize.query(
                `SELECT id, customer_phone FROM whatsapp_conversations WHERE phone_hash IS NULL LIMIT 20000`
            );
            let filled = 0;
            for (const c of convs) {
                const h = phoneHash(c.customer_phone);
                if (!h) continue;
                await sequelize.query(`UPDATE whatsapp_conversations SET phone_hash = ? WHERE id = ?`, { replacements: [h, c.id] });
                filled++;
            }
            if (filled) logger.info(`✓ backfilled phone_hash for ${filled} whatsapp_conversations rows`);
        } catch (err) {
            logger.error('whatsapp inbox backfill failed: ' + err.message);
        }

        // ── Idempotent migration: abandoned_carts table (WhatsApp recovery) ──
        // Captures a shopper's checkout details (phone encrypted at rest) so the
        // hourly recovery cron can message guests + logged-in users who dropped
        // off (COD or prepaid). Production doesn't run sync → create it here.
        try {
            await sequelize.query(`CREATE TABLE IF NOT EXISTS abandoned_carts (
                id INT AUTO_INCREMENT PRIMARY KEY,
                brand_id INT NOT NULL DEFAULT 1,
                user_id INT NULL,
                phone VARCHAR(500) NULL,
                phone_hash VARCHAR(64) NULL,
                customer_name VARCHAR(120) NULL,
                cart_summary VARCHAR(255) NULL,
                item_count INT NOT NULL DEFAULT 0,
                cart_value DECIMAL(10,2) NOT NULL DEFAULT 0,
                status ENUM('pending','recovered','messaged') NOT NULL DEFAULT 'pending',
                wa_sent TINYINT(1) NOT NULL DEFAULT 0,
                items MEDIUMTEXT NULL,
                recover_token VARCHAR(64) NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_ac_hash_brand (phone_hash, brand_id),
                INDEX idx_ac_status_updated (status, updated_at),
                INDEX idx_ac_brand (brand_id),
                UNIQUE INDEX idx_ac_recover_token (recover_token)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            // Cart-recovery link columns (existing tables): the line items and
            // the unguessable token the WhatsApp "Complete Order" button carries.
            const [acCols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'abandoned_carts'
                   AND COLUMN_NAME IN ('items','recover_token')`
            );
            const acHave = new Set(acCols.map((c) => c.COLUMN_NAME));
            if (!acHave.has('items')) await sequelize.query(`ALTER TABLE abandoned_carts ADD COLUMN items MEDIUMTEXT NULL`);
            if (!acHave.has('recover_token')) {
                await sequelize.query(`ALTER TABLE abandoned_carts ADD COLUMN recover_token VARCHAR(64) NULL`);
                await sequelize.query(`ALTER TABLE abandoned_carts ADD UNIQUE INDEX idx_ac_recover_token (recover_token)`);
            }
            logger.info('✓ abandoned_carts table ensured');
        } catch (err) {
            logger.error('abandoned_carts table migration failed: ' + err.message);
        }

        // ── Idempotent migration: cart_items pack columns (mixed-colour packs) ──
        // Pairs added together as a pack share a pack_id so the server can price
        // the whole group at the pack rate. Production doesn't run sync.
        try {
            const [cols] = await sequelize.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cart_items'
                   AND COLUMN_NAME IN ('pack_id','pack_size')`
            );
            const have = new Set(cols.map((c) => c.COLUMN_NAME));
            if (!have.has('pack_id')) await sequelize.query(`ALTER TABLE cart_items ADD COLUMN pack_id VARCHAR(40) NULL`);
            if (!have.has('pack_size')) await sequelize.query(`ALTER TABLE cart_items ADD COLUMN pack_size INT NULL`);
            logger.info('✓ cart_items pack columns ensured');
        } catch (err) {
            logger.error('cart_items pack columns migration failed: ' + err.message);
        }

        // ── One-time seed: empty per-brand GST invoice settings so the keys
        // show up in Dashboard → Settings. No default rate — each brand enters
        // its own GST_PERCENTAGE. INSERT IGNORE keeps any value already saved;
        // brands added later get the keys from the Dashboard settings page.
        try {
            await seedOnce('seed-gst-settings', async () => {
                for (const key of ['GST_PERCENTAGE', 'GSTIN', 'GST_LEGAL_NAME', 'GST_ADDRESS', 'GST_STATE']) {
                    await sequelize.query(
                        `INSERT IGNORE INTO brand_settings (brand_id, \`key\`, value, is_encrypted, category, created_at, updated_at)
                         SELECT id, ?, '', 0, 'general', NOW(), NOW() FROM brands`,
                        { replacements: [key] }
                    );
                }
                logger.info('✓ GST settings seeded for all brands');
            });
        } catch (err) {
            logger.error('GST settings seed failed: ' + err.message);
        }

        // ── RTO stock-restoration ledger (v17). It doubles as the idempotency
        // guard that stops stock being restored twice, so it must exist even
        // on databases that never ran setupDatabase. No-op if present.
        try {
            await sequelize.query(`
                CREATE TABLE IF NOT EXISTS rto_stock_restoration (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    order_id INT NOT NULL,
                    order_number VARCHAR(255) NOT NULL,
                    product_id INT NOT NULL,
                    variation_id INT NULL,
                    quantity_restored INT NOT NULL,
                    stock_before INT NOT NULL DEFAULT 0,
                    stock_after INT NOT NULL DEFAULT 0,
                    restored_by VARCHAR(255) NULL,
                    notes TEXT NULL,
                    restoration_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    INDEX idx_order_id (order_id)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `);
            logger.info('✓ rto_stock_restoration ledger ensured');
        } catch (err) {
            logger.error('rto_stock_restoration ensure failed: ' + err.message);
        }

        // ── Meta ad spend (v30): ad_spend_daily (one row per ad per day) and
        // ad_spend_sync (per ad account: last sync / last error). Same DDL as
        // services/metaAdsService.js, which also creates them lazily.
        try {
            const { AD_SPEND_DDL, AD_SYNC_DDL } = require('./services/metaAdsService.js');
            await sequelize.query(AD_SPEND_DDL);
            await sequelize.query(AD_SYNC_DDL);
            logger.info('✓ ad_spend_daily / ad_spend_sync ensured');
        } catch (err) {
            logger.error('ad_spend tables ensure failed: ' + err.message);
        }

        // ── products.status 'archived' (v31): deleting a product that past
        // orders point at archives it instead (order_items keeps its FK).
        // Additive: existing values are unchanged.
        try {
            const [[col]] = await sequelize.query(`SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'status'`);
            if (col && !String(col.t).includes("'archived'")) {
                await sequelize.query(`ALTER TABLE products MODIFY COLUMN status ENUM('active','inactive','draft','archived') NULL DEFAULT 'draft'`);
            }
            logger.info('✓ products.status allows archived');
        } catch (err) {
            logger.error('products.status archived migration failed: ' + err.message);
        }

        // Ensure performance indexes exist (idempotent). Production never runs
        // sync({alter}), so indexes defined on models don't reach the live DB.
        // Bump STARTUP_MIGRATIONS_VERSION after adding an index to that script.
        try {
            const { ensureIndexes } = require('./scripts/add-perf-indexes.js');
            await ensureIndexes();
        } catch (err) {
            logger.error('[perf-index] boot hook failed: ' + err.message);
        }

        // Migrate seo_metadata indexes (idempotent). The table was
        // created with a GLOBAL UNIQUE on `slug`, which blocks per-brand SEO rows
        // that legitimately share a slug (every brand's home is '/'): the seeder
        // could insert brand 1 but threw on brand 2's '/', so only crosscoin got
        // seeded. Drop any single-column global unique on slug / page_name (same
        // approach as the users table) and ensure the composite (page_name,
        // brand_id) unique exists. Never touches PRIMARY or composite indexes.
        try {
            const dropSingleColUnique = async (table, column) => {
                const [idx] = await sequelize.query(
                    `SELECT INDEX_NAME FROM information_schema.STATISTICS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
                       AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY'
                     GROUP BY INDEX_NAME
                     HAVING COUNT(*) = 1 AND MAX(COLUMN_NAME) = ?`,
                    { replacements: [table, column] }
                );
                for (const r of idx) {
                    logger.info(`Migrating: dropping legacy global unique ${r.INDEX_NAME} on ${table}(${column})…`);
                    await sequelize.query(`ALTER TABLE \`${table}\` DROP INDEX \`${r.INDEX_NAME}\``);
                }
            };
            await dropSingleColUnique('seo_metadata', 'slug');
            await dropSingleColUnique('seo_metadata', 'page_name');
            const [cidx] = await sequelize.query(
                `SELECT 1 AS present FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seo_metadata'
                   AND NON_UNIQUE = 0 AND COLUMN_NAME IN ('page_name','brand_id')
                 GROUP BY INDEX_NAME HAVING COUNT(*) = 2 LIMIT 1`
            );
            if (!cidx.length) {
                await sequelize.query(`ALTER TABLE seo_metadata ADD UNIQUE INDEX uniq_seo_page_brand (page_name, brand_id)`)
                    .catch((e) => logger.warn('could not add seo_metadata composite unique: ' + e.message));
            }
        } catch (err) {
            logger.error('seo_metadata index migration failed: ' + err.message);
        }

            logger.error = baseLogError;
            // Flag only a fully clean run so future restarts skip this block.
            if (migrationErrors === 0) {
                try {
                    await sequelize.query(`INSERT IGNORE INTO migration_flags (flag) VALUES (?)`, { replacements: [STARTUP_MIGRATIONS_VERSION] });
                    logger.info('✓ Startup migrations complete — future restarts will skip them');
                } catch (e) {
                    logger.error('Could not set startup-migrations flag: ' + e.message);
                }
            } else {
                logger.warn(`Startup migrations had ${migrationErrors} error(s) — not marking done; they will retry on next boot`);
            }
        } // end startup-migration gate

        // Legacy single-column UNIQUE indexes on users.username / email / phone
        // must not exist — identity is the composite (email|phone, source_brand_id).
        // The run-once migration that dropped them could be marked done even when
        // a drop failed, leaving e.g. a global username unique that made profile
        // edits fail with a bare "Validation error". One cheap query per boot.
        try {
            const [legacy] = await sequelize.query(
                `SELECT INDEX_NAME AS name, MAX(COLUMN_NAME) AS col FROM information_schema.STATISTICS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
                    AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY'
                  GROUP BY INDEX_NAME
                 HAVING COUNT(*) = 1 AND MAX(COLUMN_NAME) IN ('username', 'email', 'phone')`
            );
            for (const r of legacy) {
                await sequelize.query(`ALTER TABLE users DROP INDEX \`${String(r.name).replace(/`/g, '')}\``);
                logger.info(`✓ dropped legacy unique ${r.name} on users(${r.col})`);
            }
        } catch (err) {
            logger.error('Legacy users unique-index cleanup failed: ' + err.message);
        }

        // Initialize SEO data — runs once per seeder version, skipped afterwards.
        // Piggybacks on the schema_version table to avoid a DB query every start.
        // The version marker is BUMPED whenever the seeder changes, so the new
        // logic runs once on the next boot: 'seo-init-v4-cc-home' seeds default
        // page SEO for EVERY active brand (not just crosscoin) and cleans up
        // legacy brand_id=null rows. initializeSeoData is idempotent (findOrCreate
        // per row), so re-running never overwrites admin edits.
        try {
            const [seoRows] = await sequelize.query(`SELECT version FROM schema_version WHERE version = 'seo-init-v4-cc-home' LIMIT 1`);
            if (!seoRows.length) {
                logger.info('Initializing SEO data (per-brand seed v3)...');
                await initializeSeoData();
                await sequelize.query(`INSERT IGNORE INTO schema_version (version) VALUES ('seo-init-v4-cc-home')`);
                logger.info('✓ SEO data initialized (per-brand)');
            } else {
                logger.info('✓ SEO data already initialized (v3), skipping');
            }
        } catch (err) {
            // Never re-seed blindly when the marker can't be read — that would
            // recreate SEO rows an admin deleted. It runs on the next boot.
            logger.error('SEO init check failed, skipping seed: ' + err.message);
        }

        // ── Run cron jobs in-process (saves ~80MB vs child process) ─────────
        // APP_ROLE=admin is the second copy of this API that serves only the
        // admin panel (admin-api.crosscoin.in). It never runs the scheduled
        // jobs: they stay on the main app, so no job (and no customer
        // WhatsApp message) ever runs twice.
        if (String(process.env.APP_ROLE || '').toLowerCase() === 'admin') {
          logger.info('✓ APP_ROLE=admin: scheduled jobs run on the main API, not here');
        } else {
          try {
            const { initCronJobs } = require('./worker.js');
            initCronJobs();
            logger.info('✓ Cron jobs initialized in-process');
          } catch (err) {
            logger.error('[Worker] Failed to initialize cron jobs:', err.message);
          }
          // Give older product-description pictures their width/height + alt
          // (does nothing once every picture has them).
          setTimeout(() => {
            require('./utils/descriptionImages.js').backfillProductDescriptions()
              .catch((e) => logger.warn('[descImages] backfill failed: ' + e.message));
          }, 60 * 1000).unref();
        }

        // ── Integration retry queue workers (Bull on Redis) ───────────────
        // Wires shipping-sync / payment-reconcile / whatsapp-send retries.
        // Falls back to inline execution if Redis isn't available.
        try {
          const { registerWorkers } = require('./services/integrationQueueWorkers.js');
          registerWorkers();
        } catch (err) {
          logger.warn('[Worker] integration queue workers failed to register: ' + err.message);
        }
        
        // Start server
        const server = app.listen(PORT, () => {
            logger.info(`✓ Server is running on port ${PORT}`);
            logger.info(`✓ Health check available at: http://localhost:${PORT}/api/health`);
            logger.info(`✓ API base URL: http://localhost:${PORT}/api/v1`);
            logMemoryUsage(); // Log initial memory usage
            // Send Shiprocket Checkout the current catalog once the server has
            // settled, so shoppers' checkout taps don't wait on a product push.
            // Main app only: the admin copy (APP_ROLE=admin) serves the Dashboard.
            if (process.env.NODE_ENV === 'production' && process.env.APP_ROLE !== 'admin') {
                setTimeout(() => { require('./services/customCheckoutService.js').warmCatalog(); }, 20000).unref();
            }
            // Nudge: internal endpoints fail closed in prod, so flag missing secrets.
            if (process.env.NODE_ENV === 'production') {
                if (!process.env.ADMIN_METRICS_TOKEN) logger.warn('⚠️  ADMIN_METRICS_TOKEN is not set — /api/metrics is locked (503) until you set it.');
                if (!process.env.CRON_TOKEN && !process.env.ADMIN_METRICS_TOKEN) logger.warn('⚠️  CRON_TOKEN is not set — /api/cron/run will reject (401) until you set it.');
            }
        });
        
        // Graceful shutdown
        const gracefulShutdown = (signal) => {
            logger.info(`${signal} received, shutting down gracefully`);
            // Force exit after 10 seconds
            const forceExit = setTimeout(() => {
                logger.error('Graceful shutdown timed out, forcing exit');
                process.exit(1);
            }, 10000);
            forceExit.unref();

            server.close(async () => {
                try {
                    const { close: closeIntegrationQueue } = require('./services/integrationQueue.js');
                    await closeIntegrationQueue();
                } catch (e) { logger.warn('Integration queue close error:', e.message); }
                try {
                    const redisService = require('./services/redisService.js');
                    await redisService.close();
                } catch (e) { logger.warn('Redis close error:', e.message); }
                try {
                    await sequelize.close();
                } catch (e) { logger.warn('DB close error:', e.message); }
                logger.info('Process terminated');
                process.exit(0);
            });
        };

        process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
        process.on('SIGINT', () => gracefulShutdown('SIGINT'));
        
        // Handle uncaught exceptions
        process.on('uncaughtException', (error) => {
            logger.error('Uncaught Exception:', { message: error.message, stack: error.stack });
            logMemoryUsage();
            try { require('./services/errorReporter.js').report('Uncaught exception', error); } catch (_) {}
        });

        process.on('unhandledRejection', (reason) => {
            logger.error('Unhandled Rejection:', { message: reason?.message || String(reason), stack: reason?.stack });
            logMemoryUsage();
            try { require('./services/errorReporter.js').report('Unhandled rejection', reason); } catch (_) {}
        });
        
    } catch (error) {
        logger.error('Failed to start server:', error);
        process.exit(1);
    }
};

startServer();
