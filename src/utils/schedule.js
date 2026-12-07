"use strict";

const DAY_MAP = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6
};

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function getPart(parts, type) {
  const match = parts.find((part) => part.type === type);
  return match ? match.value : "";
}

function getDatePartsInTimezone(date, timezone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  const parts = formatter.formatToParts(date);
  const weekdayStr = getPart(parts, "weekday").toLowerCase().slice(0, 3);
  return {
    year: Number.parseInt(getPart(parts, "year"), 10),
    month: Number.parseInt(getPart(parts, "month"), 10),
    day: Number.parseInt(getPart(parts, "day"), 10),
    dayOfWeek: DAY_MAP[weekdayStr],
    hour: Number.parseInt(getPart(parts, "hour"), 10),
    minute: Number.parseInt(getPart(parts, "minute"), 10)
  };
}

/**
 * Parse schedule string like "mon-sat:08:30,mon-sat:14:00"
 * Returns array of { days: number[], hour: number, minute: number }
 */
function parseSchedule(scheduleStr) {
  if (!scheduleStr || typeof scheduleStr !== "string") {
    return [];
  }

  const entries = [];
  const parts = scheduleStr
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  for (const part of parts) {
    const match = part.match(/^([a-z]{3}(?:-[a-z]{3})?):(\d{1,2}):(\d{2})$/i);
    if (!match) {
      continue;
    }

    const dayPart = match[1].toLowerCase();
    const hour = Number.parseInt(match[2], 10);
    const minute = Number.parseInt(match[3], 10);

    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      continue;
    }

    let days;
    if (dayPart.includes("-")) {
      const [startDay, endDay] = dayPart.split("-");
      const start = DAY_MAP[startDay];
      const end = DAY_MAP[endDay];
      if (start === undefined || end === undefined) {
        continue;
      }
      days = [];
      let currentDay = start;
      while (true) {
        days.push(currentDay);
        if (currentDay === end) {
          break;
        }
        currentDay = (currentDay + 1) % 7;
      }
    } else {
      const day = DAY_MAP[dayPart];
      if (day === undefined) {
        continue;
      }
      days = [day];
    }

    entries.push({ days, hour, minute });
  }

  return entries;
}

/**
 * Get current time in the specified timezone.
 * Returns { dayOfWeek, hour, minute, timestamp }
 */
function getNowInTimezone(timezone) {
  const now = new Date();
  return {
    ...getDatePartsInTimezone(now, timezone),
    timestamp: now.getTime()
  };
}

/**
 * Check if a scheduled processing time has arrived that hasn't been processed yet.
 * Returns the matching schedule entry or null.
 */
function getTriggeredScheduleEntry(schedule, timezone, lastProcessedAt) {
  if (!Array.isArray(schedule) || schedule.length === 0) {
    return null;
  }

  const now = getNowInTimezone(timezone);
  const todayMinutes = now.hour * 60 + now.minute;
  const lastProcessed =
    lastProcessedAt && !Number.isNaN(new Date(lastProcessedAt).getTime())
      ? getDatePartsInTimezone(new Date(lastProcessedAt), timezone)
      : null;

  for (const entry of schedule) {
    if (!entry.days.includes(now.dayOfWeek)) {
      continue;
    }

    const entryMinutes = entry.hour * 60 + entry.minute;

    if (todayMinutes < entryMinutes) {
      continue;
    }

    if (todayMinutes - entryMinutes > 30) {
      continue;
    }

    if (
      lastProcessed &&
      lastProcessed.year === now.year &&
      lastProcessed.month === now.month &&
      lastProcessed.day === now.day
    ) {
      const lastMinutesOfDay = lastProcessed.hour * 60 + lastProcessed.minute;
      if (lastMinutesOfDay >= entryMinutes) {
        continue;
      }
    }

    return entry;
  }

  return null;
}

/**
 * Format a schedule entry for logging.
 */
function formatScheduleEntry(entry) {
  const days = entry.days.map((day) => DAY_NAMES[day]).join(",");
  const time = `${String(entry.hour).padStart(2, "0")}:${String(entry.minute).padStart(2, "0")}`;
  return `${days}@${time}`;
}

function findScheduleFilenameCollisions(schedule) {
  if (!Array.isArray(schedule) || schedule.length === 0) {
    return [];
  }

  const slotsByDayAndTime = new Map();
  schedule.forEach((entry, entryIndex) => {
    const filenameComponent = `${String(entry.hour).padStart(2, "0")}${String(
      entry.minute
    ).padStart(2, "0")}`;
    const slot = {
      entryIndex,
      label: formatScheduleEntry(entry)
    };

    for (const dayOfWeek of new Set(entry.days)) {
      const key = `${dayOfWeek}:${filenameComponent}`;
      if (!slotsByDayAndTime.has(key)) {
        slotsByDayAndTime.set(key, {
          dayOfWeek,
          weekday: DAY_NAMES[dayOfWeek],
          filenameComponent,
          slots: []
        });
      }
      slotsByDayAndTime.get(key).slots.push(slot);
    }
  });

  return Array.from(slotsByDayAndTime.values())
    .filter((collision) => collision.slots.length > 1)
    .map((collision) => ({
      ...collision,
      slots: collision.slots.map((slot) => slot.label)
    }))
    .sort(
      (left, right) =>
        left.dayOfWeek - right.dayOfWeek ||
        left.filenameComponent.localeCompare(right.filenameComponent)
    );
}

const findScheduleAwbFilenameCollisions = findScheduleFilenameCollisions;

module.exports = {
  parseSchedule,
  getNowInTimezone,
  getTriggeredScheduleEntry,
  formatScheduleEntry,
  findScheduleFilenameCollisions,
  findScheduleAwbFilenameCollisions
};
