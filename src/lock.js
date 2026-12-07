const fs = require("node:fs");

function readLockPid(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (error) {
    return null;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "EPERM") {
      return true;
    }
    if (error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

async function withProcessLock(lockPath, staleMs, logger, fn) {
  const now = Date.now();

  if (fs.existsSync(lockPath)) {
    const stat = fs.statSync(lockPath);
    const age = now - stat.mtimeMs;
    const pid = readLockPid(lockPath);
    if (pid && !isProcessAlive(pid)) {
      logger.warn("Detected orphaned lock file, removing", {
        lockPath,
        pid,
        ageMs: age
      });
      fs.unlinkSync(lockPath);
    } else if (age > staleMs) {
      logger.warn("Detected stale lock file, removing", { lockPath, pid, ageMs: age });
      fs.unlinkSync(lockPath);
    } else {
      const pidText = pid ? `, pid: ${pid}` : "";
      throw new Error(`Another worker instance is running (lock: ${lockPath}${pidText})`);
    }
  }

  fs.writeFileSync(lockPath, String(process.pid), { encoding: "utf8", flag: "wx" });

  try {
    return await fn();
  } finally {
    try {
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
      }
    } catch (error) {
      logger.error("Failed to remove lock file", {
        lockPath,
        error: String(error.message || error)
      });
    }
  }
}

module.exports = {
  withProcessLock
};
