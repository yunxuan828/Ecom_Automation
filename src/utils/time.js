function nowIso() {
  return new Date().toISOString();
}

function toLocalDateId(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function toDateId(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

/**
 * Get the AM/PM session label based on current time in the given timezone.
 * Before noon = "AM", noon or after = "PM".
 */
function getSessionLabel(timezone = "Asia/Kuala_Lumpur") {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "numeric",
    hourCycle: "h23"
  });
  const hour = Number(formatter.format(new Date()));
  return hour < 12 ? "AM" : "PM";
}

/**
 * Get date ID (YYYYMMDD) in the specified timezone.
 * Default: Asia/Kuala_Lumpur so filenames use MYT date.
 */
function toDateIdInTimezone(timezone = "Asia/Kuala_Lumpur") {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return formatter.format(new Date()).replace(/-/g, "");
}

function toDateTimeIdsInTimezone(date, timezone = "Asia/Kuala_Lumpur") {
  const instant = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(instant.getTime())) {
    throw new Error("Invalid date for timezone filename IDs");
  }

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  const parts = Object.fromEntries(
    formatter
      .formatToParts(instant)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );

  return {
    dateId: `${parts.year}${parts.month}${parts.day}`,
    timeId: `${parts.hour}${parts.minute}`
  };
}

function startOfLocalDay(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

function startOfLocalDayIso(date = new Date()) {
  return startOfLocalDay(date).toISOString();
}

function toTimeId(date = new Date()) {
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return `${hh}${mm}${ss}`;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

module.exports = {
  nowIso,
  toLocalDateId,
  toDateId,
  getSessionLabel,
  toDateIdInTimezone,
  toDateTimeIdsInTimezone,
  startOfLocalDay,
  startOfLocalDayIso,
  toTimeId,
  sleep
};
