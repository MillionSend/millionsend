import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { laterMornings, laterProblem, latestLater, localInputValue } from "./send-later";

const tz = process.env.TZ;
// Its clocks go forward on Sunday, March 14, 2027.
beforeAll(() => {
  process.env.TZ = "America/New_York";
});
afterAll(() => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

describe("laterMornings", () => {
  const at = (local: string) => {
    const { tomorrow, monday } = laterMornings(new Date(local));
    return [localInputValue(tomorrow), monday && localInputValue(monday)];
  };

  it("offers 8:00 tomorrow and next Monday, local time", () => {
    expect(at("2027-01-06T23:59")).toEqual(["2027-01-07T08:00", "2027-01-11T08:00"]);
    expect(at("2027-01-07T00:01")).toEqual(["2027-01-08T08:00", "2027-01-11T08:00"]);
    // On a Monday, the next one.
    expect(at("2027-01-04T07:00")).toEqual(["2027-01-05T08:00", "2027-01-11T08:00"]);
  });

  it("leaves Monday out when that is tomorrow", () => {
    expect(at("2027-01-10T12:00")).toEqual(["2027-01-11T08:00", null]);
  });

  it("counts calendar days, not 24-hour steps, across a clock change and a month's end", () => {
    expect(at("2027-03-13T20:00")).toEqual(["2027-03-14T08:00", "2027-03-15T08:00"]);
    expect(at("2027-01-31T12:00")).toEqual(["2027-02-01T08:00", null]);
  });
});

it("refuses a time that passed, and one over 30 days ahead", () => {
  const now = new Date("2027-01-06T12:00:30Z");
  expect(laterProblem(new Date("2027-01-06T12:00:00Z"), now)).toBe("pastTime");
  expect(laterProblem(new Date("2027-01-06T12:01:00Z"), now)).toBeNull();
  expect(laterProblem(latestLater(now), now)).toBeNull();
  expect(laterProblem(new Date("2027-02-05T12:01:00Z"), now)).toBe("tooFar");
});
