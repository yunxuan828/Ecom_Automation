const LEVELS = ["debug", "info", "warn", "error"];

function createLogger(level = "info") {
  const threshold = LEVELS.indexOf(level) === -1 ? 1 : LEVELS.indexOf(level);

  function log(targetLevel, message, meta) {
    if (LEVELS.indexOf(targetLevel) < threshold) {
      return;
    }
    const payload = {
      ts: new Date().toISOString(),
      level: targetLevel,
      msg: message
    };
    if (meta && Object.keys(meta).length) {
      payload.meta = meta;
    }
    const serialized = JSON.stringify(payload);
    if (targetLevel === "error") {
      console.error(serialized);
      return;
    }
    console.log(serialized);
  }

  return {
    debug(message, meta = {}) {
      log("debug", message, meta);
    },
    info(message, meta = {}) {
      log("info", message, meta);
    },
    warn(message, meta = {}) {
      log("warn", message, meta);
    },
    error(message, meta = {}) {
      log("error", message, meta);
    }
  };
}

module.exports = {
  createLogger
};
