const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const sqlite3 = require("sqlite3").verbose();
const { getDb, closeDb } = require("../../db");
const ledger = require("../../db/ledgerConnection");
const initializeSerpApiUsage = require("../../db/initializeSerpApiUsage");
const model = require("../../models/serpApiUsageModel");

const identity = {
  periodId: "period-1",
  accountScope: "test-account",
  providerPeriodKey: "explicit-cycle",
};
const reservation = {
  ...identity,
  operationId: "operation-1",
  requestFingerprint: "shared-fingerprint",
  reservationTtlSeconds: 60,
};
const timeSql = "SELECT CAST(strftime('%s', 'now') AS INTEGER) AS now";

function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

async function expectStarted(started, operation) {
  await expect(Promise.race([
    started.promise.then(() => "started"),
    operation.then(() => "completed without starting", () => "failed without starting"),
  ])).resolves.toBe("started");
}

function independentClient() {
  let client;
  jest.isolateModules(() => {
    client = {
      ledger: require("../../db/ledgerConnection"),
      model: require("../../models/serpApiUsageModel"),
    };
  });
  return client;
}

describe("SerpAPI usage model", () => {
  let directory;
  let originalPath;
  let application;
  let independent;

  function applicationRun(sql, parameters = []) {
    return new Promise((resolve, reject) => {
      application.run(sql, parameters, (error) => {
        if (error) return reject(error);
        resolve();
      });
    });
  }

  function applicationRead(sql) {
    return new Promise((resolve, reject) => {
      application.all(sql, (error, rows) => {
        if (error) return reject(error);
        resolve(rows);
      });
    });
  }

  function read(sql, parameters = []) {
    return ledger.runLedgerTransaction((transaction) => transaction.all(sql, parameters));
  }

  async function create(overrides = {}) {
    const result = await model.createOpenUsagePeriod({ ...identity, ...overrides });
    expect(result.status).toBe("created");
    return result;
  }

  function reserve(overrides = {}) {
    return model.reserveCredit({ ...reservation, ...overrides });
  }

  async function seedOperations(count, overrides = {}) {
    await ledger.runLedgerTransaction(async (sql) => {
      for (let index = 0; index < count; index += 1) {
        const row = {
          id: `seed-${index}`,
          period_id: identity.periodId,
          request_fingerprint: "shared-fingerprint",
          state: "billable",
          reserved_at: 100,
          reservation_expires_at: 200,
          dispatch_authorized_at: 101,
          resolved_at: 102,
          provider_search_id: "shared-provider-search",
          provider_status: null,
          outcome_classification: "test-evidence",
          ...overrides,
        };
        await sql.run(
          `INSERT INTO serpapi_usage_operations (${Object.keys(row).join(", ")})
           VALUES (${Object.keys(row).map(() => "?").join(", ")})`,
          Object.values(row),
        );
      }
    });
  }

  async function clients() {
    for (let index = 0; index < 2; index += 1) {
      const client = independentClient();
      independent.push(client);
      await client.ledger.initLedgerDb();
    }
    return [model, ...independent.map((client) => client.model)];
  }

  beforeEach(async () => {
    independent = [];
    originalPath = process.env.DB_PATH;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "flight-finder-usage-model-"));
    process.env.DB_PATH = path.join(directory, "database.sqlite");
    application = getDb();
    await applicationRun("CREATE TABLE application_entries (value TEXT NOT NULL)");
    await applicationRun("INSERT INTO application_entries VALUES (?)", ["preserved"]);
    await ledger.initLedgerDb();
    await initializeSerpApiUsage();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    try {
      await Promise.all([
        ledger.closeLedgerDb(),
        ...independent.map((client) => client.ledger.closeLedgerDb()),
      ]);
      await closeDb();
    } finally {
      if (originalPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalPath;
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test("creates only an explicit open period with a 200-credit budget and SQLite seconds", async () => {
    const [before] = await read(timeSql);
    jest.spyOn(Date, "now").mockReturnValue(0);
    const result = await create();
    const [after] = await read(timeSql);
    expect(result.period).toEqual({
      ...identity,
      applicationBudget: 200,
      state: "open",
      createdAt: expect.any(Number),
      providerPeriodStartAt: null,
      providerPeriodEndAt: null,
    });
    expect(result.period.createdAt).toBeGreaterThanOrEqual(before.now);
    expect(result.period.createdAt).toBeLessThanOrEqual(after.now);
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([{
      id: identity.periodId,
      account_scope: identity.accountScope,
      provider_period_key: identity.providerPeriodKey,
      application_budget: 200,
      state: "open",
      created_at: result.period.createdAt,
      provider_period_start_at: null,
      provider_period_end_at: null,
    }]);
  });

  test("returns an exact existing open period without modifying it", async () => {
    const boundaries = { providerPeriodStartAt: 100, providerPeriodEndAt: 200 };
    const first = await create(boundaries);
    const before = await read("SELECT * FROM serpapi_usage_periods");
    await expect(model.createOpenUsagePeriod({ ...identity, ...boundaries }))
      .resolves.toEqual({ ...first, status: "existing" });
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual(before);
  });

  test.each([
    { accountScope: "different-account" },
    { providerPeriodKey: "different-cycle" },
    { providerPeriodStartAt: 100 },
    { providerPeriodEndAt: 200 },
  ])("rejects a conflicting local period identity or boundaries: %p", async (overrides) => {
    await create();
    const before = await read("SELECT * FROM serpapi_usage_periods");
    await expect(model.createOpenUsagePeriod({ ...identity, ...overrides }))
      .resolves.toEqual({ status: "rejected", reason: "period_conflict" });
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual(before);
  });

  test("rejects an existing period with a different budget rather than updating it", async () => {
    await create();
    await ledger.runLedgerTransaction((sql) =>
      sql.run("UPDATE serpapi_usage_periods SET application_budget = ? WHERE id = ?", [199, identity.periodId]),
    );
    await expect(model.createOpenUsagePeriod(identity))
      .resolves.toEqual({ status: "rejected", reason: "period_conflict" });
    expect(await read("SELECT application_budget FROM serpapi_usage_periods"))
      .toEqual([{ application_budget: 199 }]);
  });

  test.each(["period-1", "different-local-id"])("never reopens a closed cycle using %s", async (periodId) => {
    await create();
    await ledger.runLedgerTransaction((sql) =>
      sql.run("UPDATE serpapi_usage_periods SET state = ? WHERE id = ?", ["closed", identity.periodId]),
    );
    await expect(model.createOpenUsagePeriod({ ...identity, periodId }))
      .resolves.toEqual({ status: "rejected", reason: "period_closed" });
    expect(await read("SELECT id, state FROM serpapi_usage_periods"))
      .toEqual([{ id: identity.periodId, state: "closed" }]);
  });

  test("rejects the same open cycle under another local ID", async () => {
    await create();
    await expect(model.createOpenUsagePeriod({ ...identity, periodId: "another-id" }))
      .resolves.toEqual({ status: "rejected", reason: "period_conflict" });
    expect(await read("SELECT id FROM serpapi_usage_periods")).toHaveLength(1);
  });

  test("does not replace another open period for the account", async () => {
    await create();
    await expect(model.createOpenUsagePeriod({
      ...identity, periodId: "next-period", providerPeriodKey: "next-cycle",
    })).resolves.toEqual({ status: "rejected", reason: "open_period_conflict" });
    expect(await read("SELECT id, state FROM serpapi_usage_periods"))
      .toEqual([{ id: identity.periodId, state: "open" }]);
  });

  test.each([
    { providerPeriodStartAt: 100 },
    { providerPeriodEndAt: 200 },
    { providerPeriodStartAt: 100, providerPeriodEndAt: 200 },
    { providerPeriodStartAt: Number.MIN_SAFE_INTEGER, providerPeriodEndAt: Number.MAX_SAFE_INTEGER },
  ])("preserves explicitly supplied valid boundaries: %p", async (boundaries) => {
    const result = await create(boundaries);
    expect(result.period.providerPeriodStartAt).toBe(boundaries.providerPeriodStartAt ?? null);
    expect(result.period.providerPeriodEndAt).toBe(boundaries.providerPeriodEndAt ?? null);
  });

  test.each(["providerPeriodStartAt", "providerPeriodEndAt"].flatMap((name) =>
    [1.5, "100", Number.MAX_SAFE_INTEGER + 1, Infinity, NaN].map((value) => [name, value]),
  ))("rejects invalid boundary %s = %p before entering a transaction", async (name, value) => {
    await ledger.closeLedgerDb();
    await expect(model.createOpenUsagePeriod({ ...identity, [name]: value })).rejects.toThrow(TypeError);
  });

  test.each([100, 99])("rejects end %i at start 100", async (end) => {
    await expect(model.createOpenUsagePeriod({
      ...identity, providerPeriodStartAt: 100, providerPeriodEndAt: end,
    })).rejects.toThrow(RangeError);
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([]);
  });

  test.each(["periodId", "accountScope", "providerPeriodKey"].flatMap((name) =>
    ["", " \t\r\n\v\f ", "\t", "\n", 42].map((value) => [name, value]),
  ))("rejects invalid provisioning identifier %s = %p before a transaction", async (name, value) => {
    await ledger.closeLedgerDb();
    await expect(model.createOpenUsagePeriod({ ...identity, [name]: value })).rejects.toThrow(TypeError);
  });

  test.each(["periodId", "accountScope", "providerPeriodKey"].flatMap((name) =>
    [undefined, null].map((value) => [name, value]),
  ))("fails closed without explicit identity %s = %p", async (name, value) => {
    await expect(model.createOpenUsagePeriod({ ...identity, [name]: value }))
      .resolves.toEqual({ status: "rejected", reason: "period_identity_unavailable" });
    await expect(reserve({ [name]: value }))
      .resolves.toEqual({ status: "rejected", reason: "period_identity_unavailable" });
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([]);
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
  });

  test("does not create or substitute a missing period during reservation", async () => {
    await expect(reserve()).resolves.toEqual({ status: "rejected", reason: "period_missing" });
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([]);
    await create();
    await expect(reserve({ periodId: "missing" }))
      .resolves.toEqual({ status: "rejected", reason: "period_missing" });
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
  });

  test("reserves one credit with null lifecycle fields, using SQLite time", async () => {
    await create();
    const [before] = await read(timeSql);
    const result = await reserve();
    const [after] = await read(timeSql);
    expect(result).toEqual({
      status: "reserved", operationId: reservation.operationId, periodId: identity.periodId,
      reservedAt: expect.any(Number), reservationExpiresAt: expect.any(Number),
      exposure: 1, remainingCapacity: 199,
    });
    expect(result.reservedAt).toBeGreaterThanOrEqual(before.now);
    expect(result.reservedAt).toBeLessThanOrEqual(after.now);
    expect(result.reservationExpiresAt).toBe(result.reservedAt + 60);
    expect(await applicationRead("SELECT * FROM serpapi_usage_operations")).toEqual([{
      id: reservation.operationId,
      period_id: identity.periodId,
      request_fingerprint: reservation.requestFingerprint,
      state: "reserved",
      reserved_at: result.reservedAt,
      reservation_expires_at: result.reservationExpiresAt,
      dispatch_authorized_at: null,
      resolved_at: null,
      provider_search_id: null,
      provider_status: null,
      outcome_classification: null,
    }]);
  });

  test("admits exactly two more reservations at exposure 198", async () => {
    await create();
    await seedOperations(198);
    await expect(reserve()).resolves.toMatchObject({ status: "reserved", exposure: 199, remainingCapacity: 1 });
    await expect(reserve({ operationId: "operation-2" }))
      .resolves.toMatchObject({ status: "reserved", exposure: 200, remainingCapacity: 0 });
    await expect(reserve({ operationId: "operation-3" })).resolves.toEqual({
      status: "rejected", reason: "capacity_exhausted", periodId: identity.periodId,
      applicationBudget: 200, exposure: 200, remainingCapacity: 0,
    });
    expect(await read("SELECT id FROM serpapi_usage_operations")).toHaveLength(200);
  });

  test("uses the stored period budget rather than a separate hard-coded admission counter", async () => {
    await create();
    await ledger.runLedgerTransaction((sql) =>
      sql.run("UPDATE serpapi_usage_periods SET application_budget = ? WHERE id = ?", [1, identity.periodId]),
    );
    await expect(reserve()).resolves.toMatchObject({ status: "reserved", remainingCapacity: 0 });
    await expect(reserve({ operationId: "second" }))
      .resolves.toMatchObject({ status: "rejected", reason: "capacity_exhausted", applicationBudget: 1 });
  });

  test("has exactly one last-credit winner across three independent ledger connections", async () => {
    await create();
    await seedOperations(199);
    const contenders = await clients();
    const start = deferred();
    const pending = contenders.map(async (client, index) => {
      await start.promise;
      return client.reserveCredit({ ...reservation, operationId: `contender-${index}` });
    });
    start.resolve();
    const results = await Promise.all(pending);
    expect(results.filter((result) => result.status === "reserved")).toHaveLength(1);
    expect(results.filter((result) => result.reason === "capacity_exhausted")).toHaveLength(2);
    expect(await read("SELECT id FROM serpapi_usage_operations")).toHaveLength(200);
  });

  test("never oversubscribes under sustained concurrent reservations", async () => {
    await create();
    await seedOperations(190);
    const contenders = await clients();
    const start = deferred();
    const pending = Array.from({ length: 24 }, async (_, index) => {
      await start.promise;
      return contenders[index % contenders.length].reserveCredit({
        ...reservation, operationId: `contender-${index}`,
      });
    });
    start.resolve();
    const results = await Promise.all(pending);
    expect(results.filter((result) => result.status === "reserved")).toHaveLength(10);
    expect(results.filter((result) => result.reason === "capacity_exhausted")).toHaveLength(14);
    expect(await read("SELECT id FROM serpapi_usage_operations")).toHaveLength(200);
  });

  test.each([
    ["reserved", null, null, null, 2],
    ["dispatch_authorized", 101, null, null, 2],
    ["uncertain", 101, null, null, 2],
    ["billable", 101, 102, "confirmed", 2],
    ["released", null, 102, "never-dispatched", 1],
  ])("calculates exposure for %s", async (state, authorized, resolved, classification, exposure) => {
    await create();
    await seedOperations(1, {
      state, dispatch_authorized_at: authorized, resolved_at: resolved,
      outcome_classification: classification,
    });
    await expect(reserve()).resolves.toMatchObject({
      status: "reserved", exposure, remainingCapacity: 200 - exposure,
    });
    expect(await read("SELECT state FROM serpapi_usage_operations WHERE id = ?", ["seed-0"]))
      .toEqual([{ state }]);
  });

  test("counts expired reserved rows without performing cleanup", async () => {
    await create();
    await seedOperations(200, {
      state: "reserved", dispatch_authorized_at: null, resolved_at: null, outcome_classification: null,
    });
    const before = await read("SELECT * FROM serpapi_usage_operations ORDER BY id");
    const [clock] = await read(timeSql);
    expect(clock.now).toBeGreaterThan(200);
    await expect(reserve()).resolves.toMatchObject({
      status: "rejected", reason: "capacity_exhausted", exposure: 200,
    });
    expect(await read("SELECT * FROM serpapi_usage_operations ORDER BY id")).toEqual(before);
  });

  test("isolates periods and permits the same cycle key on different accounts", async () => {
    await create();
    await seedOperations(200);
    const other = { ...identity, periodId: "other-period", accountScope: "other-account" };
    await create(other);
    await expect(reserve(other)).resolves.toMatchObject({
      status: "reserved", periodId: other.periodId, exposure: 1, remainingCapacity: 199,
    });
    expect(await read("SELECT COUNT(*) AS count FROM serpapi_usage_operations WHERE period_id = ?", [identity.periodId]))
      .toEqual([{ count: 200 }]);
  });

  test.each([
    { accountScope: "wrong-account" },
    { providerPeriodKey: "wrong-cycle" },
  ])("rejects mismatched period identity: %p", async (overrides) => {
    await create();
    await expect(reserve(overrides)).resolves.toEqual({ status: "rejected", reason: "period_mismatch" });
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
  });

  test("rejects a closed period without selecting another", async () => {
    await create();
    await ledger.runLedgerTransaction((sql) =>
      sql.run("UPDATE serpapi_usage_periods SET state = ? WHERE id = ?", ["closed", identity.periodId]),
    );
    await create({ periodId: "new-period", providerPeriodKey: "new-cycle" });
    await expect(reserve()).resolves.toEqual({ status: "rejected", reason: "period_closed" });
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
  });

  test.each([
    ["reserved", null, null, null],
    ["dispatch_authorized", 101, null, null],
    ["uncertain", 101, null, null],
    ["billable", 101, 102, "confirmed"],
    ["released", null, 102, "never-dispatched"],
  ])("returns an existing %s operation without changing its expiry or state", async (state, authorized, resolved, classification) => {
    await create();
    await seedOperations(1, {
      id: reservation.operationId, state, dispatch_authorized_at: authorized,
      resolved_at: resolved, outcome_classification: classification,
    });
    const before = await read("SELECT * FROM serpapi_usage_operations");
    await expect(reserve({ reservationTtlSeconds: 100 })).resolves.toEqual({
      status: "rejected", reason: "operation_exists", operationId: reservation.operationId,
      periodId: identity.periodId, state, reservedAt: 100, reservationExpiresAt: 200,
      dispatchAuthorizedAt: authorized, resolvedAt: resolved,
    });
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual(before);
  });

  test("checks duplicate IDs before capacity, without inserting again", async () => {
    await create();
    await seedOperations(199);
    const first = await reserve();
    await expect(reserve()).resolves.toMatchObject({
      status: "rejected", reason: "operation_exists",
      reservedAt: first.reservedAt, reservationExpiresAt: first.reservationExpiresAt,
    });
    expect(await read("SELECT id FROM serpapi_usage_operations")).toHaveLength(200);
  });

  test.each([{ requestFingerprint: "different" }, { reservationTtlSeconds: 61 }])(
    "rejects conflicting immutable reservation inputs: %p",
    async (overrides) => {
      await create();
      await reserve();
      const before = await read("SELECT * FROM serpapi_usage_operations");
      await expect(reserve(overrides)).resolves.toEqual({ status: "rejected", reason: "operation_conflict" });
      expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual(before);
    },
  );

  test("rejects reuse of an operation ID from another explicitly selected period", async () => {
    await create();
    await reserve();
    const other = { ...identity, periodId: "other-period", accountScope: "other-account" };
    await create(other);
    await expect(reserve(other)).resolves.toEqual({ status: "rejected", reason: "operation_conflict" });
    expect(await read("SELECT id FROM serpapi_usage_operations")).toHaveLength(1);
  });

  test("permits repeated fingerprints and provider IDs for distinct attempts", async () => {
    await create();
    await seedOperations(2);
    await expect(reserve()).resolves.toMatchObject({ status: "reserved", exposure: 3 });
    await expect(reserve({ operationId: "second-attempt" })).resolves.toMatchObject({ status: "reserved", exposure: 4 });
    expect(await read("SELECT DISTINCT request_fingerprint FROM serpapi_usage_operations"))
      .toEqual([{ request_fingerprint: reservation.requestFingerprint }]);
    expect(await read("SELECT provider_search_id FROM serpapi_usage_operations WHERE provider_search_id IS NOT NULL"))
      .toEqual([{ provider_search_id: "shared-provider-search" }, { provider_search_id: "shared-provider-search" }]);
  });

  test.each(["operationId", "periodId", "accountScope", "providerPeriodKey", "requestFingerprint"].flatMap((name) =>
    ["", " \t\r\n\v\f ", "\t", "\n", 42].map((value) => [name, value]),
  ))("rejects invalid reservation identifier %s = %p before a transaction", async (name, value) => {
    await ledger.closeLedgerDb();
    await expect(reserve({ [name]: value })).rejects.toThrow(TypeError);
  });

  test.each([undefined, null, 0, -1, 1.5, "60", Number.MAX_SAFE_INTEGER + 1, Infinity, NaN])(
    "rejects invalid TTL %p before a transaction",
    async (reservationTtlSeconds) => {
      await ledger.closeLedgerDb();
      await expect(reserve({ reservationTtlSeconds })).rejects.toThrow(TypeError);
    },
  );

  test("rejects unsafe expiry arithmetic without inserting, then accepts a valid call", async () => {
    await create();
    await expect(reserve({ reservationTtlSeconds: Number.MAX_SAFE_INTEGER })).rejects.toThrow(RangeError);
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
    await expect(reserve()).resolves.toMatchObject({ status: "reserved", exposure: 1 });
  });

  test("retains reservations and exposure after the ledger connection restarts", async () => {
    await create();
    await seedOperations(198);
    const first = await reserve();
    await ledger.closeLedgerDb();
    await ledger.initLedgerDb();
    await expect(reserve()).resolves.toMatchObject({
      status: "rejected", reason: "operation_exists", reservedAt: first.reservedAt,
    });
    await expect(reserve({ operationId: "after-restart" }))
      .resolves.toMatchObject({ status: "reserved", exposure: 200, remainingCapacity: 0 });
    await expect(reserve({ operationId: "over-budget" }))
      .resolves.toMatchObject({ status: "rejected", reason: "capacity_exhausted" });
  });

  test("leaves application connection data unchanged", async () => {
    const before = await applicationRead("SELECT * FROM application_entries");
    await create();
    await reserve();
    expect(await applicationRead("SELECT * FROM application_entries")).toEqual(before);
    await applicationRun("INSERT INTO application_entries VALUES (?)", ["application-write"]);
    expect(await applicationRead("SELECT * FROM application_entries ORDER BY rowid"))
      .toEqual([{ value: "preserved" }, { value: "application-write" }]);
  });

  test("rolls back a failure after the actual insert and preserves the original error", async () => {
    await create();
    const originalRun = sqlite3.Database.prototype.run;
    const failure = Object.assign(new Error("Injected after insert"), { code: "SQLITE_IOERR" });
    let inserts = 0;
    const statements = jest.spyOn(sqlite3.Database.prototype, "run")
      .mockImplementation(function (statement, parameters, finish) {
        if (statement.includes("INSERT INTO serpapi_usage_operations")) {
          inserts += 1;
          return originalRun.call(this, statement, parameters, function (error) {
            finish.call(this, error || failure);
          });
        }
        return originalRun.call(this, statement, parameters, finish);
      });
    await expect(reserve()).rejects.toBe(failure);
    expect(inserts).toBe(1);
    statements.mockRestore();
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
    await expect(reserve()).resolves.toMatchObject({ status: "reserved", exposure: 1 });
  });

  test.each(["SQLITE_BUSY", "SQLITE_LOCKED"])("propagates %s at commit without replaying the reservation", async (code) => {
    await create();
    const originalRun = sqlite3.Database.prototype.run;
    const failure = Object.assign(new Error("Commit contention"), { code });
    let inserts = 0;
    const statements = jest.spyOn(sqlite3.Database.prototype, "run")
      .mockImplementation(function (statement, parameters, finish) {
        if (statement.includes("INSERT INTO serpapi_usage_operations")) inserts += 1;
        if (statement === "COMMIT") {
          finish.call(this, failure);
          return this;
        }
        return originalRun.call(this, statement, parameters, finish);
      });
    await expect(reserve()).rejects.toMatchObject({ code, category: "contention", cause: failure });
    expect(inserts).toBe(1);
    statements.mockRestore();
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
    await expect(reserve()).resolves.toMatchObject({ status: "reserved", exposure: 1 });
  });

  test("waits for the write lock before reading time or reservation state", async () => {
    await create();
    await applicationRun("BEGIN IMMEDIATE");
    const attempted = deferred();
    const originalRun = sqlite3.Database.prototype.run;
    const originalGet = sqlite3.Database.prototype.get;
    let clockReads = 0;
    jest.spyOn(sqlite3.Database.prototype, "get").mockImplementation(function (statement, parameters, finish) {
      if (statement === timeSql) clockReads += 1;
      return originalGet.call(this, statement, parameters, finish);
    });
    jest.spyOn(sqlite3.Database.prototype, "run").mockImplementation(function (statement, parameters, finish) {
      const result = originalRun.call(this, statement, parameters, finish);
      if (statement === "BEGIN IMMEDIATE") attempted.resolve();
      return result;
    });
    const pending = reserve();
    try {
      await expectStarted(attempted, pending);
      expect(clockReads).toBe(0);
    } finally {
      await applicationRun("ROLLBACK");
    }
    await expect(pending).resolves.toMatchObject({ status: "reserved" });
    expect(clockReads).toBe(1);
  });

  test("reports actual bounded lock contention, not capacity exhaustion", async () => {
    await create();
    await applicationRun("BEGIN IMMEDIATE");
    const attempted = deferred();
    const originalRun = sqlite3.Database.prototype.run;
    let begins = 0;
    let inserts = 0;
    jest.spyOn(sqlite3.Database.prototype, "run").mockImplementation(function (statement, parameters, finish) {
      if (statement === "BEGIN IMMEDIATE") {
        begins += 1;
        attempted.resolve();
      }
      if (statement.includes("INSERT INTO serpapi_usage_operations")) inserts += 1;
      return originalRun.call(this, statement, parameters, finish);
    });
    const pending = reserve();
    const rejected = expect(pending).rejects.toMatchObject({
      code: "SQLITE_BUSY", category: "contention",
      cause: expect.objectContaining({ code: "SQLITE_BUSY" }),
    });
    try {
      await expectStarted(attempted, pending);
      await rejected;
      expect(begins).toBe(1);
      expect(inserts).toBe(0);
    } finally {
      await applicationRun("ROLLBACK");
    }
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
    await expect(reserve()).resolves.toMatchObject({ status: "reserved" });
  }, 15000);
});
