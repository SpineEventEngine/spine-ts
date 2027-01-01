/*
 * Copyright 2027, CodeMatters. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License. You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License
 * is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express
 * or implied. See the License for the specific language governing permissions and limitations under
 * the License.
 */

import { defined } from "./defined.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { create } from "@bufbuild/protobuf";
import { anyUnpack } from "@bufbuild/protobuf/wkt";

import { Time } from "@spine-event-engine/time";
const ValidationClock = {
  set: (read?: () => { seconds: bigint; nanos: number }): void => {
    if (read)
      Time.setProvider({
        currentTime: () => ({ $typeName: "google.protobuf.Timestamp", ...read() }),
      });
    else Time.resetProvider();
  },
};
import { validate } from "../src/index.js";
import {
  InvalidWhenPlaceholderSchema,
  TimeValidationSchema,
  UnsupportedWhenTargetSchema,
} from "../test-fixtures/generated/test_when_types_pb.js";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";

const now = { seconds: 1_704_067_200n, nanos: 0 }; // 2024-01-01T00:00:00Z

describe("(when) time validation", () => {
  beforeEach(() => {
    ValidationClock.set(() => now);
  });
  afterEach(() => {
    ValidationClock.set();
  });

  it("treats equality with now as valid for both bounds and disables TIME_UNDEFINED", () => {
    const message = create(TimeValidationSchema, {
      whenPastTimestamp: now,
      whenFutureTimestamp: now,
      whenDisabled: { seconds: 0n, nanos: 0 },
    });
    expect(validate(TimeValidationSchema, message)).toEqual([]);
  });

  it("reports repeated and map offenders on the collection field with the element value", () => {
    const message = create(TimeValidationSchema, {
      whenFutureTimestamps: [{ seconds: 0n }, { seconds: 1_800_000_000n }, { seconds: 1n }],
      whenPastTimestampByName: {
        first: { seconds: 1_800_000_000n },
        second: { seconds: 0n },
      },
    });
    const violations = validate(TimeValidationSchema, message);
    expect(violations.map((violation) => violation.fieldPath?.fieldName)).toEqual([
      ["when_future_timestamps"],
      ["when_future_timestamps"],
      ["when_past_timestamp_by_name"],
    ]);
    expect(
      violations.map(
        (violation) => anyUnpack(defined(violation.fieldValue), TimestampSchema)?.seconds,
      ),
    ).toEqual([0n, 1n, 1_800_000_000n]);
  });

  it("converts all supported temporal values using UTC or explicit-offset semantics", () => {
    const message = temporalMessage({
      whenPastTimestamp: { seconds: 0n },
      whenFutureTimestamp: { seconds: 1n },
      pastYearMonth: { year: 2025, month: 1 },
      futureDate: { year: 2020, month: 1, day: 1 },
      pastDateTime: { date: { year: 2025, month: 1, day: 1 } },
      futureOffsetDateTime: { dateTime: { date: { year: 2020, month: 1, day: 1 } } },
    });
    expect(
      validate(TimeValidationSchema, message).map((violation) => violation.fieldPath?.fieldName[0]),
    ).toEqual([
      "when_future_timestamp",
      "past_year_month",
      "future_date",
      "past_date_time",
      "future_offset_date_time",
    ]);
  });

  it.each([
    { year: 2023, month: 13, nano: 0, violations: 1 },
    { year: 2024, month: 1, nano: 500_000_000, violations: 1 },
    { year: 2024, month: 1, nano: 199_999_999, violations: 0 },
    { year: 2024, month: 1, nano: 200_000_001, violations: 1 },
  ])(
    "checks zoned month $month and nanoseconds $nano without rounding",
    ({ year, month, nano, violations }) => {
      ValidationClock.set(() => ({ ...now, nanos: 200_000_000 }));
      const message = temporalMessage({
        pastZonedDateTime: {
          dateTime: { date: { year, month, day: 1 }, time: { nano } },
          zone: { value: "Etc/UTC" },
        },
      });
      expect(validate(TimeValidationSchema, message)).toHaveLength(violations);
    },
  );

  it("resolves New York 2024 compatible gap and overlap like Java", () => {
    const gap = temporalMessage({
      pastZonedDateTime: {
        dateTime: { date: { year: 2024, month: 3, day: 10 }, time: { hour: 2, minute: 30 } },
        zone: { value: "America/New_York" },
      },
    });
    const overlap = temporalMessage({
      pastZonedDateTime: {
        dateTime: { date: { year: 2024, month: 11, day: 3 }, time: { hour: 1, minute: 30 } },
        zone: { value: "America/New_York" },
      },
    });
    ValidationClock.set(() => ({ seconds: 1_710_055_800n, nanos: 0 })); // 07:30Z
    expect(validate(TimeValidationSchema, gap)).toEqual([]);
    ValidationClock.set(() => ({ seconds: 1_710_055_799n, nanos: 999_999_999 }));
    expect(validate(TimeValidationSchema, gap).map((v) => v.fieldPath?.fieldName)).toEqual([
      ["past_zoned_date_time"],
    ]);
    ValidationClock.set(() => ({ seconds: 1_730_611_800n, nanos: 0 })); // 05:30Z
    expect(validate(TimeValidationSchema, overlap)).toEqual([]);
    ValidationClock.set(() => ({ seconds: 1_730_611_799n, nanos: 999_999_999 }));
    expect(validate(TimeValidationSchema, overlap).map((v) => v.fieldPath?.fieldName)).toEqual([
      ["past_zoned_date_time"],
    ]);
  });

  it("uses error_msg over the default message and supplies the documented when.in placeholder", () => {
    const violations = validate(
      TimeValidationSchema,
      temporalMessage({ whenCustomMessage: { seconds: 1_800_000_000n } }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message?.withPlaceholders).toBe("custom ${when.in} ${field.path}");
    expect(violations[0]?.message?.placeholderValue["when.in"]).toBe("past");
  });

  it("rejects unsupported targets as a configuration error", () => {
    expect(() =>
      validate(UnsupportedWhenTargetSchema, create(UnsupportedWhenTargetSchema)),
    ).toThrow(
      expect.objectContaining({
        code: "UNSUPPORTED_OPTION_TARGET",
        option: "when",
        typeName: "tests.UnsupportedWhenTarget",
        fieldPath: ["unsupported"],
      }),
    );
  });

  it("rejects unsupported placeholders and ignores deprecated msg_format", () => {
    expect(() =>
      validate(
        InvalidWhenPlaceholderSchema,
        create(InvalidWhenPlaceholderSchema, { whenValue: { seconds: 1n } }),
      ),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_OPTION_VALUE",
        option: "when",
        typeName: "tests.InvalidWhenPlaceholder",
        fieldPath: ["when_value"],
      }),
    );
    const violations = validate(
      TimeValidationSchema,
      temporalMessage({ whenLegacyMessage: { seconds: 1_800_000_000n } }),
    );
    expect(violations[0]?.message?.withPlaceholders).not.toBe("ignored");
  });

  it("reports malformed timestamp and zoned temporal values at their fields", () => {
    expect(
      validate(TimeValidationSchema, temporalMessage({ whenPastTimestamp: { nanos: -1 } })).map(
        (violation) => violation.fieldPath?.fieldName,
      ),
    ).toEqual([["when_past_timestamp"]]);
    expect(
      validate(
        TimeValidationSchema,
        temporalMessage({
          pastZonedDateTime: {
            dateTime: { date: { year: 2024, month: 1, day: 1 } },
            zone: { value: "No/Such_Zone" },
          },
        }),
      ).map((violation) => violation.fieldPath?.fieldName),
    ).toEqual([["past_zoned_date_time"]]);
  });

  it("reports malformed collection members without packing or exposing their values", () => {
    const violations = validate(
      TimeValidationSchema,
      temporalMessage({
        whenFutureTimestamps: [{ seconds: 0n, nanos: -1 }],
        whenPastTimestampByName: { bad: { seconds: 1n, nanos: 1_000_000_000 } },
      }),
    );
    expect(violations.map((violation) => violation.fieldPath?.fieldName)).toEqual([
      ["when_future_timestamps"],
      ["when_past_timestamp_by_name"],
    ]);
    expect(violations.every((violation) => violation.fieldValue === undefined)).toBe(true);
    expect(
      violations.every(
        (violation) => violation.message?.placeholderValue["field.value"] === undefined,
      ),
    ).toBe(true);
  });

  it("uses the system clock after test injection is reset", () => {
    ValidationClock.set();
    expect(
      validate(TimeValidationSchema, temporalMessage({ whenPastTimestamp: { seconds: 0n } })),
    ).toEqual([]);
  });

  it("checks Gregorian leap-day components", () => {
    expect(
      validate(
        TimeValidationSchema,
        temporalMessage({ futureDate: { year: 2024, month: 2, day: 29 } }),
      ),
    ).toEqual([]);
    expect(
      validate(
        TimeValidationSchema,
        temporalMessage({ futureDate: { year: 2023, month: 2, day: 29 } }),
      ).map((violation) => violation.fieldPath?.fieldName),
    ).toEqual([["future_date"]]);
  });
});

function temporalMessage(value: Record<string, unknown>) {
  return create(TimeValidationSchema, value as never);
}
