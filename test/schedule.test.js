const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseSchedule,
  findScheduleFilenameCollisions
} = require("../src/utils/schedule");

test("current processing schedule has no HHMM output filename collisions", () => {
  const schedule = parseSchedule(
    "mon-fri:09:00,mon-fri:14:00,sat:13:00,sat:14:00"
  );

  assert.deepEqual(findScheduleFilenameCollisions(schedule), []);
});

test("startup filename collision check finds duplicate same-weekday HHMM slots", () => {
  const schedule = parseSchedule(
    "mon-fri:09:00,mon:09:00,sat:13:00,sat:13:00"
  );

  assert.deepEqual(findScheduleFilenameCollisions(schedule), [
    {
      dayOfWeek: 1,
      weekday: "mon",
      filenameComponent: "0900",
      slots: ["mon,tue,wed,thu,fri@09:00", "mon@09:00"]
    },
    {
      dayOfWeek: 6,
      weekday: "sat",
      filenameComponent: "1300",
      slots: ["sat@13:00", "sat@13:00"]
    }
  ]);
});
