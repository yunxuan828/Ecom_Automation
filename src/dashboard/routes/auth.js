const { Router } = require("express");

const { verifyDashboardLogin } = require("../security");

const LOGIN_MAX_FAILED_ATTEMPTS = 5;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_THROTTLE_MAX_TRACKED_IPS = 10000;

/**
 * In-memory failed-login throttle, keyed by client IP. Single process only and
 * reset on restart, which is enough to slow password guessing on this dashboard.
 */
function createLoginThrottle({
  maxFailedAttempts = LOGIN_MAX_FAILED_ATTEMPTS,
  windowMs = LOGIN_FAILURE_WINDOW_MS,
  maxTrackedIps = LOGIN_THROTTLE_MAX_TRACKED_IPS,
  now = () => Date.now()
} = {}) {
  const failuresByIp = new Map();

  function recentFailures(ip) {
    const cutoff = now() - windowMs;
    const recent = (failuresByIp.get(ip) || []).filter((timestamp) => timestamp > cutoff);
    if (recent.length > 0) {
      failuresByIp.set(ip, recent);
    } else {
      failuresByIp.delete(ip);
    }
    return recent;
  }

  return {
    // Seconds until the next attempt is allowed, or 0 when the IP is not blocked.
    retryAfterSeconds(ip) {
      const recent = recentFailures(ip);
      if (recent.length < maxFailedAttempts) {
        return 0;
      }
      return Math.max(1, Math.ceil((recent[0] + windowMs - now()) / 1000));
    },
    recordFailure(ip) {
      const recent = recentFailures(ip);
      recent.push(now());
      failuresByIp.set(ip, recent);
      if (failuresByIp.size > maxTrackedIps) {
        for (const trackedIp of [...failuresByIp.keys()]) {
          recentFailures(trackedIp);
        }
        // Still over the cap with live entries: drop the oldest-inserted ones.
        for (const trackedIp of failuresByIp.keys()) {
          if (failuresByIp.size <= maxTrackedIps) break;
          failuresByIp.delete(trackedIp);
        }
      }
    },
    reset(ip) {
      failuresByIp.delete(ip);
    }
  };
}

function clientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || "unknown");
}

function createAuthRouter({ loginThrottle = createLoginThrottle(), verifyLogin = verifyDashboardLogin } = {}) {
  const router = Router();

  router.post("/login", (req, res) => {
    const { username, password } = req.body || {};
    const ip = clientIp(req);

    // Blocked IPs are rejected before the password is checked, so a correct guess
    // made during the lock-out window is not confirmed either.
    const retryAfter = loginThrottle.retryAfterSeconds(ip);
    if (retryAfter > 0) {
      res.set("Retry-After", String(retryAfter));
      return res.status(429).json({ error: "Too many failed login attempts. Try again later." });
    }

    // No built-in credentials: verifyDashboardLogin() rejects everything when DASHBOARD_PASS is unset.
    if (verifyLogin(username, password)) {
      loginThrottle.reset(ip);
      req.session.authenticated = true;
      req.session.username = username;
      return req.session.save((err) => {
        if (err) return res.status(500).json({ error: 'Session save failed' });
        res.json({ ok: true });
      });
    }

    loginThrottle.recordFailure(ip);
    res.status(401).json({ error: "Invalid credentials" });
  });

  router.post("/logout", (req, res) => {
    req.session.destroy(() => {
      res.json({ ok: true });
    });
  });

  // Public — frontend uses this to check auth state
  router.get("/api/me", (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (req.session && req.session.authenticated) {
      return res.json({ authenticated: true, username: req.session.username });
    }
    res.json({ authenticated: false });
  });

  return router;
}

module.exports = createAuthRouter();
module.exports.createAuthRouter = createAuthRouter;
module.exports.createLoginThrottle = createLoginThrottle;
module.exports.LOGIN_MAX_FAILED_ATTEMPTS = LOGIN_MAX_FAILED_ATTEMPTS;
module.exports.LOGIN_FAILURE_WINDOW_MS = LOGIN_FAILURE_WINDOW_MS;
