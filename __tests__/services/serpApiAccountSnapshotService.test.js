const {
  createSerpApiAccountSnapshotService,
} = require("../../services/serpApiAccountSnapshotService");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function validResponse(overrides = {}) {
  return {
    total_searches_left: 1200,
    this_month_usage: 300,
    account_id: "account-1",
    plan_searches_left: 900,
    this_hour_searches: 3,
    last_hour_searches: 8,
    account_rate_limit_per_hour: 100,
    plan_renewal_date: "2027-04-12",
    ...overrides,
  };
}

function typedError(code) {
  return { name: "SerpApiAccountApiError", code };
}

function createHarness(options = {}) {
  const scope = Object.hasOwn(options, "scope") ? options.scope : "test-account";
  const {
    timestamps = [1000, 1010, 1020],
    fetch,
    start,
    finalize,
    eventIds = ["event-1", "event-2"],
    observationIds = ["observation-1", "observation-2"],
  } = options;
  let clockIndex = 0;
  let eventIndex = 0;
  let observationIndex = 0;
  const accountClient = {
    fetchAccount: jest.fn(fetch || (async () => validResponse())),
  };
  const snapshotModel = {
    startAccountObservation: jest.fn(start || (async (input) => ({ status: "started", ...input }))),
    finalizeAccountObservation: jest.fn(finalize || (async (input) => ({
      status: "recorded",
      event: { sequence: 1, ...input },
    }))),
  };
  const service = createSerpApiAccountSnapshotService({
    accountClient,
    snapshotModel,
    getAccountScope: () => scope,
    now: () => timestamps[Math.min(clockIndex++, timestamps.length - 1)],
    createEventId: () => eventIds[eventIndex++],
    createObservationId: () => observationIds[observationIndex++],
  });
  return { service, accountClient, snapshotModel };
}

describe("createSerpApiAccountSnapshotService", () => {
  test("validates dependencies at construction", () => {
    expect(() => createSerpApiAccountSnapshotService()).toThrow(TypeError);
    expect(() => createSerpApiAccountSnapshotService({
      accountClient: {},
      snapshotModel: {},
      getAccountScope: () => "test-account",
      createEventId: () => "event",
      createObservationId: () => "observation",
    })).toThrow(TypeError);
  });

  test.each([
    null,
    undefined,
    "",
    " \t ",
    42,
  ])("rejects missing or invalid account scope %p", async (scope) => {
    const { service, accountClient, snapshotModel } = createHarness({ scope });
    await expect(service.collectAccountSnapshot()).rejects.toThrow("accountScope");
    expect(accountClient.fetchAccount).not.toHaveBeenCalled();
    expect(snapshotModel.startAccountObservation).not.toHaveBeenCalled();
  });

  test.each([
    ["event", () => "", "eventId"],
    ["observation", () => "", "observationId"],
  ])("rejects invalid generated %s ID", async (_, createInvalidId, field) => {
    const harness = createHarness();
    const service = createSerpApiAccountSnapshotService({
      accountClient: harness.accountClient,
      snapshotModel: harness.snapshotModel,
      getAccountScope: () => "test-account",
      now: () => 1000,
      createEventId: field === "eventId" ? createInvalidId : () => "event",
      createObservationId: field === "observationId" ? createInvalidId : () => "observation",
    });
    await expect(service.collectAccountSnapshot()).rejects.toThrow(field);
  });

  test.each([-1, 1.5, "1000", Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid clock timestamp %p",
    async (timestamp) => {
      const { accountClient, snapshotModel } = createHarness();
      const service = createSerpApiAccountSnapshotService({
        accountClient,
        snapshotModel,
        getAccountScope: () => "test-account",
        now: () => timestamp,
        createEventId: () => "event",
        createObservationId: () => "observation",
      });
      await expect(service.collectAccountSnapshot()).rejects.toThrow("timestamp");
      expect(accountClient.fetchAccount).not.toHaveBeenCalled();
    },
  );

  test("rejects an invalid response timestamp", async () => {
    const { service, snapshotModel } = createHarness({
      timestamps: [1000, -1, 1020],
    });
    await expect(service.collectAccountSnapshot()).rejects.toThrow(
      "responseReceivedAtMs",
    );
    expect(snapshotModel.finalizeAccountObservation).not.toHaveBeenCalled();
  });

  test("rejects an invalid completion timestamp", async () => {
    const { service, snapshotModel } = createHarness({
      timestamps: [1000, 1010, -1],
    });
    await expect(service.collectAccountSnapshot()).rejects.toThrow(
      "completedAtMs",
    );
    expect(snapshotModel.finalizeAccountObservation).not.toHaveBeenCalled();
  });

  test("collects in exact order and persists only allowlisted complete fields", async () => {
    const calls = [];
    const harness = createHarness({
      fetch: async () => {
        calls.push("fetch");
        return validResponse({ api_key: "secret", unknown_field: "discard" });
      },
      start: async (input) => {
        calls.push("start");
        return { status: "started", ...input };
      },
      finalize: async (input) => {
        calls.push("finalize");
        return { status: "recorded", event: { sequence: 1, ...input } };
      },
    });

    const result = await harness.service.collectAccountSnapshot();

    expect(calls).toEqual(["start", "fetch", "finalize"]);
    expect(harness.snapshotModel.startAccountObservation).toHaveBeenCalledWith({
      eventId: "event-1",
      observationId: "observation-1",
      accountScope: "test-account",
      requestStartedAtMs: 1000,
    });
    expect(harness.snapshotModel.finalizeAccountObservation).toHaveBeenCalledWith({
      eventId: "event-1",
      observationId: "observation-1",
      accountScope: "test-account",
      requestStartedAtMs: 1000,
      status: "complete",
      responseReceivedAtMs: 1010,
      completedAtMs: 1020,
      errorClass: null,
      accountId: "account-1",
      planSearchesLeft: 900,
      totalSearchesLeft: 1200,
      thisMonthUsage: 300,
      thisHourSearches: 3,
      lastHourSearches: 8,
      accountRateLimitPerHour: 100,
      planRenewalDate: "2027-04-12",
    });
    expect(result).toEqual({
      status: "complete",
      errorClass: null,
      event: expect.objectContaining({
        status: "complete",
        totalSearchesLeft: 1200,
        thisMonthUsage: 300,
      }),
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("unknown_field");
  });

  test.each([
    ["incomplete_response", "incomplete", "incomplete_response"],
    ["malformed_response", "malformed", "malformed_response"],
  ])("classifies %s as %s", async (code, status, errorClass) => {
    const { service, snapshotModel } = createHarness({
      fetch: async () => { throw typedError(code); },
    });
    const result = await service.collectAccountSnapshot();
    expect(result).toMatchObject({ status, errorClass });
    expect(snapshotModel.finalizeAccountObservation).toHaveBeenCalledWith(
      expect.objectContaining({
        status,
        responseReceivedAtMs: 1010,
        completedAtMs: 1020,
        errorClass,
      }),
    );
  });

  test.each([
    ["missing_credentials", "missing_credentials"],
    ["http_error", "http_error"],
    ["timeout", "timeout"],
    ["network_error", "network_error"],
    ["unexpected_error", "unexpected_error"],
  ])("classifies failed outcome %s", async (code, errorClass) => {
    const { service, snapshotModel } = createHarness({
      fetch: async () => { throw typedError(code); },
    });
    const result = await service.collectAccountSnapshot();
    expect(result).toEqual({
      status: "failed",
      errorClass,
      event: expect.objectContaining({
        status: "failed",
        responseReceivedAtMs: null,
        errorClass,
      }),
    });
    expect(snapshotModel.finalizeAccountObservation).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
        responseReceivedAtMs: null,
        completedAtMs: 1010,
        errorClass,
      }),
    );
  });

  test("maps an unknown thrown error to unexpected failure", async () => {
    const { service } = createHarness({
      fetch: async () => { throw new TypeError("private details"); },
    });
    await expect(service.collectAccountSnapshot()).resolves.toMatchObject({
      status: "failed",
      errorClass: "unexpected_error",
    });
  });

  test("start failure prevents fetch and finalization", async () => {
    const failure = new Error("start failed");
    const { service, accountClient, snapshotModel } = createHarness({
      start: async () => { throw failure; },
    });
    await expect(service.collectAccountSnapshot()).rejects.toBe(failure);
    expect(accountClient.fetchAccount).not.toHaveBeenCalled();
    expect(snapshotModel.finalizeAccountObservation).not.toHaveBeenCalled();
  });

  test("start rejection is propagated without fetch", async () => {
    const { service, accountClient } = createHarness({
      start: async () => ({
        status: "rejected",
        reason: "event_id_conflict",
        observationId: "observation-1",
      }),
    });
    await expect(service.collectAccountSnapshot()).rejects.toMatchObject({
      reason: "event_id_conflict",
      observationId: "observation-1",
    });
    expect(accountClient.fetchAccount).not.toHaveBeenCalled();
  });

  test("finalization failure propagates and is not retried", async () => {
    const failure = new Error("commit uncertainty");
    const { service, snapshotModel } = createHarness({
      finalize: async () => { throw failure; },
    });
    await expect(service.collectAccountSnapshot()).rejects.toBe(failure);
    expect(snapshotModel.finalizeAccountObservation).toHaveBeenCalledTimes(1);
  });

  test("finalization rejection propagates", async () => {
    const { service } = createHarness({
      finalize: async () => ({
        status: "rejected",
        reason: "observation_already_finalized",
        observationId: "observation-1",
      }),
    });
    await expect(service.collectAccountSnapshot()).rejects.toMatchObject({
      reason: "observation_already_finalized",
    });
  });

  test("two concurrent calls use independent IDs and outcomes", async () => {
    const firstFetch = deferred();
    const secondFetch = deferred();
    let fetchIndex = 0;
    const harness = createHarness({
      timestamps: [1000, 1010, 1020, 2000, 2010, 2020],
      fetch: () => (fetchIndex++ === 0 ? firstFetch.promise : secondFetch.promise),
    });

    const first = harness.service.collectAccountSnapshot();
    const second = harness.service.collectAccountSnapshot();
    secondFetch.resolve(validResponse({ total_searches_left: 50 }));
    firstFetch.resolve(validResponse({ total_searches_left: 100 }));

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.event.totalSearchesLeft).toBe(100);
    expect(secondResult.event.totalSearchesLeft).toBe(50);
    expect(harness.snapshotModel.startAccountObservation.mock.calls.map(([input]) =>
      [input.eventId, input.observationId],
    )).toEqual([
      ["event-1", "observation-1"],
      ["event-2", "observation-2"],
    ]);
  });

  test("model overlap rejection propagates", async () => {
    const { service } = createHarness({
      start: async () => ({
        status: "rejected",
        reason: "observation_exists",
        observationId: "observation-1",
      }),
    });
    await expect(service.collectAccountSnapshot()).rejects.toMatchObject({
      reason: "observation_exists",
    });
  });

  test("rejects clock rollback between request and response", async () => {
    const { service, snapshotModel } = createHarness({
      timestamps: [2000, 1000, 1001],
    });
    await expect(service.collectAccountSnapshot()).rejects.toThrow(
      "responseReceivedAtMs must not precede requestStartedAtMs",
    );
    expect(snapshotModel.finalizeAccountObservation).not.toHaveBeenCalled();
  });

  test("rejects clock rollback between response and completion", async () => {
    const { service, snapshotModel } = createHarness({
      timestamps: [1000, 1010, 1009],
    });
    await expect(service.collectAccountSnapshot()).rejects.toThrow(
      "completedAtMs must not precede responseReceivedAtMs",
    );
    expect(snapshotModel.finalizeAccountObservation).not.toHaveBeenCalled();
  });

  test("finalizes a failed observation when completion time precedes request start", async () => {
    const { service, accountClient, snapshotModel } = createHarness({
      timestamps: [2000, 1999],
      fetch: async () => { throw typedError("http_error"); },
    });

    const result = await service.collectAccountSnapshot();

    expect(snapshotModel.startAccountObservation).toHaveBeenCalledWith({
      eventId: "event-1",
      observationId: "observation-1",
      accountScope: "test-account",
      requestStartedAtMs: 2000,
    });
    expect(accountClient.fetchAccount).toHaveBeenCalledTimes(1);
    expect(snapshotModel.finalizeAccountObservation).toHaveBeenCalledTimes(1);
    expect(snapshotModel.finalizeAccountObservation).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "event-1",
        observationId: "observation-1",
        accountScope: "test-account",
        requestStartedAtMs: 2000,
        status: "failed",
        responseReceivedAtMs: null,
        completedAtMs: 1999,
        errorClass: "http_error",
      }),
    );
    expect(result).toEqual({
      status: "failed",
      errorClass: "http_error",
      event: expect.objectContaining({
        status: "failed",
        responseReceivedAtMs: null,
        completedAtMs: 1999,
        errorClass: "http_error",
      }),
    });
  });

  test("failed collections do not persist provider metrics", async () => {
    const { service, snapshotModel } = createHarness({
      fetch: async () => { throw typedError("http_error"); },
    });
    await service.collectAccountSnapshot();
    const terminal = snapshotModel.finalizeAccountObservation.mock.calls[0][0];
    expect(terminal).not.toHaveProperty("totalSearchesLeft");
    expect(terminal).not.toHaveProperty("thisMonthUsage");
  });
});
