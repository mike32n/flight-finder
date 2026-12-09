const isSnapshotFresh = require("../../utils/snapshotFreshness");

function completeSnapshot(responseReceivedAtMs) {
  return {
    status: "complete",
    responseReceivedAtMs,
  };
}

describe("isSnapshotFresh", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("accepts age 0 ms", () => {
    expect(isSnapshotFresh(completeSnapshot(1000), 1000)).toBe(true);
  });

  test("accepts age 299999 ms", () => {
    expect(isSnapshotFresh(completeSnapshot(1000), 300999)).toBe(true);
  });

  test("rejects age 300000 ms", () => {
    expect(isSnapshotFresh(completeSnapshot(1000), 301000)).toBe(false);
  });

  test("rejects age greater than 300000 ms", () => {
    expect(isSnapshotFresh(completeSnapshot(1000), 301001)).toBe(false);
  });

  test("rejects a future response timestamp", () => {
    expect(isSnapshotFresh(completeSnapshot(1001), 1000)).toBe(false);
  });

  test.each([
    null,
    undefined,
    [],
    "snapshot",
    1,
    true,
  ])("rejects invalid snapshot: %p", (snapshot) => {
    expect(isSnapshotFresh(snapshot, 1000)).toBe(false);
  });

  test("rejects an object with missing status", () => {
    expect(isSnapshotFresh({ responseReceivedAtMs: 1000 }, 1000)).toBe(false);
  });

  test.each([
    "in_progress",
    "incomplete",
    "malformed",
    "failed",
    "COMPLETE",
  ])("rejects non-complete status: %p", (status) => {
    expect(isSnapshotFresh({ status, responseReceivedAtMs: 1000 }, 1000)).toBe(false);
  });

  test("rejects an object with missing responseReceivedAtMs", () => {
    expect(isSnapshotFresh({ status: "complete" }, 1000)).toBe(false);
  });

  test.each([
    null,
    -1,
    1.5,
    NaN,
    Infinity,
    "1000",
    Number.MAX_SAFE_INTEGER + 1,
  ])("rejects invalid response timestamp: %p", (responseReceivedAtMs) => {
    expect(isSnapshotFresh(
      completeSnapshot(responseReceivedAtMs),
      Number.MAX_SAFE_INTEGER,
    )).toBe(false);
  });

  test("accepts a valid nonnegative safe integer response timestamp", () => {
    expect(isSnapshotFresh(completeSnapshot(0), 299999)).toBe(true);
  });

  test.each([
    null,
    "1000",
    -1,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ])("rejects invalid explicit nowMs: %p", (nowMs) => {
    expect(isSnapshotFresh(completeSnapshot(1000), nowMs)).toBe(false);
  });

  test("uses omitted and explicit undefined nowMs as the invocation-time default", () => {
    const nowSpy = jest.spyOn(Date, "now")
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1000);
    const snapshot = completeSnapshot(1000);

    expect(isSnapshotFresh(snapshot)).toBe(true);
    expect(isSnapshotFresh(snapshot, undefined)).toBe(true);
    expect(nowSpy).toHaveBeenCalledTimes(2);
  });

  test("evaluates Date.now at invocation and distinguishes later time", () => {
    const nowSpy = jest.spyOn(Date, "now")
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(301000);
    const snapshot = completeSnapshot(1000);

    expect(isSnapshotFresh(snapshot)).toBe(true);
    expect(isSnapshotFresh(snapshot)).toBe(false);
    expect(nowSpy).toHaveBeenCalledTimes(2);
  });

  test("does not modify a frozen snapshot", () => {
    const snapshot = Object.freeze({
      status: "complete",
      responseReceivedAtMs: 1000,
    });

    expect(isSnapshotFresh(snapshot, 1000)).toBe(true);
  });
});
