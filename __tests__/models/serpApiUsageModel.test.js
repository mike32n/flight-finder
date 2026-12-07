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

  describe("operation lifecycle", () => {
    const operationIdentity = { ...identity, operationId: reservation.operationId };
    const success = {
      classification: "provider_success_results", providerSearchId: "search-1", providerStatus: "Success",
    };
    const ambiguous = {
      classification: "transport_timeout", providerSearchId: "search-1", providerStatus: "Processing",
    };
    const methods = ["authorizeDispatch", "recordProviderOutcome", "releaseUndispatchedReservation"];
    let now;

    beforeEach(async () => {
      now = 1000;
      mockClock();
      await create();
      await reserve();
    });

    function mockClock() {
      const originalGet = sqlite3.Database.prototype.get;
      jest.spyOn(sqlite3.Database.prototype, "get").mockImplementation(function (statement, parameters, finish) {
        if (statement === timeSql) {
          finish.call(this, null, { now });
          return this;
        }
        return originalGet.call(this, statement, parameters, finish);
      });
    }

    async function lifecycleClients() {
      const contenders = await clients();
      // Reloading sqlite3 in an isolated module reinstalls its shared prototype methods.
      mockClock();
      return contenders;
    }

    function authorize(overrides = {}) {
      return model.authorizeDispatch({ ...operationIdentity, ...overrides });
    }

    function record(overrides = {}) {
      return model.recordProviderOutcome({ ...operationIdentity, ...success, ...overrides });
    }

    function release(overrides = {}) {
      return model.releaseUndispatchedReservation({
        ...operationIdentity, reason: "cancelled_before_authorization", ...overrides,
      });
    }

    async function row() {
      const [operation] = await read(
        "SELECT * FROM serpapi_usage_operations WHERE id = ?", [reservation.operationId],
      );
      return operation;
    }

    function immutable(operation) {
      return {
        id: operation.id,
        period_id: operation.period_id,
        request_fingerprint: operation.request_fingerprint,
        reserved_at: operation.reserved_at,
        reservation_expires_at: operation.reservation_expires_at,
      };
    }

    async function prepareMutation(method) {
      if (method === "recordProviderOutcome") await authorize();
      if (method === "authorizeDispatch") return () => authorize();
      if (method === "recordProviderOutcome") return () => record();
      return () => release();
    }

    function inputFor(method, overrides = {}) {
      return {
        ...operationIdentity,
        ...(method === "recordProviderOutcome" ? success : {}),
        ...(method === "releaseUndispatchedReservation" ? { reason: "cancelled_before_authorization" } : {}),
        ...overrides,
      };
    }

    function rejection(reason) {
      return { status: "rejected", reason, dispatchAllowed: false };
    }

    test("commits fresh authorization exactly once without changing reservation inputs", async () => {
      const before = await row();
      now = 1005;
      await expect(authorize()).resolves.toEqual({
        status: "authorized", operationId: reservation.operationId, periodId: identity.periodId,
        dispatchAuthorizedAt: 1005, dispatchAllowed: true,
      });
      const after = await row();
      expect(immutable(after)).toEqual(immutable(before));
      expect(after).toMatchObject({
        state: "dispatch_authorized", dispatch_authorized_at: 1005, resolved_at: null,
        provider_search_id: null, provider_status: null, outcome_classification: null,
      });
      await expect(authorize()).resolves.toEqual(rejection("already_authorized"));
      expect(await row()).toEqual(after);
    });

    test.each([1059, 1060, 1061])("checks reservation expiry at SQLite time %i", async (clock) => {
      now = clock;
      const before = await row();
      if (clock < 1060) {
        await expect(authorize()).resolves.toMatchObject({ status: "authorized", dispatchAllowed: true });
      } else {
        await expect(authorize()).resolves.toEqual(rejection("reservation_expired"));
        expect(await row()).toEqual(before);
      }
    });

    test.each([
      [1000, null, null],
      [1001, null, "period_not_started"],
      [900, 1000, "period_ended"],
      [900, 1001, null],
      [null, 1000, "period_ended"],
      [null, 1001, null],
    ])("enforces start-inclusive/end-exclusive boundaries (%p, %p)", async (start, end, reason) => {
      await ledger.runLedgerTransaction((sql) => sql.run(
        `UPDATE serpapi_usage_periods SET provider_period_start_at = ?, provider_period_end_at = ?
         WHERE id = ?`, [start, end, identity.periodId],
      ));
      if (reason) {
        const before = await row();
        await expect(authorize()).resolves.toEqual(rejection(reason));
        expect(await row()).toEqual(before);
      } else {
        await expect(authorize()).resolves.toMatchObject({ status: "authorized", dispatchAllowed: true });
      }
    });

    test("rejects authorization of a closed period", async () => {
      await ledger.runLedgerTransaction((sql) =>
        sql.run("UPDATE serpapi_usage_periods SET state = ? WHERE id = ?", ["closed", identity.periodId]),
      );
      await expect(authorize()).resolves.toEqual(rejection("period_closed"));
      expect((await row()).state).toBe("reserved");
    });

    test.each(methods)("%s uses consistent period/identity/operation validation precedence", async (method) => {
      const before = await row();
      for (const [overrides, reason] of [
        [{ periodId: "missing", operationId: "missing" }, "period_missing"],
        [{ accountScope: "wrong", operationId: "missing" }, "period_mismatch"],
        [{ providerPeriodKey: "wrong" }, "period_mismatch"],
        [{ operationId: "missing" }, "operation_missing"],
      ]) {
        await expect(model[method](inputFor(method, overrides))).resolves.toEqual(rejection(reason));
      }
      const other = { ...identity, periodId: "other-period", accountScope: "other-account" };
      await create(other);
      await expect(model[method](inputFor(method, other))).resolves.toEqual(rejection("period_mismatch"));
      expect(await row()).toEqual(before);
    });

    test.each(methods.flatMap((method) =>
      ["operationId", "periodId", "accountScope", "providerPeriodKey"].map((name) => [method, name]),
    ))("%s rejects blank %s before transaction entry", async (method, name) => {
      await ledger.closeLedgerDb();
      await expect(model[method](inputFor(method, { [name]: " \t\r\n\v\f " }))).rejects.toThrow(TypeError);
    });

    test.each(methods)("%s fails closed when period identity is unavailable", async (method) => {
      await ledger.closeLedgerDb();
      await expect(model[method](inputFor(method, { accountScope: null })))
        .resolves.toEqual(rejection("period_identity_unavailable"));
    });

    test.each([
      ["dispatch_authorized", "already_authorized"],
      ["uncertain", "operation_uncertain"],
      ["billable", "operation_terminal"],
      ["released", "operation_terminal"],
    ])("never grants another authorization from %s", async (state, reason) => {
      if (state === "released") await release();
      else {
        await authorize();
        if (state === "uncertain") await record(ambiguous);
        if (state === "billable") await record();
      }
      const before = await row();
      await expect(authorize()).resolves.toEqual(rejection(reason));
      expect(await row()).toEqual(before);
    });

    test("rejects clock regression before authorization", async () => {
      now = 999;
      const before = await row();
      await expect(authorize()).resolves.toEqual(rejection("clock_regression"));
      expect(await row()).toEqual(before);
    });

    test("grants exactly one authorization across independent connections", async () => {
      const contenders = await lifecycleClients();
      const start = deferred();
      const pending = contenders.map(async (client) => {
        await start.promise;
        return client.authorizeDispatch(operationIdentity);
      });
      start.resolve();
      const results = await Promise.all(pending);
      expect(results.filter((result) => result.dispatchAllowed === true)).toHaveLength(1);
      expect(results.filter((result) => result.reason === "already_authorized")).toHaveLength(2);
      expect((await row()).dispatch_authorized_at).toBe(1000);
    });

    test("fails closed after a committed authorization loses its database acknowledgement", async () => {
      const originalRun = sqlite3.Database.prototype.run;
      const failure = Object.assign(new Error("Lost commit acknowledgement"), { code: "SQLITE_IOERR" });
      const diagnostic = jest.spyOn(console, "error").mockImplementation(() => {});
      const statements = jest.spyOn(sqlite3.Database.prototype, "run")
        .mockImplementation(function (statement, parameters, finish) {
          if (statement === "COMMIT") {
            return originalRun.call(this, statement, parameters, function (error) {
              finish.call(this, error || failure);
            });
          }
          return originalRun.call(this, statement, parameters, finish);
        });
      await expect(authorize()).rejects.toBe(failure);
      expect(failure.rollbackError).toMatchObject({ code: "SQLITE_ERROR" });
      expect(diagnostic).toHaveBeenCalled();
      statements.mockRestore();
      await expect(authorize()).rejects.toThrow("outcome is unsafe");
      await ledger.closeLedgerDb();
      await ledger.initLedgerDb();
      await expect(authorize()).resolves.toEqual(rejection("already_authorized"));
      expect((await row()).state).toBe("dispatch_authorized");
    });

    test("does not expose dispatch permission while COMMIT acknowledgement is pending", async () => {
      const originalRun = sqlite3.Database.prototype.run;
      const committed = deferred();
      const acknowledge = deferred();
      const statements = jest.spyOn(sqlite3.Database.prototype, "run")
        .mockImplementation(function (statement, parameters, finish) {
          if (statement === "COMMIT") {
            return originalRun.call(this, statement, parameters, function (error) {
              committed.resolve();
              acknowledge.promise.then(() => finish.call(this, error));
            });
          }
          return originalRun.call(this, statement, parameters, finish);
        });
      let completed = false;
      const pending = authorize().then((result) => {
        completed = true;
        return result;
      });
      try {
        await expectStarted(committed, pending);
        expect(completed).toBe(false);
      } finally {
        acknowledge.resolve();
      }
      await expect(pending).resolves.toMatchObject({ dispatchAllowed: true });
      statements.mockRestore();
      await expect(authorize()).resolves.toEqual(rejection("already_authorized"));
    });

    test.each([
      ["provider_success_results", "billable"],
      ["provider_success_empty", "billable"],
      ["transport_timeout", "uncertain"],
      ["transport_failure", "uncertain"],
      ["request_aborted_unknown", "uncertain"],
      ["provider_response_unclassifiable", "uncertain"],
      ["provider_outcome_pending", "uncertain"],
      ["provider_outcome_unknown", "uncertain"],
    ])("records %s as %s without releasing exposure", async (classification, state) => {
      const before = await row();
      await authorize();
      now = 1001;
      await expect(record({ classification })).resolves.toEqual({
        status: "recorded", operationId: reservation.operationId, periodId: identity.periodId,
        state, dispatchAuthorizedAt: 1000,
        resolvedAt: state === "billable" ? 1001 : null, classification,
        providerSearchId: "search-1", providerStatus: "Success", dispatchAllowed: false,
      });
      const after = await row();
      expect(immutable(after)).toEqual(immutable(before));
      expect(after.dispatch_authorized_at).toBe(1000);
      await expect(reserve({ operationId: "another" }))
        .resolves.toMatchObject({ status: "reserved", exposure: 2, remainingCapacity: 198 });
    });

    test("does not infer nonbilling from a provider Error status", async () => {
      await authorize();
      await expect(record({
        classification: "provider_response_unclassifiable", providerStatus: "Error",
      })).resolves.toMatchObject({ state: "uncertain", resolvedAt: null });
      expect((await row()).state).toBe("uncertain");
    });

    test.each([
      undefined, null, "", "released", "provider_nonbillable_error", "no_results", "__proto__", {}, 42,
    ])("rejects unsupported classification %p before a transaction", async (classification) => {
      await ledger.closeLedgerDb();
      await expect(record({ classification })).rejects.toThrow(TypeError);
    });

    test.each(["providerSearchId", "providerStatus"].flatMap((name) =>
      [{}, 42, "", " \t", "https://example.invalid/path", "message with spaces",
        "valid\n", "valid\r", "x".repeat(129)].map((value) => [name, value]),
    ))("rejects unsafe metadata %s = %p before a transaction", async (name, value) => {
      await ledger.closeLedgerDb();
      await expect(record({ [name]: value })).rejects.toThrow(TypeError);
    });

    test("accepts nullable metadata without inventing a provider identifier or status", async () => {
      await authorize();
      await expect(record({ providerSearchId: null, providerStatus: null }))
        .resolves.toMatchObject({ state: "billable", providerSearchId: null, providerStatus: null });
    });

    test("does not record a provider outcome for a never-authorized reservation", async () => {
      const before = await row();
      await expect(record()).resolves.toEqual(rejection("not_authorized"));
      expect(await row()).toEqual(before);
    });

    test.each(["dispatch_authorized", "uncertain"])(
      "allows late definitive settlement of %s after closure and a subsequent period",
      async (state) => {
        const original = await row();
        await authorize();
        if (state === "uncertain") await record(ambiguous);
        await ledger.runLedgerTransaction((sql) =>
          sql.run("UPDATE serpapi_usage_periods SET state = ? WHERE id = ?", ["closed", identity.periodId]),
        );
        await create({ periodId: "next-period", providerPeriodKey: "next-cycle" });
        now = 2000;
        await expect(record()).resolves.toMatchObject({
          status: "recorded", periodId: identity.periodId, state: "billable",
          resolvedAt: 2000, dispatchAuthorizedAt: 1000,
        });
        const settled = await row();
        expect(immutable(settled)).toEqual(immutable(original));
        const [{ exposure }] = await read(
          `SELECT COUNT(*) AS exposure FROM serpapi_usage_operations
           WHERE period_id = ? AND state IN ('reserved', 'dispatch_authorized', 'uncertain', 'billable')`,
          [identity.periodId],
        );
        expect(exposure).toBe(1);
        await expect(reserve({
          operationId: "next-operation", periodId: "next-period", providerPeriodKey: "next-cycle",
        })).resolves.toMatchObject({ exposure: 1, remainingCapacity: 199 });
      },
    );

    test("can attach a first provider ID when uncertainty resolves definitively", async () => {
      await authorize();
      await record({ ...ambiguous, providerSearchId: null, providerStatus: null });
      await expect(record()).resolves.toMatchObject({
        status: "recorded", state: "billable", providerSearchId: "search-1", providerStatus: "Success",
      });
    });

    test.each(["provider_success_results", "transport_timeout"])(
      "replays identical %s without changing timestamps or metadata",
      async (classification) => {
        await authorize();
        const first = await record({ classification });
        const before = await row();
        now = 999;
        await expect(record({ classification })).resolves.toEqual({ ...first, status: "unchanged" });
        expect(await row()).toEqual(before);
      },
    );

    test.each([
      { classification: "provider_success_empty" },
      { classification: "transport_timeout" },
      { providerSearchId: "different-search" },
      { providerSearchId: null },
      { providerStatus: "Different" },
    ])("never overwrites a terminal billable outcome: %p", async (overrides) => {
      await authorize();
      await record();
      const before = await row();
      await expect(record(overrides)).resolves.toEqual(rejection("terminal_conflict"));
      expect(await row()).toEqual(before);
    });

    test("does not enrich previously terminal metadata", async () => {
      await authorize();
      await record({ providerSearchId: null, providerStatus: null });
      const before = await row();
      await expect(record()).resolves.toEqual(rejection("terminal_conflict"));
      expect(await row()).toEqual(before);
    });

    test.each(["different-search", null])("never replaces a known provider ID with %p", async (providerSearchId) => {
      await authorize();
      await record(ambiguous);
      const before = await row();
      await expect(record({ providerSearchId })).resolves.toEqual(rejection("evidence_conflict"));
      expect(await row()).toEqual(before);
    });

    test.each([
      { classification: "transport_failure" },
      { providerStatus: "Different" },
    ])("only permits identical uncertain replay, not %p", async (overrides) => {
      await authorize();
      await record(ambiguous);
      const before = await row();
      await expect(record({ ...ambiguous, ...overrides })).resolves.toEqual(rejection("outcome_conflict"));
      expect(await row()).toEqual(before);
    });

    test.each(["provider_success_results", "transport_timeout"])(
      "rejects a new %s observation when the clock precedes authorization",
      async (classification) => {
        now = 1005;
        await authorize();
        const before = await row();
        now = 1004;
        await expect(record({ classification })).resolves.toEqual(rejection("clock_regression"));
        expect(await row()).toEqual(before);
      },
    );

    test.each([
      "provider_success_results", "provider_success_empty", "transport_timeout", "transport_failure",
      "request_aborted_unknown", "provider_response_unclassifiable", "provider_outcome_pending",
      "provider_outcome_unknown",
    ])("reports a terminal contradiction for released-then-%s evidence", async (classification) => {
      await release();
      const before = await row();
      await expect(record({ classification })).resolves.toEqual(rejection("terminal_contradiction"));
      expect(await row()).toEqual(before);
    });

    test("releases a cancellation before authorization without altering immutable inputs", async () => {
      const before = await row();
      now = 1001;
      await expect(release()).resolves.toEqual({
        status: "released", operationId: reservation.operationId, periodId: identity.periodId,
        state: "released", dispatchAuthorizedAt: null,
        resolvedAt: 1001, classification: "cancelled_before_authorization",
        providerSearchId: null, providerStatus: null, dispatchAllowed: false,
      });
      expect(immutable(await row())).toEqual(immutable(before));
      await expect(reserve({ operationId: "after-release" }))
        .resolves.toMatchObject({ exposure: 1, remainingCapacity: 199 });
    });

    test.each([1059, 1060, 1061])("checks expiry release at SQLite time %i", async (clock) => {
      now = clock;
      const before = await row();
      const pending = release({ reason: "expired_before_authorization" });
      if (clock < 1060) {
        await expect(pending).resolves.toEqual(rejection("not_expired"));
        expect(await row()).toEqual(before);
      } else {
        await expect(pending).resolves.toMatchObject({
          status: "released", resolvedAt: clock, classification: "expired_before_authorization",
        });
      }
    });

    test.each(["cancelled_before_authorization", "expired_before_authorization"])(
      "replays %s unchanged and rejects a conflicting reason",
      async (reason) => {
        now = 1060;
        const first = await release({ reason });
        const before = await row();
        now = 999;
        await expect(release({ reason })).resolves.toEqual({ ...first, status: "unchanged" });
        const other = reason === "cancelled_before_authorization"
          ? "expired_before_authorization" : "cancelled_before_authorization";
        await expect(release({ reason: other })).resolves.toEqual(rejection("release_conflict"));
        expect(await row()).toEqual(before);
      },
    );

    test.each([undefined, null, "", "timeout", "provider_nonbillable_error", {}])(
      "rejects unsupported release reason %p",
      async (reason) => {
        await ledger.closeLedgerDb();
        await expect(release({ reason })).rejects.toThrow(TypeError);
      },
    );

    test.each(["dispatch_authorized", "uncertain", "billable"])("never releases %s", async (state) => {
      await authorize();
      if (state === "uncertain") await record(ambiguous);
      if (state === "billable") await record();
      const before = await row();
      now = 2000;
      for (const reason of ["cancelled_before_authorization", "expired_before_authorization"]) {
        await expect(release({ reason })).resolves.toEqual(rejection("not_reserved"));
      }
      expect(await row()).toEqual(before);
    });

    test("allows safe reserved cleanup for a closed original period", async () => {
      await ledger.runLedgerTransaction((sql) =>
        sql.run("UPDATE serpapi_usage_periods SET state = ? WHERE id = ?", ["closed", identity.periodId]),
      );
      await expect(release()).resolves.toMatchObject({ status: "released" });
    });

    test("does not fabricate a resolution timestamp after clock regression", async () => {
      const before = await row();
      now = 999;
      await expect(release()).resolves.toEqual(rejection("clock_regression"));
      expect(await row()).toEqual(before);
    });

    test.each(["provider_search_id", "provider_status"])(
      "never authorizes or refunds a reserved row with contradictory %s evidence",
      async (column) => {
        await ledger.runLedgerTransaction((sql) =>
          sql.run(`UPDATE serpapi_usage_operations SET ${column} = ? WHERE id = ?`, ["unexpected", reservation.operationId]),
        );
        const before = await row();
        await expect(authorize()).resolves.toEqual(rejection("evidence_conflict"));
        await expect(release()).resolves.toEqual(rejection("evidence_conflict"));
        expect(await row()).toEqual(before);
      },
    );

    test("has one winner when authorization races with cancellation across connections", async () => {
      const [first, second] = await lifecycleClients();
      const start = deferred();
      const auth = start.promise.then(() => first.authorizeDispatch(operationIdentity));
      const cancel = start.promise.then(() => second.releaseUndispatchedReservation({
        ...operationIdentity, reason: "cancelled_before_authorization",
      }));
      start.resolve();
      const results = await Promise.all([auth, cancel]);
      expect(results.filter((result) => ["authorized", "released"].includes(result.status))).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      if (results[0].dispatchAllowed) {
        expect(results[1]).toEqual(rejection("not_reserved"));
        expect((await row()).state).toBe("dispatch_authorized");
      } else {
        expect(results[0]).toEqual(rejection("operation_terminal"));
        expect((await row()).state).toBe("released");
      }
    });

    test.each([true, false])("serializes concurrent settlement with identical=%p evidence", async (identical) => {
      await authorize();
      const [first, second] = await lifecycleClients();
      const start = deferred();
      const pending = [first, second].map((client, index) => start.promise.then(() =>
        client.recordProviderOutcome({
          ...operationIdentity, ...success,
          classification: !identical && index === 1 ? "provider_success_empty" : success.classification,
        }),
      ));
      start.resolve();
      const results = await Promise.all(pending);
      expect(results.filter((result) => result.status === "recorded")).toHaveLength(1);
      if (identical) {
        expect(results.filter((result) => result.status === "unchanged")).toHaveLength(1);
      } else {
        expect(results.filter((result) => result.reason === "terminal_conflict")).toHaveLength(1);
      }
      expect((await row()).state).toBe("billable");
    });

    test("cannot settle before authorization wins its transaction", async () => {
      const [first, second] = await lifecycleClients();
      const start = deferred();
      const auth = start.promise.then(() => first.authorizeDispatch(operationIdentity));
      const settlement = start.promise.then(() =>
        second.recordProviderOutcome({ ...operationIdentity, ...success }),
      );
      start.resolve();
      const [authorization, outcome] = await Promise.all([auth, settlement]);
      expect(authorization.dispatchAllowed).toBe(true);
      if (outcome.status === "recorded") {
        expect((await row()).state).toBe("billable");
      } else {
        expect(outcome).toEqual(rejection("not_authorized"));
        expect((await row()).state).toBe("dispatch_authorized");
      }
    });

    test("never refunds an authorized operation while settlement races with release", async () => {
      await authorize();
      const [first, second] = await lifecycleClients();
      const start = deferred();
      const settlement = start.promise.then(() =>
        first.recordProviderOutcome({ ...operationIdentity, ...success }),
      );
      const cancel = start.promise.then(() => second.releaseUndispatchedReservation({
        ...operationIdentity, reason: "cancelled_before_authorization",
      }));
      start.resolve();
      const [outcome, cancellation] = await Promise.all([settlement, cancel]);
      expect(outcome.status).toBe("recorded");
      expect(cancellation).toEqual(rejection("not_reserved"));
      expect((await row()).state).toBe("billable");
    });

    test("preserves all lifecycle states and exposure after restart without replay permission", async () => {
      await authorize();
      await reserve({ operationId: "uncertain" });
      await authorize({ operationId: "uncertain" });
      await record({ operationId: "uncertain", ...ambiguous });
      await reserve({ operationId: "billable" });
      await authorize({ operationId: "billable" });
      await record({ operationId: "billable" });
      await reserve({ operationId: "released" });
      await release({ operationId: "released" });
      const before = await read("SELECT * FROM serpapi_usage_operations ORDER BY id");
      await ledger.closeLedgerDb();
      await ledger.initLedgerDb();
      expect(await read("SELECT * FROM serpapi_usage_operations ORDER BY id")).toEqual(before);
      await expect(authorize()).resolves.toEqual(rejection("already_authorized"));
      await expect(reserve({ operationId: "after-restart" }))
        .resolves.toMatchObject({ exposure: 4, remainingCapacity: 196 });
    });

    test.each(methods.flatMap((method) =>
      ["SQLITE_BUSY", "SQLITE_LOCKED"].map((code) => [method, code]),
    ))("%s propagates %s at COMMIT without success or callback replay", async (method, code) => {
      const invoke = await prepareMutation(method);
      const before = await row();
      const originalRun = sqlite3.Database.prototype.run;
      const failure = Object.assign(new Error("Injected commit contention"), { code });
      let updates = 0;
      const statements = jest.spyOn(sqlite3.Database.prototype, "run")
        .mockImplementation(function (statement, parameters, finish) {
          if (statement.includes("UPDATE serpapi_usage_operations")) updates += 1;
          if (statement === "COMMIT") {
            finish.call(this, failure);
            return this;
          }
          return originalRun.call(this, statement, parameters, finish);
        });
      await expect(invoke()).rejects.toMatchObject({ code, category: "contention", cause: failure });
      expect(updates).toBe(1);
      statements.mockRestore();
      expect(await row()).toEqual(before);
      await expect(invoke()).resolves.toMatchObject({ status: method === "authorizeDispatch" ? "authorized"
        : method === "recordProviderOutcome" ? "recorded" : "released" });
    });

    test.each(methods)("%s rolls back an actual UPDATE followed by a driver failure", async (method) => {
      const invoke = await prepareMutation(method);
      const before = await row();
      const originalRun = sqlite3.Database.prototype.run;
      const failure = Object.assign(new Error("Injected after update"), { code: "SQLITE_IOERR" });
      let updates = 0;
      const statements = jest.spyOn(sqlite3.Database.prototype, "run")
        .mockImplementation(function (statement, parameters, finish) {
          if (statement.includes("UPDATE serpapi_usage_operations")) {
            updates += 1;
            return originalRun.call(this, statement, parameters, function (error) {
              finish.call(this, error || failure);
            });
          }
          return originalRun.call(this, statement, parameters, finish);
        });
      await expect(invoke()).rejects.toBe(failure);
      expect(updates).toBe(1);
      statements.mockRestore();
      expect(await row()).toEqual(before);
      await expect(invoke()).resolves.toHaveProperty("status", method === "authorizeDispatch" ? "authorized"
        : method === "recordProviderOutcome" ? "recorded" : "released");
    });

    test.each(methods)("%s requires exactly one changed row", async (method) => {
      const invoke = await prepareMutation(method);
      const before = await row();
      const originalRun = sqlite3.Database.prototype.run;
      const statements = jest.spyOn(sqlite3.Database.prototype, "run")
        .mockImplementation(function (statement, parameters, finish) {
          if (statement.includes("UPDATE serpapi_usage_operations")) {
            return originalRun.call(this, statement, parameters, function (error) {
              finish.call({ changes: 0 }, error);
            });
          }
          return originalRun.call(this, statement, parameters, finish);
        });
      await expect(invoke()).rejects.toThrow("exactly one operation");
      statements.mockRestore();
      expect(await row()).toEqual(before);
    });

    test("reads authorization time only after the actual write lock is acquired", async () => {
      await applicationRun("BEGIN IMMEDIATE");
      const attempted = deferred();
      const originalRun = sqlite3.Database.prototype.run;
      jest.spyOn(sqlite3.Database.prototype, "run").mockImplementation(function (statement, parameters, finish) {
        const result = originalRun.call(this, statement, parameters, finish);
        if (statement === "BEGIN IMMEDIATE") attempted.resolve();
        return result;
      });
      const clock = sqlite3.Database.prototype.get;
      clock.mockClear();
      const pending = authorize();
      try {
        await expectStarted(attempted, pending);
        expect(clock).not.toHaveBeenCalled();
        now = 1010;
      } finally {
        await applicationRun("ROLLBACK");
      }
      await expect(pending).resolves.toMatchObject({ dispatchAuthorizedAt: 1010, dispatchAllowed: true });
    });

    test("propagates actual authorization lock contention without entering the callback", async () => {
      await applicationRun("BEGIN IMMEDIATE");
      const attempted = deferred();
      const originalRun = sqlite3.Database.prototype.run;
      let begins = 0;
      jest.spyOn(sqlite3.Database.prototype, "run").mockImplementation(function (statement, parameters, finish) {
        const result = originalRun.call(this, statement, parameters, finish);
        if (statement === "BEGIN IMMEDIATE") {
          begins += 1;
          attempted.resolve();
        }
        return result;
      });
      const clock = sqlite3.Database.prototype.get;
      clock.mockClear();
      const pending = authorize();
      const rejected = expect(pending).rejects.toMatchObject({ code: "SQLITE_BUSY", category: "contention" });
      try {
        await expectStarted(attempted, pending);
        await rejected;
        expect(begins).toBe(1);
        expect(clock).not.toHaveBeenCalled();
      } finally {
        await applicationRun("ROLLBACK");
      }
      expect((await row()).state).toBe("reserved");
      await expect(authorize()).resolves.toMatchObject({ dispatchAllowed: true });
    }, 15000);
  });
});
