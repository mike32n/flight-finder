const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const sqlite3 = require("sqlite3").verbose();
const axios = require("axios");
const ledger = require("../../db/ledgerConnection");
const initializeSerpApiUsage = require("../../db/initializeSerpApiUsage");
const model = require("../../models/serpApiAccountSnapshotModel");

const startDefaults = {
  eventId: "snapshot-start-1",
  observationId: "observation-1",
  accountScope: "test-account",
  requestStartedAtMs: 1000,
};
const terminalErrorClasses = {
  incomplete: "incomplete_response",
  malformed: "malformed_response",
  failed: "http_error",
};

function startInput(overrides = {}) {
  return { ...startDefaults, ...overrides };
}

function terminalInput(status = "complete", overrides = {}) {
  const input = {
    eventId: "snapshot-terminal-1",
    observationId: startDefaults.observationId,
    accountScope: startDefaults.accountScope,
    requestStartedAtMs: startDefaults.requestStartedAtMs,
    status,
    responseReceivedAtMs: 1010,
    completedAtMs: 1020,
    errorClass: status === "complete" ? null : terminalErrorClasses[status],
    ...(status === "complete"
      ? { totalSearchesLeft: 1200, thisMonthUsage: 300 }
      : {}),
    ...overrides,
  };
  return input;
}

function insertSnapshotEvent(sql, {
  eventId,
  observationId,
  accountScope = "test-account",
  status = "in_progress",
  requestStartedAtMs = 1000,
  responseReceivedAtMs = null,
  completedAtMs = null,
  totalSearchesLeft = null,
  thisMonthUsage = null,
} = {}) {
  return sql.run(
    `INSERT INTO serpapi_account_snapshots (
      event_id, observation_id, account_scope, status, request_started_at_ms,
      response_received_at_ms, completed_at_ms, account_id, plan_searches_left,
      total_searches_left, this_month_usage, this_hour_searches, last_hour_searches,
      account_rate_limit_per_hour, plan_renewal_date, error_class
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, ?)`,
    [
      eventId,
      observationId,
      accountScope,
      status,
      requestStartedAtMs,
      responseReceivedAtMs,
      completedAtMs,
      totalSearchesLeft,
      thisMonthUsage,
      status === "complete" || status === "in_progress"
        ? null
        : terminalErrorClasses[status],
    ],
  );
}

function deferred() {
  let resolve;
  const promise = new Promise((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function expectEvent(row, overrides = {}) {
  return expect(row).toMatchObject({
    sequence: expect.any(Number),
    eventId: expect.any(String),
    observationId: startDefaults.observationId,
    accountScope: startDefaults.accountScope,
    status: "complete",
    requestStartedAtMs: 1000,
    responseReceivedAtMs: 1010,
    completedAtMs: 1020,
    accountId: null,
    planSearchesLeft: null,
    totalSearchesLeft: 1200,
    thisMonthUsage: 300,
    thisHourSearches: null,
    lastHourSearches: null,
    accountRateLimitPerHour: null,
    planRenewalDate: null,
    errorClass: null,
    ...overrides,
  });
}

function independentClient() {
  let client;
  jest.isolateModules(() => {
    client = {
      ledger: require("../../db/ledgerConnection"),
      model: require("../../models/serpApiAccountSnapshotModel"),
    };
  });
  return client;
}

describe("SerpAPI account snapshot model", () => {
  let directory;
  let originalPath;
  let independent;

  async function read(sql, parameters = []) {
    return ledger.runLedgerTransaction((transaction) =>
      transaction.all(sql, parameters),
    );
  }

  async function start(overrides = {}) {
    return model.startAccountObservation(startInput(overrides));
  }

  async function finalize(status = "complete", overrides = {}) {
    return model.finalizeAccountObservation(terminalInput(status, overrides));
  }

  async function startSeries(count, accountScope = "test-account") {
    await ledger.runLedgerTransaction(async (sql) => {
      for (let index = 1; index <= count; index += 1) {
        await insertSnapshotEvent(sql, {
          eventId: `${accountScope}-history-event-${index}`,
          observationId: `${accountScope}-history-observation-${index}`,
          accountScope,
          requestStartedAtMs: index,
        });
      }
    });
  }

  async function createIndependentModels() {
    independent = [];
    for (let index = 0; index < 2; index += 1) {
      const client = independentClient();
      independent.push(client);
      await client.ledger.initLedgerDb();
    }
    return [model, ...independent.map(({ model: clientModel }) => clientModel)];
  }

  beforeEach(async () => {
    independent = undefined;
    originalPath = process.env.DB_PATH;
    directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "flight-finder-account-snapshot-model-"),
    );
    process.env.DB_PATH = path.join(directory, "ledger.sqlite");
    await ledger.initLedgerDb();
    await initializeSerpApiUsage();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    try {
      const closeResults = await Promise.allSettled([
        ledger.closeLedgerDb(),
        ...(independent || []).map(({ ledger: connection }) =>
          connection.closeLedgerDb(),
        ),
      ]);
      const closeFailure = closeResults.find((result) => result.status === "rejected");
      if (closeFailure) throw closeFailure.reason;
    } finally {
      if (originalPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalPath;
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test("inserts a start event and returns its correlation token", async () => {
    await expect(start()).resolves.toEqual({
      status: "started",
      eventId: startDefaults.eventId,
      observationId: startDefaults.observationId,
      accountScope: startDefaults.accountScope,
      requestStartedAtMs: startDefaults.requestStartedAtMs,
    });
    expect(await read("SELECT * FROM serpapi_account_snapshots")).toEqual([
      expect.objectContaining({
        event_id: startDefaults.eventId,
        observation_id: startDefaults.observationId,
        account_scope: startDefaults.accountScope,
        status: "in_progress",
        request_started_at_ms: 1000,
        response_received_at_ms: null,
        completed_at_ms: null,
        account_id: null,
        error_class: null,
      }),
    ]);
  });

  test("serializes concurrent finalizers on independent connections without callback retry", async () => {
    await start();
    const [firstStart] = await read(
      "SELECT * FROM serpapi_account_snapshots WHERE event_id = ?",
      [startDefaults.eventId],
    );
    await createIndependentModels();
    const contenders = independent;
    const originalGet = sqlite3.Database.prototype.get;
    let startLookups = 0;
    const lookupSpy = jest.spyOn(sqlite3.Database.prototype, "get")
      .mockImplementation(function (statement, parameters, callback) {
        if (
          typeof statement === "string" &&
          statement.includes("status = 'in_progress'")
        ) {
          startLookups += 1;
        }
        return originalGet.call(this, statement, parameters, callback);
      });
    const release = deferred();
    const ready = deferred();
    let readyCount = 0;

    try {
      const attempts = contenders.map((client, index) => (async () => {
        readyCount += 1;
        if (readyCount === contenders.length) ready.resolve();
        await release.promise;
        return client.model.finalizeAccountObservation(terminalInput("complete", {
          eventId: `snapshot-concurrent-terminal-${index + 1}`,
        }));
      })());
      await ready.promise;
      release.resolve();
      const results = await Promise.all(attempts);

      expect(results.filter((result) => result.status === "recorded")).toHaveLength(1);
      expect(results.filter((result) =>
        result.status === "rejected" &&
        result.reason === "observation_already_finalized",
      )).toHaveLength(1);
      expect(startLookups).toBe(2);
    } finally {
      lookupSpy.mockRestore();
    }

    const [startAfter] = await read(
      "SELECT * FROM serpapi_account_snapshots WHERE event_id = ?",
      [startDefaults.eventId],
    );
    expect(startAfter).toEqual(firstStart);
    expect(await read(
      `SELECT COUNT(*) AS count FROM serpapi_account_snapshots
       WHERE observation_id = ? AND status IN ('complete', 'incomplete', 'malformed', 'failed')`,
      [startDefaults.observationId],
    )).toEqual([{ count: 1 }]);
  });

  test.each(["eventId", "observationId", "accountScope"].flatMap((name) =>
    ["", " \t\n\v\f\r ", 42, null, undefined].map((value) => [name, value]),
  ))("rejects invalid start identifier %s = %p before transaction entry", async (name, value) => {
    await ledger.closeLedgerDb();
    await expect(start({ [name]: value })).rejects.toThrow(TypeError);
  });

  test.each([
    -1,
    1.5,
    "1000",
    true,
    null,
    undefined,
    Number.MAX_SAFE_INTEGER + 1,
    Infinity,
    NaN,
  ])("rejects invalid start timestamp %p before transaction entry", async (value) => {
    await ledger.closeLedgerDb();
    await expect(start({ requestStartedAtMs: value })).rejects.toThrow(TypeError);
  });

  test.each([
    [{ eventId: "snapshot-start-1", observationId: "observation-2" }, "event_id_conflict"],
    [{ eventId: "snapshot-start-2", observationId: "observation-1" }, "observation_exists"],
  ])("rejects duplicate starts without replay: %p", async (overrides, reason) => {
    await start();
    await expect(start(overrides)).resolves.toEqual({
      status: "rejected",
      reason,
      observationId: overrides.observationId,
    });
    expect(await read("SELECT event_id FROM serpapi_account_snapshots"))
      .toEqual([{ event_id: startDefaults.eventId }]);
  });

  test.each(["complete", "incomplete", "malformed", "failed"])(
    "records a valid %s terminal event",
    async (status) => {
      await start();
      const result = await finalize(status);
      expect(result.status).toBe("recorded");
      expect(result.event).toMatchObject({
        eventId: "snapshot-terminal-1",
        observationId: startDefaults.observationId,
        accountScope: startDefaults.accountScope,
        requestStartedAtMs: 1000,
        status,
        responseReceivedAtMs: 1010,
        completedAtMs: 1020,
      });
      expect(await read(
        "SELECT status FROM serpapi_account_snapshots ORDER BY sequence",
      )).toEqual([{ status: "in_progress" }, { status }]);
    },
  );

  test("normalizes omitted and explicit-null optional complete fields to SQL NULL", async () => {
    await start();
    const omitted = await finalize();
    expect(omitted.event).toMatchObject({
      accountId: null,
      planSearchesLeft: null,
      thisHourSearches: null,
      lastHourSearches: null,
      accountRateLimitPerHour: null,
      planRenewalDate: null,
    });

    await model.startAccountObservation(startInput({
      eventId: "snapshot-start-2",
      observationId: "observation-2",
    }));
    const explicitNulls = await model.finalizeAccountObservation(terminalInput("complete", {
      eventId: "snapshot-terminal-2",
      observationId: "observation-2",
      accountId: null,
      planSearchesLeft: null,
      thisHourSearches: null,
      lastHourSearches: null,
      accountRateLimitPerHour: null,
      planRenewalDate: null,
    }));
    expect(explicitNulls.event).toMatchObject({
      accountId: null,
      planSearchesLeft: null,
      thisHourSearches: null,
      lastHourSearches: null,
      accountRateLimitPerHour: null,
      planRenewalDate: null,
    });
  });

  test("converts a safe numeric account ID to its decimal string", async () => {
    await start();
    const result = await finalize("complete", {
      accountId: Number.MAX_SAFE_INTEGER,
      planSearchesLeft: 0,
      thisHourSearches: 0,
      lastHourSearches: 0,
      accountRateLimitPerHour: 0,
      planRenewalDate: "2027-04-12T00:00:00Z",
    });
    expect(result.event).toMatchObject({
      accountId: "9007199254740991",
      planSearchesLeft: 0,
      thisHourSearches: 0,
      lastHourSearches: 0,
      accountRateLimitPerHour: 0,
      planRenewalDate: "2027-04-12T00:00:00Z",
    });
  });

  test("preserves a nonblank string account ID", async () => {
    await start();
    await expect(finalize("complete", {
      accountId: "provider-account",
      planRenewalDate: "2027-04-12",
    })).resolves.toMatchObject({
      status: "recorded",
      event: {
        accountId: "provider-account",
        planRenewalDate: "2027-04-12",
      },
    });
  });

  test.each([
    "in_progress",
    "unknown",
    null,
    42,
  ])("rejects invalid terminal status %p", async (status) => {
    await start();
    await expect(finalize(status)).rejects.toThrow(TypeError);
  });

  test.each([
    ["complete", "incomplete_response"],
    ["complete", "http_error"],
    ["incomplete", null],
    ["incomplete", "malformed_response"],
    ["malformed", "incomplete_response"],
    ["failed", "incomplete_response"],
    ["failed", "malformed_response"],
    ["failed", "unknown_error"],
    ["failed", null],
  ])("rejects invalid error class %p/%p", async (status, errorClass) => {
    await start();
    await expect(finalize(status, { errorClass })).rejects.toThrow(TypeError);
  });

  test.each([
    "missing_credentials",
    "http_error",
    "timeout",
    "network_error",
    "unexpected_error",
  ])("accepts failed error class %s", async (errorClass) => {
    await start();
    await expect(finalize("failed", { errorClass }))
      .resolves.toMatchObject({ status: "recorded", event: { errorClass } });
  });

  test.each(["totalSearchesLeft", "thisMonthUsage"])(
    "requires complete metric %s",
    async (name) => {
      await start();
      await expect(finalize("complete", { [name]: null })).rejects.toThrow(TypeError);
      await expect(finalize("complete", { [name]: undefined })).rejects.toThrow(TypeError);
      await expect(finalize("complete", {
        [name]: undefined,
        eventId: "snapshot-terminal-undefined",
      })).rejects.toThrow(TypeError);
      expect(await read(
        "SELECT status FROM serpapi_account_snapshots ORDER BY sequence",
      )).toEqual([{ status: "in_progress" }]);
    },
  );

  test.each(
    [
      "planSearchesLeft",
      "totalSearchesLeft",
      "thisMonthUsage",
      "thisHourSearches",
      "lastHourSearches",
      "accountRateLimitPerHour",
    ].flatMap((name) =>
      [-1, 1.5, "12", true, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]
        .map((value) => [name, value]),
    ),
  )("rejects invalid metric %s = %p", async (name, value) => {
    await start();
    await expect(finalize("complete", { [name]: value })).rejects.toThrow(TypeError);
  });

  test("accepts zero and maximum safe integers for timestamps and metrics", async () => {
    await model.startAccountObservation(startInput({ requestStartedAtMs: 0 }));
    const result = await model.finalizeAccountObservation(terminalInput("complete", {
      requestStartedAtMs: 0,
      responseReceivedAtMs: 0,
      completedAtMs: 0,
      totalSearchesLeft: Number.MAX_SAFE_INTEGER,
      thisMonthUsage: Number.MAX_SAFE_INTEGER,
      planSearchesLeft: Number.MAX_SAFE_INTEGER,
      thisHourSearches: Number.MAX_SAFE_INTEGER,
      lastHourSearches: Number.MAX_SAFE_INTEGER,
      accountRateLimitPerHour: Number.MAX_SAFE_INTEGER,
    }));
    expect(result.event).toMatchObject({
      requestStartedAtMs: 0,
      responseReceivedAtMs: 0,
      completedAtMs: 0,
      totalSearchesLeft: Number.MAX_SAFE_INTEGER,
      thisMonthUsage: Number.MAX_SAFE_INTEGER,
    });
  });

  test.each([
    ["requestStartedAtMs", -1],
    ["requestStartedAtMs", 1.5],
    ["requestStartedAtMs", "1000"],
    ["responseReceivedAtMs", "1010"],
    ["responseReceivedAtMs", true],
    ["responseReceivedAtMs", Infinity],
    ["completedAtMs", -1],
    ["completedAtMs", 1.5],
    ["completedAtMs", Number.MAX_SAFE_INTEGER + 1],
  ])("rejects invalid terminal timestamp %s = %p", async (name, value) => {
    await start();
    await expect(finalize("complete", { [name]: value })).rejects.toThrow(TypeError);
  });

  test.each([
    ["complete", null],
    ["incomplete", null],
    ["malformed", null],
    ["failed", undefined],
  ])("rejects missing/invalid response timestamp for %s", async (status, value) => {
    await start();
    await expect(finalize(status, { responseReceivedAtMs: value }))
      .rejects.toThrow(TypeError);
  });

  test("allows failed observations with a null response timestamp", async () => {
    await start();
    await expect(finalize("failed", {
      responseReceivedAtMs: null,
      completedAtMs: 999,
    }))
      .resolves.toMatchObject({
        status: "recorded",
        event: {
          responseReceivedAtMs: null,
          completedAtMs: 999,
          errorClass: "http_error",
        },
      });
  });

  test("rejects a negative completion timestamp when a failed event has no response time", async () => {
    await start();
    await expect(finalize("failed", {
      responseReceivedAtMs: null,
      completedAtMs: -1,
    })).rejects.toThrow(TypeError);
  });

  test.each([
    ["response before request", { responseReceivedAtMs: 999 }],
    ["completion before response", { completedAtMs: 1009 }],
  ])("rejects timestamp ordering violation: %s", async (_description, overrides) => {
    await start();
    await expect(finalize("complete", overrides)).rejects.toThrow(RangeError);
    expect(await read(
      "SELECT status FROM serpapi_account_snapshots ORDER BY sequence",
    )).toEqual([{ status: "in_progress" }]);
  });

  test.each([
    "incomplete",
    "malformed",
  ])("requires a response timestamp for %s", async (status) => {
    await start();
    await expect(finalize(status, { responseReceivedAtMs: null }))
      .rejects.toThrow(TypeError);
  });

  test.each([
    ["incomplete", "totalSearchesLeft"],
    ["incomplete", "thisMonthUsage"],
    ["malformed", "totalSearchesLeft"],
    ["malformed", "thisMonthUsage"],
    ["failed", "totalSearchesLeft"],
    ["failed", "thisMonthUsage"],
  ])("requires %s status to omit required-complete metric %s", async (status, name) => {
    await start();
    await expect(finalize(status, { [name]: 1 })).rejects.toThrow(TypeError);
  });

  test.each([
    ["incomplete", "accountId"],
    ["malformed", "accountId"],
    ["failed", "accountId"],
    ["incomplete", "planRenewalDate"],
    ["malformed", "planRenewalDate"],
    ["failed", "planRenewalDate"],
  ])("rejects non-null %s field %s", async (status, name) => {
    await start();
    await expect(finalize(status, {
      [name]: name === "accountId" ? "provider-account" : "2027-04-12",
    })).rejects.toThrow(TypeError);
  });

  test.each([
    ["incomplete", "planSearchesLeft"],
    ["incomplete", "thisHourSearches"],
    ["incomplete", "lastHourSearches"],
    ["incomplete", "accountRateLimitPerHour"],
    ["malformed", "planSearchesLeft"],
    ["malformed", "thisHourSearches"],
    ["malformed", "lastHourSearches"],
    ["malformed", "accountRateLimitPerHour"],
    ["failed", "planSearchesLeft"],
    ["failed", "thisHourSearches"],
    ["failed", "lastHourSearches"],
    ["failed", "accountRateLimitPerHour"],
  ])("rejects non-null %s metric %s", async (status, name) => {
    await start();
    await expect(finalize(status, { [name]: 0 })).rejects.toThrow(TypeError);
  });

  test.each([
    ["accountId", undefined],
    ["planSearchesLeft", undefined],
    ["thisHourSearches", undefined],
    ["planRenewalDate", undefined],
  ])("rejects explicitly undefined optional field %s", async (name, value) => {
    await start();
    await expect(finalize("complete", { [name]: value })).rejects.toThrow(TypeError);
  });

  test.each([
    {},
    [],
    "",
    true,
    Number.MAX_SAFE_INTEGER + 1,
    -1,
    1.5,
  ])("rejects invalid account ID %p", async (accountId) => {
    await start();
    await expect(finalize("complete", { accountId })).rejects.toThrow(TypeError);
  });

  test.each([
    "",
    " \t ",
    42.5,
    -1,
    Number.MAX_SAFE_INTEGER + 1,
    true,
    {},
    "2027-02-29",
    "2027-04-12T00:00:00",
    "April 12, 2027",
  ])("rejects invalid plan renewal date %p", async (planRenewalDate) => {
    await start();
    await expect(finalize("complete", { planRenewalDate })).rejects.toThrow(TypeError);
  });

  test.each(["accountId", "planRenewalDate", "planSearchesLeft"])(
    "rejects explicit undefined optional field %s",
    async (name) => {
      await start();
      await expect(finalize("complete", { [name]: undefined })).rejects.toThrow(TypeError);
    },
  );

  test.each([
    { api_key: "do-not-persist" },
    { response: { data: "raw-provider-response" } },
    { headers: { authorization: "secret" } },
    { axiosError: new Error("provider details") },
  ])("rejects unexpected finalization properties: %p", async (extra) => {
    await start();
    await expect(model.finalizeAccountObservation({
      ...terminalInput(),
      ...extra,
    })).rejects.toThrow(TypeError);
    expect(await read(
      "SELECT status FROM serpapi_account_snapshots ORDER BY sequence",
    )).toEqual([{ status: "in_progress" }]);
  });

  test("rejects unexpected start properties", async () => {
    await expect(model.startAccountObservation({
      ...startInput(),
      api_key: "do-not-persist",
    })).rejects.toThrow(TypeError);
    expect(await read("SELECT * FROM serpapi_account_snapshots")).toEqual([]);
  });

  test.each([
    [{ observationId: "missing-observation" }, "observation_start_missing"],
    [{ accountScope: "different-account" }, "observation_identity_mismatch"],
    [{ requestStartedAtMs: 1001 }, "observation_identity_mismatch"],
  ])("rejects missing or mismatched start correlation: %p", async (overrides, reason) => {
    await start();
    await expect(finalize("complete", overrides)).resolves.toEqual({
      status: "rejected",
      reason,
      observationId: overrides.observationId || startDefaults.observationId,
    });
    expect(await read(
      "SELECT status FROM serpapi_account_snapshots ORDER BY sequence",
    )).toEqual([{ status: "in_progress" }]);
  });

  test("rejects a second terminal event without treating it as replay", async () => {
    await start();
    await finalize();
    await expect(finalize("failed", {
      eventId: "snapshot-terminal-2",
      errorClass: "timeout",
    })).resolves.toEqual({
      status: "rejected",
      reason: "observation_already_finalized",
      observationId: startDefaults.observationId,
    });
    expect(await read(
      "SELECT event_id, status FROM serpapi_account_snapshots ORDER BY sequence",
    )).toEqual([
      { event_id: startDefaults.eventId, status: "in_progress" },
      { event_id: "snapshot-terminal-1", status: "complete" },
    ]);
  });

  test("rejects duplicate terminal event IDs across observations", async () => {
    await start();
    await finalize();
    await model.startAccountObservation(startInput({
      eventId: "snapshot-start-2",
      observationId: "observation-2",
    }));
    await expect(model.finalizeAccountObservation(terminalInput("complete", {
      observationId: "observation-2",
      eventId: "snapshot-terminal-1",
    })).then((result) => {
      if (result.status === "recorded") {
        throw new Error("Duplicate event ID was unexpectedly accepted.");
      }
      return result;
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test("retrieves only the latest complete event, breaking response-time ties by sequence", async () => {
    await start();
    await finalize("complete", {
      responseReceivedAtMs: 1010,
      completedAtMs: 1020,
    });
    await model.startAccountObservation(startInput({
      eventId: "snapshot-start-2",
      observationId: "observation-2",
    }));
    await model.finalizeAccountObservation(terminalInput("complete", {
      eventId: "snapshot-terminal-2",
      observationId: "observation-2",
      responseReceivedAtMs: 1010,
      completedAtMs: 1030,
      totalSearchesLeft: 999,
    }));
    await model.startAccountObservation(startInput({
      eventId: "snapshot-start-3",
      observationId: "observation-3",
    }));
    await model.finalizeAccountObservation(terminalInput("failed", {
      eventId: "snapshot-terminal-3",
      observationId: "observation-3",
    }));

    const latest = await model.getLatestCompleteAccountSnapshot("test-account");
    expectEvent(latest, {
      sequence: 4,
      eventId: "snapshot-terminal-2",
      observationId: "observation-2",
      totalSearchesLeft: 999,
      completedAtMs: 1030,
    });
    expect(await model.getLatestCompleteAccountSnapshot("other-account")).toBeNull();
  });

  test("returns null when the scope has no complete event", async () => {
    await start();
    expect(await model.getLatestCompleteAccountSnapshot("test-account")).toBeNull();
  });

  test("isolates latest-complete lookup by account scope", async () => {
    await start();
    await finalize();
    await model.startAccountObservation(startInput({
      eventId: "other-account-start",
      observationId: "other-account-observation",
      accountScope: "other-account",
    }));
    await model.finalizeAccountObservation(terminalInput("complete", {
      eventId: "other-account-terminal",
      observationId: "other-account-observation",
      accountScope: "other-account",
      totalSearchesLeft: 1,
    }));
    expect((await model.getLatestCompleteAccountSnapshot("test-account")).totalSearchesLeft)
      .toBe(1200);
    expect((await model.getLatestCompleteAccountSnapshot("other-account")).totalSearchesLeft)
      .toBe(1);
  });

  test("validates account scope before querying", async () => {
    await ledger.closeLedgerDb();
    await expect(model.getLatestCompleteAccountSnapshot(" \t\r\n\v\f "))
      .rejects.toThrow(TypeError);
    await expect(model.listAccountSnapshotEvents(" \t\r\n\v\f "))
      .rejects.toThrow(TypeError);
  });

  test("lists history with a default limit of 50 in descending sequence order", async () => {
    await startSeries(55);
    const rows = await model.listAccountSnapshotEvents("test-account");
    expect(rows).toHaveLength(50);
    expect(rows.map(({ sequence }) => sequence)).toEqual(
      Array.from({ length: 50 }, (_, index) => 55 - index),
    );
    expect(rows.every(({ status }) => status === "in_progress")).toBe(true);
  });

  test("supports a maximum history limit of 100", async () => {
    await startSeries(105);
    const rows = await model.listAccountSnapshotEvents("test-account", { limit: 100 });
    expect(rows).toHaveLength(100);
    expect(rows[0].sequence).toBe(105);
    expect(rows[99].sequence).toBe(6);
  });

  test("uses an exclusive beforeSequence cursor and isolates history by scope", async () => {
    await startSeries(5);
    await startSeries(2, "other-account");
    const rows = await model.listAccountSnapshotEvents("test-account", {
      limit: 2,
      beforeSequence: 4,
    });
    expect(rows.map(({ sequence }) => sequence)).toEqual([3, 2]);
    expect(rows.every(({ accountScope }) => accountScope === "test-account")).toBe(true);
  });

  test.each([
    [{ limit: 0 }],
    [{ limit: 101 }],
    [{ limit: 1.5 }],
    [{ limit: "10" }],
    [{ limit: true }],
    [{ limit: null }],
    [{ limit: undefined }],
    [{ beforeSequence: 0 }],
    [{ beforeSequence: -1 }],
    [{ beforeSequence: 1.5 }],
    [{ beforeSequence: "10" }],
    [{ beforeSequence: true }],
    [{ beforeSequence: Number.MAX_SAFE_INTEGER + 1 }],
    [{ beforeSequence: null }],
    [{ beforeSequence: undefined }],
    [{ unexpected: 1 }],
    [null],
    [[]],
  ])("rejects invalid history options %p before transaction entry", async (options) => {
    await ledger.closeLedgerDb();
    await expect(model.listAccountSnapshotEvents("test-account", options))
      .rejects.toThrow(TypeError);
  });

  test("does not make Account API or other HTTP requests", async () => {
    const request = jest.spyOn(axios, "get");
    await start();
    await finalize();
    await model.getLatestCompleteAccountSnapshot("test-account");
    await model.listAccountSnapshotEvents("test-account");
    expect(request).not.toHaveBeenCalled();
  });

  test.each(["start", "finalize"])(
    "propagates %s insert failure and rolls back without retry",
    async (operation) => {
      if (operation === "finalize") await start();
      const originalRun = sqlite3.Database.prototype.run;
      const failure = Object.assign(new Error("Injected snapshot write failure"), {
        code: "SQLITE_IOERR",
      });
      let inserts = 0;
      const spy = jest.spyOn(sqlite3.Database.prototype, "run")
        .mockImplementation(function (statement, parameters, finish) {
          if (statement.includes("INSERT INTO serpapi_account_snapshots")) {
            inserts += 1;
            return originalRun.call(this, statement, parameters, function (error) {
              finish.call(this, error || failure);
            });
          }
          return originalRun.call(this, statement, parameters, finish);
        });

      try {
        const pending = operation === "start" ? start() : finalize();
        await expect(pending).rejects.toBe(failure);
        expect(inserts).toBe(1);
      } finally {
        spy.mockRestore();
      }

      const events = await read(
        "SELECT status FROM serpapi_account_snapshots ORDER BY sequence",
      );
      expect(events).toEqual(operation === "start" ? [] : [{ status: "in_progress" }]);
    },
  );

  test("propagates ledger contention without entering the callback or retrying", async () => {
    const originalRun = sqlite3.Database.prototype.run;
    const failure = Object.assign(new Error("Injected write contention"), {
      code: "SQLITE_BUSY",
    });
    let begins = 0;
    let inserts = 0;
    const spy = jest.spyOn(sqlite3.Database.prototype, "run")
      .mockImplementation(function (statement, parameters, finish) {
        if (statement === "BEGIN IMMEDIATE") {
          begins += 1;
          finish.call(this, failure);
          return this;
        }
        if (statement.includes("INSERT INTO serpapi_account_snapshots")) inserts += 1;
        return originalRun.call(this, statement, parameters, finish);
      });

    try {
      await expect(start()).rejects.toMatchObject({
        code: "SQLITE_BUSY",
        category: "contention",
        cause: failure,
      });
      expect(begins).toBe(1);
      expect(inserts).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(await read("SELECT * FROM serpapi_account_snapshots")).toEqual([]);
  });

  test("does not retry after an unsuccessful COMMIT acknowledgement", async () => {
    await start();
    const originalRun = sqlite3.Database.prototype.run;
    const failure = Object.assign(new Error("Injected commit contention"), {
      code: "SQLITE_BUSY",
    });
    let inserts = 0;
    let commits = 0;
    const spy = jest.spyOn(sqlite3.Database.prototype, "run")
      .mockImplementation(function (statement, parameters, finish) {
        if (statement.includes("INSERT INTO serpapi_account_snapshots")) inserts += 1;
        if (statement === "COMMIT") {
          commits += 1;
          finish.call(this, failure);
          return this;
        }
        return originalRun.call(this, statement, parameters, finish);
      });

    try {
      await expect(finalize()).rejects.toMatchObject({
        code: "SQLITE_BUSY",
        category: "contention",
        cause: failure,
      });
      expect(inserts).toBe(1);
      expect(commits).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});
