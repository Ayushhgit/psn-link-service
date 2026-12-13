import assert from "node:assert/strict";
import { test } from "node:test";
import { isoDurationToSeconds, secondsToHours } from "./duration.js";

test("parses PSN play durations", () => {
  assert.equal(isoDurationToSeconds("PT228H56M33S"), 228 * 3600 + 56 * 60 + 33);
  assert.equal(isoDurationToSeconds("PT45M"), 2700);
  assert.equal(isoDurationToSeconds("PT12S"), 12);
  assert.equal(isoDurationToSeconds("P1DT1H"), 90000);
  assert.equal(isoDurationToSeconds("PT0S"), 0);
});

test("bad input is 0, not NaN", () => {
  assert.equal(isoDurationToSeconds(""), 0);
  assert.equal(isoDurationToSeconds(undefined), 0);
  assert.equal(isoDurationToSeconds("garbage"), 0);
});

test("hours rounding", () => {
  assert.equal(secondsToHours(5400), 1.5);
  assert.equal(secondsToHours(0), 0);
});
