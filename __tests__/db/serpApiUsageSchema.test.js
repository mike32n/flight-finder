const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { initDb, getDb, closeDb } = require("../../db");
const ledger = require("../../db/ledgerConnection");
const initializeSerpApiUsage = require("../../db/initializeSerpApiUsage");

const period = {
  id: "period-1",
  account_scope: "test-account",
  provider_period_key: "explicit-cycle",
  application_budget: 200,
  state: "open",
  created_at: 100,
  provider_period_start_at: null,
  provider_period_end_at: null,
};
const operation = {
  id: "operation-1",
  period_id: period.id,
  request_fingerprint: "same-request",
  state: "reserved",
  reserved_at: 100,
  reservation_expires_at: 200,
  dispatch_authorized_at: null,
  resolved_at: null,
  provider_search_id: null,
  provider_status: null,
  outcome_classification: null,
};
const snapshotStart = {
  event_id: "snapshot-event-start",
  observation_id: "snapshot-observation-1",
  account_scope: "test-account",
  status: "in_progress",
  request_started_at_ms: 1000,
  response_received_at_ms: null,
  completed_at_ms: null,
  account_id: null,
  plan_searches_left: null,
  total_searches_left: null,
  this_month_usage: null,
  this_hour_searches: null,
  last_hour_searches: null,
  account_rate_limit_per_hour: null,
  plan_renewal_date: null,
  error_class: null,
};
const snapshotIntegerColumns = [
  "request_started_at_ms",
  "response_received_at_ms",
  "completed_at_ms",
  "plan_searches_left",
  "total_searches_left",
  "this_month_usage",
  "this_hour_searches",
  "last_hour_searches",
  "account_rate_limit_per_hour",
];

function insert(table, record) {
  const columns = Object.keys(record);
  return ledger.runLedgerTransaction((sql) =>
    sql.run(
      `INSERT INTO ${table} (${columns.join(", ")})
       VALUES (${columns.map(() => "?").join(", ")})`,
      Object.values(record),
    ),
  );
}

function snapshotTerminal(status = "complete", overrides = {}) {
  const errorClassByStatus = {
    incomplete: "incomplete_response",
    malformed: "malformed_response",
    failed: "http_error",
  };
  const event = {
    ...snapshotStart,
    event_id: "snapshot-event-terminal",
    status,
    response_received_at_ms: 1010,
    completed_at_ms: 1020,
    error_class: errorClassByStatus[status] || null,
    ...(status === "complete"
      ? { total_searches_left: 500, this_month_usage: 250 }
      : {}),
    ...overrides,
  };
  return event;
}

function insertSnapshotStart(overrides = {}) {
  return insert("serpapi_account_snapshots", { ...snapshotStart, ...overrides });
}

function insertSnapshotTerminal(status = "complete", overrides = {}) {
  return insert("serpapi_account_snapshots", snapshotTerminal(status, overrides));
}

function read(sql, parameters = []) {
  return ledger.runLedgerTransaction((transaction) => transaction.all(sql, parameters));
}

function applicationRows(sql, parameters = []) {
  return new Promise((resolve, reject) => {
    getDb().all(sql, parameters, (error, rows) => {
      if (error) return reject(error);
      resolve(rows);
    });
  });
}

function independentInitializer() {
  let independentLedger;
  let initialize;
  jest.isolateModules(() => {
    independentLedger = require("../../db/ledgerConnection");
    initialize = require("../../db/initializeSerpApiUsage");
  });
  return { ledger: independentLedger, initialize };
}

describe("SerpAPI usage schema", () => {
  let directory;
  let originalPath;
  let independent;

  beforeEach(async () => {
    originalPath = process.env.DB_PATH;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "flight-finder-schema-"));
    process.env.DB_PATH = path.join(directory, "database.sqlite");
    await initDb();
    await ledger.initLedgerDb();
  });

  afterEach(async () => {
    try {
      await Promise.all([
        ledger.closeLedgerDb(),
        independent?.ledger.closeLedgerDb(),
        closeDb(),
      ]);
    } finally {
      independent = undefined;
      if (originalPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalPath;
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  async function seedPeriod() {
    await initializeSerpApiUsage();
    await insert("serpapi_usage_periods", period);
  }

  test("requires an initialized ledger without initializing it implicitly", async () => {
    await ledger.closeLedgerDb();
    await expect(initializeSerpApiUsage()).rejects.toThrow("not ready");
    expect(await applicationRows(
      `SELECT name FROM sqlite_master
       WHERE name IN (?, ?, ?)`,
      ["serpapi_usage_periods", "serpapi_usage_operations", "serpapi_account_snapshots"],
    )).toEqual([]);
  });

  test("creates all three tables, expected columns, indexes, and triggers", async () => {
    await initializeSerpApiUsage();
    expect(await read(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (?, ?, ?) ORDER BY name`,
      ["serpapi_usage_periods", "serpapi_usage_operations", "serpapi_account_snapshots"],
    )).toEqual([
      { name: "serpapi_account_snapshots" },
      { name: "serpapi_usage_operations" },
      { name: "serpapi_usage_periods" },
    ]);

    for (const [table, record] of [
      ["serpapi_usage_periods", period],
      ["serpapi_usage_operations", operation],
    ]) {
      const columns = await read(
        'SELECT name, type, "notnull" AS required, pk FROM pragma_table_info(?) ORDER BY cid',
        [table],
      );
      expect(columns.map(({ name }) => name)).toEqual(Object.keys(record));
      expect(columns.find(({ name }) => name === "id"))
        .toEqual({ name: "id", type: "TEXT", required: 1, pk: 1 });
      expect(columns.map(({ type }) => type)).toEqual(
        Object.keys(record).map((name) =>
          name.endsWith("_at") || name === "application_budget" ? "INTEGER" : "TEXT"),
      );
    }

    const snapshotColumns = await read(
      'SELECT name, type, "notnull" AS required, pk FROM pragma_table_info(?) ORDER BY cid',
      ["serpapi_account_snapshots"],
    );
    expect(snapshotColumns.map(({ name }) => name)).toEqual([
      "sequence", ...Object.keys(snapshotStart),
    ]);
    expect(snapshotColumns[0]).toEqual({
      name: "sequence", type: "INTEGER", required: 0, pk: 1,
    });
    expect(snapshotColumns.slice(1).map(({ type }) => type)).toEqual(
      Object.keys(snapshotStart).map((name) =>
        name.endsWith("_at_ms") ||
        [
          "plan_searches_left",
          "total_searches_left",
          "this_month_usage",
          "this_hour_searches",
          "last_hour_searches",
          "account_rate_limit_per_hour",
        ].includes(name)
          ? "INTEGER"
          : "TEXT"),
    );

    const indexes = [];
    for (const table of [
      "serpapi_usage_periods",
      "serpapi_usage_operations",
      "serpapi_account_snapshots",
    ]) {
      const rows = await read(
        'SELECT name, "unique" AS is_unique, partial FROM pragma_index_list(?) WHERE origin = ?',
        [table, "c"],
      );
      for (const row of rows) {
        const columns = await read("SELECT name FROM pragma_index_info(?) ORDER BY seqno", [row.name]);
        indexes.push({ ...row, columns: columns.map(({ name }) => name) });
      }
    }
    expect(indexes).toEqual(expect.arrayContaining([
      { name: "serpapi_usage_periods_one_open_account", is_unique: 1, partial: 1, columns: ["account_scope"] },
      { name: "serpapi_usage_operations_period_state", is_unique: 0, partial: 0, columns: ["period_id", "state"] },
      { name: "serpapi_usage_operations_reserved_expiry", is_unique: 0, partial: 1, columns: ["reservation_expires_at"] },
      { name: "serpapi_usage_operations_provider_search", is_unique: 0, partial: 1, columns: ["provider_search_id"] },
      { name: "serpapi_account_snapshots_observation_start", is_unique: 1, partial: 1, columns: ["observation_id"] },
      { name: "serpapi_account_snapshots_observation_terminal", is_unique: 1, partial: 1, columns: ["observation_id"] },
      { name: "serpapi_account_snapshots_latest_complete", is_unique: 0, partial: 1, columns: ["account_scope", "response_received_at_ms", "sequence"] },
      { name: "serpapi_account_snapshots_account_history", is_unique: 0, partial: 0, columns: ["account_scope", "sequence"] },
    ]));
    expect(indexes).toHaveLength(8);

    expect(await read(
      `SELECT name FROM sqlite_master
       WHERE type = 'trigger' AND tbl_name IN (?, ?, ?) ORDER BY name`,
      ["serpapi_usage_periods", "serpapi_usage_operations", "serpapi_account_snapshots"],
    )).toEqual([
      { name: "serpapi_account_snapshots_no_delete" },
      { name: "serpapi_account_snapshots_no_update" },
      { name: "serpapi_account_snapshots_schema_v1" },
      { name: "serpapi_account_snapshots_start_once" },
      { name: "serpapi_account_snapshots_terminal_requires_start" },
    ]);
  });

  test("is idempotent, creates no periods and preserves application data", async () => {
    const before = await Promise.all([
      applicationRows("SELECT * FROM destinations ORDER BY id"),
      applicationRows("SELECT * FROM plan_policies ORDER BY plan"),
      applicationRows("SELECT sql FROM sqlite_master WHERE type = 'table' ORDER BY name"),
    ]);
    await initializeSerpApiUsage();
    const schema = await read("SELECT * FROM sqlite_master ORDER BY name");
    await initializeSerpApiUsage();
    expect(await read("SELECT * FROM sqlite_master ORDER BY name")).toEqual(schema);
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([]);
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
    expect(await read("SELECT * FROM serpapi_account_snapshots")).toEqual([]);
    expect(await Promise.all([
      applicationRows("SELECT * FROM destinations ORDER BY id"),
      applicationRows("SELECT * FROM plan_policies ORDER BY plan"),
      applicationRows(`SELECT sql FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'serpapi_usage_%'
          AND name != 'serpapi_account_snapshots'
        ORDER BY name`),
    ])).toEqual(before);
  });

  test("preserves existing ledger rows on repeated initialization", async () => {
    await seedPeriod();
    await insert("serpapi_usage_operations", operation);
    await initializeSerpApiUsage();
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([period]);
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([operation]);
  });

  test.each(["complete", "incomplete", "malformed", "failed"])(
    "accepts a valid %s observation lifecycle",
    async (status) => {
      await initializeSerpApiUsage();
      await insertSnapshotStart();
      await insertSnapshotTerminal(status);
      expect(await read(
        "SELECT status FROM serpapi_account_snapshots ORDER BY sequence",
      )).toEqual([{ status: "in_progress" }, { status }]);
    },
  );

  test("accepts failed events with or without a response timestamp", async () => {
    await initializeSerpApiUsage();
    await insertSnapshotStart();
    await insertSnapshotTerminal("failed", {
      response_received_at_ms: null,
      completed_at_ms: 1020,
    });
    await insertSnapshotStart({
      event_id: "snapshot-event-start-2",
      observation_id: "snapshot-observation-2",
    });
    await insertSnapshotTerminal("failed", {
      event_id: "snapshot-event-terminal-2",
      observation_id: "snapshot-observation-2",
      response_received_at_ms: 1010,
    });
    expect(await read(
      "SELECT response_received_at_ms FROM serpapi_account_snapshots WHERE status = 'failed' ORDER BY sequence",
    )).toEqual([
      { response_received_at_ms: null },
      { response_received_at_ms: 1010 },
    ]);
  });

  test("allows separate observations for one scope and enforces global observation identity", async () => {
    await initializeSerpApiUsage();
    await insertSnapshotStart();
    await insertSnapshotStart({
      event_id: "snapshot-event-start-2",
      observation_id: "snapshot-observation-2",
    });
    await expect(insertSnapshotStart({
      event_id: "snapshot-event-start-other-scope",
      account_scope: "other-account",
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    expect(await read(
      "SELECT observation_id FROM serpapi_account_snapshots ORDER BY sequence",
    )).toEqual([
      { observation_id: "snapshot-observation-1" },
      { observation_id: "snapshot-observation-2" },
    ]);
  });

  test("enforces event ID uniqueness independently of observation identity", async () => {
    await initializeSerpApiUsage();
    await insertSnapshotStart();
    await expect(insertSnapshotStart({
      observation_id: "snapshot-observation-2",
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each([
    ["duplicate start", async () => {
      await insertSnapshotStart();
      await insertSnapshotStart({ event_id: "snapshot-event-start-2" });
    }],
    ["start after terminal", async () => {
      await insertSnapshotStart();
      await insertSnapshotTerminal();
      await insertSnapshotStart({ event_id: "snapshot-event-start-2" });
    }],
    ["terminal without start", async () => {
      await insertSnapshotTerminal();
    }],
    ["terminal with a mismatched scope", async () => {
      await insertSnapshotStart();
      await insertSnapshotTerminal("complete", { account_scope: "other-account" });
    }],
    ["terminal with a mismatched start timestamp", async () => {
      await insertSnapshotStart();
      await insertSnapshotTerminal("complete", { request_started_at_ms: 1001 });
    }],
    ["duplicate terminal", async () => {
      await insertSnapshotStart();
      await insertSnapshotTerminal();
      await insertSnapshotTerminal("failed", { event_id: "snapshot-event-terminal-2" });
    }],
  ])("rejects %s lifecycle events", async (_description, action) => {
    await initializeSerpApiUsage();
    await expect(action())
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each(["UPDATE", "DELETE"])("rejects %s of snapshot events", async (verb) => {
    await initializeSerpApiUsage();
    await insertSnapshotStart();
    const statement = verb === "UPDATE"
      ? "UPDATE serpapi_account_snapshots SET account_scope = 'changed'"
      : "DELETE FROM serpapi_account_snapshots";
    await expect(ledger.runLedgerTransaction((sql) => sql.run(statement)))
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    expect(await read("SELECT event_id FROM serpapi_account_snapshots"))
      .toEqual([{ event_id: snapshotStart.event_id }]);
  });

  test.each(["event_id", "observation_id", "account_scope"].flatMap((column) =>
    [null, "", " \t\r\n\v\f "].map((value) => [column, value]),
  ))("rejects blank snapshot %s values (%p)", async (column, value) => {
    await initializeSerpApiUsage();
    await expect(insertSnapshotStart({ [column]: value }))
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each([null, "unknown"])("rejects invalid snapshot status %p", async (status) => {
    await initializeSerpApiUsage();
    await expect(insert("serpapi_account_snapshots", {
      ...snapshotStart,
      event_id: "invalid-status-event",
      observation_id: "invalid-status-observation",
      status,
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each([
    ["account_id", "unexpected"],
    ["plan_searches_left", 1],
    ["total_searches_left", 1],
    ["this_month_usage", 1],
    ["this_hour_searches", 1],
    ["last_hour_searches", 1],
    ["account_rate_limit_per_hour", 1],
    ["plan_renewal_date", "unexpected"],
    ["error_class", "unexpected_error"],
  ])("rejects in-progress observations containing %s", async (column, value) => {
    await initializeSerpApiUsage();
    await expect(insertSnapshotStart({
      [column]: value,
      event_id: `invalid-in-progress-${column}`,
      observation_id: `invalid-in-progress-${column}`,
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each(snapshotIntegerColumns.flatMap((column) =>
    [-1, 1.5, "not-an-integer", Number.MAX_SAFE_INTEGER + 1]
      .map((value) => [column, value]),
  ))("rejects invalid snapshot integer %s = %p", async (column, value) => {
    await initializeSerpApiUsage();
    const complete = snapshotTerminal("complete", { [column]: value });
    if (column === "request_started_at_ms") {
      await expect(insert("serpapi_account_snapshots", {
        ...snapshotStart,
        event_id: "invalid-snapshot-event",
        observation_id: "invalid-snapshot-observation",
        [column]: value,
      }))
        .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    } else {
      await insertSnapshotStart();
      await expect(insert("serpapi_account_snapshots", complete))
        .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    }
  });

  test("accepts zero and the maximum safe integer for timestamp and metric values", async () => {
    await initializeSerpApiUsage();
    await insertSnapshotStart({ request_started_at_ms: 0 });
    await insertSnapshotTerminal("complete", {
      request_started_at_ms: 0,
      response_received_at_ms: 0,
      completed_at_ms: 0,
      total_searches_left: Number.MAX_SAFE_INTEGER,
      this_month_usage: 0,
    });
    expect(await read("SELECT status FROM serpapi_account_snapshots ORDER BY sequence"))
      .toEqual([{ status: "in_progress" }, { status: "complete" }]);
  });

  test.each([
    ["response before request", { response_received_at_ms: 999 }],
    ["completion before response", { completed_at_ms: 1009 }],
    ["missing completion time", { completed_at_ms: null }],
    ["missing response time", { response_received_at_ms: null }],
  ])("rejects invalid snapshot timestamp ordering: %s", async (_description, overrides) => {
    await initializeSerpApiUsage();
    await insertSnapshotStart();
    await expect(insertSnapshotTerminal("complete", overrides))
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each(["incomplete", "malformed"])(
    "requires a response timestamp for %s observations",
    async (status) => {
      await initializeSerpApiUsage();
      await insertSnapshotStart();
      await expect(insertSnapshotTerminal(status, { response_received_at_ms: null }))
        .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    },
  );

  test("requires in-progress observations to have no response or completion time", async () => {
    await initializeSerpApiUsage();
    for (const overrides of [
      { response_received_at_ms: 1010 },
      { completed_at_ms: 1020 },
    ]) {
      await expect(insertSnapshotStart({
        ...overrides,
        event_id: `invalid-${Object.keys(overrides)[0]}`,
        observation_id: `invalid-${Object.keys(overrides)[0]}`,
      })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    }
  });

  test.each(["total_searches_left", "this_month_usage"])(
    "requires complete observations to include %s",
    async (column) => {
      await initializeSerpApiUsage();
      await insertSnapshotStart();
      await expect(insertSnapshotTerminal("complete", { [column]: null }))
        .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    },
  );

  test.each(["incomplete", "malformed", "failed"].flatMap((status) =>
    [
      "account_id",
      "plan_searches_left",
      "total_searches_left",
      "this_month_usage",
      "this_hour_searches",
      "last_hour_searches",
      "account_rate_limit_per_hour",
      "plan_renewal_date",
    ].map((column) => [status, column]),
  ))("rejects %s observations containing %s", async (status, column) => {
    await initializeSerpApiUsage();
    await insertSnapshotStart();
    await expect(insertSnapshotTerminal(status, {
      [column]: column.endsWith("_left") || column.endsWith("_usage") ||
        column.endsWith("_searches") || column === "account_rate_limit_per_hour"
        ? 1
        : "unexpected",
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each([
    ["in_progress", "unexpected_error"],
    ["complete", "unexpected_error"],
    ["incomplete", "http_error"],
    ["malformed", "http_error"],
    ["failed", "incomplete_response"],
    ["failed", "malformed_response"],
    ["failed", "unknown_error"],
  ])("rejects invalid %s error classification %s", async (status, errorClass) => {
    await initializeSerpApiUsage();
    await insertSnapshotStart();
    const event = status === "in_progress"
      ? {
          ...snapshotStart,
          event_id: "snapshot-event-invalid",
          observation_id: "snapshot-observation-invalid",
          error_class: errorClass,
        }
      : snapshotTerminal(status, { error_class: errorClass });
    await expect(insert("serpapi_account_snapshots", event))
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each([
    ["failed", "missing_credentials"],
    ["failed", "http_error"],
    ["failed", "timeout"],
    ["failed", "network_error"],
    ["failed", "unexpected_error"],
  ])("accepts allowlisted failure classification %s/%s", async (status, errorClass) => {
    await initializeSerpApiUsage();
    await insertSnapshotStart();
    await insertSnapshotTerminal(status, { error_class: errorClass });
    expect(await read("SELECT error_class FROM serpapi_account_snapshots WHERE status = ?", [
      status,
    ])).toEqual([{ error_class: errorClass }]);
  });

  test("serializes concurrent initializers on independent connections to the same file", async () => {
    independent = independentInitializer();
    await independent.ledger.initLedgerDb();
    await Promise.all([
      initializeSerpApiUsage(),
      initializeSerpApiUsage(),
      independent.initialize(),
    ]);
    await insert("serpapi_usage_periods", period);
    expect(await independent.ledger.runLedgerTransaction((sql) =>
      sql.all("SELECT * FROM serpapi_usage_periods"),
    )).toEqual([period]);
  });

  test("enforces foreign keys and restricts parent updates and deletes", async () => {
    await initializeSerpApiUsage();
    await expect(insert("serpapi_usage_operations", operation))
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    await insert("serpapi_usage_periods", period);
    await insert("serpapi_usage_operations", operation);
    expect(await read("SELECT on_update, on_delete FROM pragma_foreign_key_list(?)", [
      "serpapi_usage_operations",
    ])).toEqual([{ on_update: "RESTRICT", on_delete: "RESTRICT" }]);
    for (const statement of [
      "DELETE FROM serpapi_usage_periods WHERE id = ?",
      "UPDATE serpapi_usage_periods SET id = 'different' WHERE id = ?",
    ]) {
      await expect(ledger.runLedgerTransaction((sql) => sql.run(statement, [period.id])))
        .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    }
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([operation]);
  });

  test.each([
    ["id", null], ["id", ""], ["id", "   "],
    ["account_scope", null], ["account_scope", ""], ["account_scope", "   "],
    ["provider_period_key", null], ["provider_period_key", ""], ["provider_period_key", "   "],
    ["application_budget", null], ["application_budget", 0], ["application_budget", -1],
    ["application_budget", 1.5], ["application_budget", "invalid"],
    ["state", null], ["state", "unknown"],
    ["created_at", null], ["created_at", 1.5], ["created_at", "invalid"],
    ["provider_period_start_at", 1.5], ["provider_period_start_at", "invalid"],
    ["provider_period_end_at", 1.5], ["provider_period_end_at", "invalid"],
  ])("rejects invalid period %s = %p", async (column, value) => {
    await initializeSerpApiUsage();
    await expect(insert("serpapi_usage_periods", { ...period, [column]: value }))
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([]);
  });

  test.each(["id", "account_scope", "provider_period_key"].flatMap((column) =>
    ["\t", "\n", " \t\r\n\v\f "].map((value) => [column, value]),
  ))("rejects whitespace-only period %s = %p", async (column, value) => {
    await initializeSerpApiUsage();
    await expect(insert("serpapi_usage_periods", { ...period, [column]: value }))
      .rejects.toMatchObject({
        code: "SQLITE_CONSTRAINT", message: expect.stringContaining("CHECK constraint failed"),
      });
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([]);
  });

  test.each([100, 99])("rejects a provider boundary end of %i at start 100", async (end) => {
    await initializeSerpApiUsage();
    await expect(insert("serpapi_usage_periods", {
      ...period, provider_period_start_at: 100, provider_period_end_at: end,
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test("allows nullable boundaries and explicit ordered boundaries without selecting a cycle", async () => {
    await initializeSerpApiUsage();
    for (const [index, boundaries] of [
      {},
      { provider_period_start_at: 100 },
      { provider_period_end_at: 200 },
      { provider_period_start_at: 100, provider_period_end_at: 200 },
    ].entries()) {
      await insert("serpapi_usage_periods", {
        ...period, ...boundaries, id: `period-${index}`, state: "closed",
        provider_period_key: `cycle-${index}`,
      });
    }
    expect(await read("SELECT id FROM serpapi_usage_periods")).toHaveLength(4);
  });

  test("enforces period identity and one open period per account", async () => {
    await seedPeriod();
    for (const conflict of [
      { ...period, id: "duplicate-cycle", state: "closed" },
      { ...period, id: "second-open", provider_period_key: "next-cycle" },
      { ...period, account_scope: "other-account" },
    ]) {
      await expect(insert("serpapi_usage_periods", conflict))
        .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    }
    await insert("serpapi_usage_periods", {
      ...period, id: "closed", state: "closed", provider_period_key: "previous-cycle",
    });
    await insert("serpapi_usage_periods", {
      ...period, id: "other-account", account_scope: "other-account",
    });
    await expect(ledger.runLedgerTransaction((sql) =>
      sql.run("UPDATE serpapi_usage_periods SET state = ? WHERE id = ?", ["open", "closed"]),
    )).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test.each([
    ["id", null], ["id", ""], ["id", "   "],
    ["period_id", null], ["period_id", ""], ["period_id", "   "],
    ["request_fingerprint", null], ["request_fingerprint", ""], ["request_fingerprint", "   "],
    ["state", null], ["state", "unknown"],
    ["reserved_at", null], ["reserved_at", 1.5], ["reserved_at", "invalid"],
    ["reservation_expires_at", null], ["reservation_expires_at", 1.5],
    ["reservation_expires_at", "invalid"], ["reservation_expires_at", 100],
    ["reservation_expires_at", 99],
    ["dispatch_authorized_at", 99], ["dispatch_authorized_at", 101.5],
    ["dispatch_authorized_at", "invalid"], ["resolved_at", 102.5], ["resolved_at", "invalid"],
    ["provider_search_id", ""], ["provider_search_id", "   "],
  ])("rejects invalid operation %s = %p", async (column, value) => {
    await seedPeriod();
    const baseline = {
      ...operation, state: "billable", dispatch_authorized_at: 101, resolved_at: 102,
      outcome_classification: "test-evidence",
    };
    await expect(insert("serpapi_usage_operations", { ...baseline, [column]: value }))
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
  });

  test.each(["id", "period_id", "request_fingerprint", "provider_search_id"].flatMap((column) =>
    ["\t", "\n", " \t\r\n\v\f "].map((value) => [column, value]),
  ))("rejects whitespace-only operation %s = %p", async (column, value) => {
    await seedPeriod();
    await expect(insert("serpapi_usage_operations", { ...operation, [column]: value }))
      .rejects.toMatchObject({
        code: "SQLITE_CONSTRAINT", message: expect.stringContaining("CHECK constraint failed"),
      });
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
  });

  test.each(["billable", "released"].flatMap((state) =>
    [null, "", "   ", "\t", "\n", " \t\r\n\v\f "].map((classification) => [state, classification]),
  ))("rejects missing or blank %s classification (%p)", async (state, classification) => {
    await seedPeriod();
    await expect(insert("serpapi_usage_operations", {
      ...operation, state, dispatch_authorized_at: 101, resolved_at: 102,
      outcome_classification: classification,
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([]);
  });

  test.each([
    ["reserved", null, null, null],
    ["dispatch_authorized", 100, null, null],
    ["uncertain", 101, null, null],
    ["billable", 101, 102, "confirmed-charge"],
    ["released", null, 102, "never-dispatched"],
    ["released", 101, 102, "confirmed-no-charge"],
  ])("accepts the %s lifecycle shape (%p, %p)", async (state, authorized, resolved, classification) => {
    await seedPeriod();
    await insert("serpapi_usage_operations", {
      ...operation, state, dispatch_authorized_at: authorized, resolved_at: resolved,
      outcome_classification: classification,
    });
    expect(await read("SELECT state FROM serpapi_usage_operations")).toEqual([{ state }]);
  });

  test.each([
    ["reserved", 101, null], ["reserved", null, 102], ["reserved", 101, 102],
    ["dispatch_authorized", null, null], ["dispatch_authorized", 101, 102],
    ["uncertain", null, null], ["uncertain", 101, 102],
    ["billable", null, 102], ["billable", 101, null], ["billable", null, null],
    ["released", null, null], ["released", 101, null],
  ])("rejects the %s lifecycle shape (%p, %p)", async (state, authorized, resolved) => {
    await seedPeriod();
    await expect(insert("serpapi_usage_operations", {
      ...operation, state, dispatch_authorized_at: authorized, resolved_at: resolved,
      outcome_classification: "test-evidence",
    })).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
  });

  test("permits duplicate fingerprints and provider IDs, but not local operation IDs", async () => {
    await seedPeriod();
    const record = { ...operation, provider_search_id: "shared-provider-id" };
    await insert("serpapi_usage_operations", record);
    await insert("serpapi_usage_operations", { ...record, id: "operation-2" });
    await expect(insert("serpapi_usage_operations", record))
      .rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    expect(await read("SELECT id FROM serpapi_usage_operations")).toHaveLength(2);
  });

  test.each(["serpapi_usage_periods", "serpapi_usage_operations"])(
    "rejects incompatible %s and rolls back newly created DDL",
    async (table) => {
      await ledger.runLedgerTransaction((sql) =>
        sql.run(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`),
      );
      await expect(initializeSerpApiUsage()).rejects.toThrow("Incompatible SerpAPI usage schema");
      expect(await read(
        "SELECT name FROM sqlite_master WHERE name LIKE 'serpapi_usage_%' ORDER BY name",
      )).toEqual([{ name: table }]);
    },
  );

  test.each(["check", "foreign key", "index", "predicate", "extra unique index", "trigger"])(
    "rejects pre-existing %s drift without leaving replacement indexes",
    async (drift) => {
      await initializeSerpApiUsage();
      await ledger.runLedgerTransaction(async (sql) => {
        if (drift === "check" || drift === "foreign key") {
          const definition = await sql.get(
            "SELECT sql FROM sqlite_master WHERE name = ?", ["serpapi_usage_operations"],
          );
          await sql.run("DROP TABLE serpapi_usage_operations");
          await sql.run(drift === "check"
            ? definition.sql.replace("reservation_expires_at > reserved_at", "1 = 1")
            : definition.sql.replace("ON UPDATE RESTRICT", "ON UPDATE CASCADE"));
        } else if (drift === "index") {
          await sql.run("DROP INDEX serpapi_usage_operations_provider_search");
          await sql.run(`CREATE UNIQUE INDEX serpapi_usage_operations_provider_search
            ON serpapi_usage_operations (provider_search_id) WHERE provider_search_id IS NOT NULL`);
        } else if (drift === "predicate") {
          await sql.run("DROP INDEX serpapi_usage_operations_reserved_expiry");
          await sql.run(`CREATE INDEX serpapi_usage_operations_reserved_expiry
            ON serpapi_usage_operations (reservation_expires_at) WHERE state = 'released'`);
        } else if (drift === "trigger") {
          await sql.run(`CREATE TRIGGER unexpected_release AFTER INSERT ON serpapi_usage_operations
            BEGIN DELETE FROM serpapi_usage_operations WHERE id = NEW.id; END`);
        } else {
          await sql.run("CREATE UNIQUE INDEX unexpected_fingerprint ON serpapi_usage_operations (request_fingerprint)");
        }
      });
      const before = await read("SELECT * FROM sqlite_master ORDER BY name");
      await expect(initializeSerpApiUsage()).rejects.toThrow("Incompatible SerpAPI usage schema");
      expect(await read("SELECT * FROM sqlite_master ORDER BY name")).toEqual(before);
    },
  );

  test.each([
    ["missing snapshot table", async (sql) => {
      await sql.run("DROP TABLE serpapi_account_snapshots");
    }],
    ["missing snapshot index", async (sql) => {
      await sql.run("DROP INDEX serpapi_account_snapshots_latest_complete");
    }],
    ["missing snapshot trigger", async (sql) => {
      await sql.run("DROP TRIGGER serpapi_account_snapshots_start_once");
    }],
    ["altered snapshot table", async (sql) => {
      await sql.run("ALTER TABLE serpapi_account_snapshots ADD COLUMN unexpected TEXT");
    }],
    ["altered snapshot index", async (sql) => {
      await sql.run("DROP INDEX serpapi_account_snapshots_latest_complete");
      await sql.run(`CREATE INDEX serpapi_account_snapshots_latest_complete
        ON serpapi_account_snapshots (event_id)`);
    }],
    ["altered snapshot trigger", async (sql) => {
      await sql.run("DROP TRIGGER serpapi_account_snapshots_start_once");
      await sql.run(`CREATE TRIGGER serpapi_account_snapshots_start_once
        BEFORE INSERT ON serpapi_account_snapshots BEGIN SELECT 1; END`);
    }],
  ])("rejects %s schema drift without repairing it", async (_description, drift) => {
    await initializeSerpApiUsage();
    await ledger.runLedgerTransaction(drift);
    const before = await read("SELECT * FROM sqlite_master ORDER BY name");
    await expect(initializeSerpApiUsage())
      .rejects.toThrow("Incompatible SerpAPI usage schema");
    expect(await read("SELECT * FROM sqlite_master ORDER BY name")).toEqual(before);
  });
});
