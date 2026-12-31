/*
 * Copyright 2026, CodeMatters. All rights reserved.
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

import { describe, it, expect, afterEach } from "vitest";
import { create } from "@bufbuild/protobuf";
import { vi } from "vitest";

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
  InvalidWhenValueSchema,
  NestedWhenEnvelopeSchema,
  TimeValidationSchema,
} from "../test-fixtures/generated/test_when_types_pb.js";

describe("(when) collection and temporal contract", () => {
  afterEach(() => {
    ValidationClock.set();
  });

  it("skips singular descriptor defaults but evaluates default list and map elements once", () => {
    let reads = 0;
    ValidationClock.set(() => {
      reads++;
      return { seconds: 1_704_067_200n, nanos: 0 };
    });
    const defaults = create(TimeValidationSchema);
    expect(validate(TimeValidationSchema, defaults)).toEqual([]);
    expect(reads).toBe(0);
    expect(
      validate(TimeValidationSchema, create(TimeValidationSchema, { whenFutureTimestamp: {} })),
    ).toEqual([]);
    expect(reads).toBe(0);
    const values = create(TimeValidationSchema, {
      whenPastTimestamp: { seconds: 1n },
      whenFutureTimestamps: [{ seconds: 0n }],
      whenPastTimestampByName: { default: { seconds: 0n } },
    });
    expect(validate(TimeValidationSchema, values)).toHaveLength(1);
    expect(reads).toBe(3);
  });

  it("rejects unknown Time enum numbers with the public configuration shape", () => {
    expect(() =>
      validate(
        InvalidWhenValueSchema,
        create(InvalidWhenValueSchema, { whenValue: { seconds: 1n } }),
      ),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_OPTION_VALUE",
        option: "when",
        typeName: "tests.InvalidWhenValue",
        fieldPath: ["when_value"],
      }),
    );
  });

  it("checks every local date and time component before comparing instants", () => {
    ValidationClock.set(() => ({ seconds: 1_704_067_200n, nanos: 0 }));
    const invalidDates = [
      { year: -1_000_000_000, month: 1, day: 1 },
      { year: 2024, month: 0, day: 1 },
      { year: 2024, month: 13, day: 1 },
      { year: 2024, month: 1, day: 0 },
      { year: 2024, month: 4, day: 31 },
    ];
    for (const date of invalidDates) {
      expect(
        validate(TimeValidationSchema, create(TimeValidationSchema, { futureDate: date })).map(
          (violation) => violation.fieldPath?.fieldName,
        ),
      ).toEqual([["future_date"]]);
    }

    const invalidTimes = [
      { hour: 24 },
      { hour: -1 },
      { minute: 60 },
      { second: 60 },
      { nano: 1_000_000_000 },
    ];
    for (const time of invalidTimes) {
      expect(
        validate(
          TimeValidationSchema,
          create(TimeValidationSchema, {
            pastDateTime: { date: { year: 2024, month: 1, day: 1 }, time },
          }),
        ).map((violation) => violation.fieldPath?.fieldName),
      ).toEqual([["past_date_time"]]);
    }
  });

  it("compares leap-year and pre-epoch local dates by their actual calendar day", () => {
    ValidationClock.set(() => ({ seconds: 0n, nanos: 0 }));
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, {
          pastDateTime: { date: { year: 1969, month: 12, day: 31 }, time: { hour: 23 } },
          futureDate: { year: 1972, month: 2, day: 29 },
        }),
      ),
    ).toEqual([]);
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, { futureDate: { year: 1900, month: 2, day: 29 } }),
      ).map((violation) => violation.fieldPath?.fieldName),
    ).toEqual([["future_date"]]);
  });

  it("reads the clock once per scalar and collection element", () => {
    let reads = 0;
    ValidationClock.set(() => ({ seconds: (reads++, 1_704_067_200n), nanos: 0 }));
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, { whenPastTimestamp: { seconds: 1n } }),
      ),
    ).toEqual([]);
    expect(reads).toBe(1);
    reads = 0;
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, {
          whenFutureTimestamps: [{ seconds: 1n }, { seconds: 2n }],
          whenPastTimestampByName: { one: { seconds: 1n } },
        }),
      ),
    ).toHaveLength(2);
    expect(reads).toBe(3);
  });

  it("does not report a malformed clock value as a field violation", () => {
    ValidationClock.set(() => ({ seconds: 0n, nanos: -1 }));
    expect(() =>
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, { whenPastTimestamp: { seconds: 1n } }),
      ),
    ).toThrow(RangeError);
  });

  it("rejects year and offset ranges and hides unsafe zone input", () => {
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, {
          futureDate: { year: 1_000_000_000, month: 1, day: 1 },
        }),
      ).map((violation) => violation.fieldPath?.fieldName),
    ).toEqual([["future_date"]]);
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, {
          futureOffsetDateTime: {
            dateTime: { date: { year: 2024, month: 1, day: 1 } },
            offset: { amountSeconds: 64_801 },
          },
        }),
      ).map((violation) => violation.fieldPath?.fieldName),
    ).toEqual([["future_offset_date_time"]]);
    for (const zone of ["x".repeat(256), "America/New_York\nleak"]) {
      const violations = validate(
        TimeValidationSchema,
        create(TimeValidationSchema, {
          pastZonedDateTime: {
            dateTime: { date: { year: 2024, month: 1, day: 1 } },
            zone: { value: zone },
          },
        }),
      );
      expect(violations.map((violation) => violation.fieldPath?.fieldName)).toEqual([
        ["past_zoned_date_time"],
      ]);
      expect(JSON.stringify(violations)).not.toContain(zone);
    }
  });

  it("rejects otherwise-valid Spine years outside the JVM Timestamp instant range", () => {
    const zoned = (year: number) =>
      create(TimeValidationSchema, {
        pastZonedDateTime: {
          dateTime: { date: { year, month: 7, day: 1 }, time: { hour: 12 } },
          zone: { value: "America/New_York" },
        },
      });
    expect(validate(TimeValidationSchema, zoned(-999_999_999))).toHaveLength(1);
    expect(validate(TimeValidationSchema, zoned(999_999_999))).toHaveLength(1);
  });

  it("accepts JVM Timestamp bounds and rejects seconds outside them", () => {
    ValidationClock.set(() => ({ seconds: 0n, nanos: 0 }));
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, {
          whenPastTimestamp: { seconds: -62_135_596_800n },
          whenFutureTimestamp: { seconds: 253_402_300_799n, nanos: 999_999_999 },
        }),
      ),
    ).toEqual([]);
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, { whenPastTimestamp: { seconds: -62_135_596_801n } }),
      ).map((violation) => violation.fieldPath?.fieldName),
    ).toEqual([["when_past_timestamp"]]);
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, { whenFutureTimestamp: { seconds: 253_402_300_800n } }),
      ).map((violation) => violation.fieldPath?.fieldName),
    ).toEqual([["when_future_timestamp"]]);
  });

  it("compares positive and negative offsets against the same instant", () => {
    ValidationClock.set(() => ({ seconds: 0n, nanos: 0 }));
    const dateTime = { date: { year: 1970, month: 1, day: 1 } };
    const violations = validate(
      TimeValidationSchema,
      create(TimeValidationSchema, {
        futureOffsetDateTime: {
          dateTime,
          offset: { amountSeconds: 3600 },
        },
        pastOffsetDateTime: {
          dateTime,
          offset: { amountSeconds: -3600 },
        },
      }),
    );

    expect(violations.map((violation) => violation.fieldPath?.fieldName)).toEqual([
      ["future_offset_date_time"],
      ["past_offset_date_time"],
    ]);
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, {
          futureOffsetDateTime: { dateTime, offset: { amountSeconds: -3600 } },
          pastOffsetDateTime: { dateTime, offset: { amountSeconds: 3600 } },
        }),
      ),
    ).toEqual([]);
  });

  it("rejects invalid month lengths and timestamp nanoseconds", () => {
    for (const date of [
      { year: 2024, month: 4, day: 31 },
      { year: 1900, month: 2, day: 29 },
    ]) {
      expect(
        validate(TimeValidationSchema, create(TimeValidationSchema, { futureDate: date })),
      ).toHaveLength(1);
    }
    ValidationClock.set(() => ({ seconds: 0n, nanos: 0 }));
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, { futureDate: { year: 2000, month: 2, day: 29 } }),
      ),
    ).toEqual([]);
    expect(
      validate(
        TimeValidationSchema,
        create(TimeValidationSchema, { whenPastTimestamp: { seconds: 1n, nanos: 1_000_000_000 } }),
      ).map((violation) => violation.fieldPath?.fieldName),
    ).toEqual([["when_past_timestamp"]]);
  });

  it("uses Euclidean pre-epoch system clock division", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(-1);
    try {
      ValidationClock.set();
      expect(
        validate(
          TimeValidationSchema,
          create(TimeValidationSchema, { whenPastTimestamp: { seconds: -1n, nanos: 999_000_000 } }),
        ),
      ).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("keeps when and nested validation leaf-only in validator order", () => {
    ValidationClock.set(() => ({ seconds: 1_704_067_200n, nanos: 0 }));
    const message = create(NestedWhenEnvelopeSchema, {
      whenFirstFuture: { seconds: 1n },
      nested: { whenFuture: { seconds: 1_800_000_000n }, label: "" },
    });
    expect(validate(NestedWhenEnvelopeSchema, message).map((v) => v.fieldPath?.fieldName)).toEqual([
      ["when_first_future"],
      ["nested", "label"],
    ]);
  });
});
