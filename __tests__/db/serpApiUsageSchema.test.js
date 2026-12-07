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

function read(sql, parameters = []) {
  return ledger.runLedgerTransaction((transaction) => transaction.all(sql, parameters));
}

function applicationRows(sql) {
  return new Promise((resolve, reject) => {
    getDb().all(sql, (error, rows) => {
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
      "SELECT name FROM sqlite_master WHERE name LIKE 'serpapi_usage_%'",
    )).toEqual([]);
  });

  test("creates exactly two tables, expected columns and all required indexes", async () => {
    await initializeSerpApiUsage();
    expect(await read(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'serpapi_usage_%' ORDER BY name",
    )).toEqual([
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

    const indexes = [];
    for (const table of ["serpapi_usage_periods", "serpapi_usage_operations"]) {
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
    ]));
    expect(indexes).toHaveLength(4);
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
    expect(await Promise.all([
      applicationRows("SELECT * FROM destinations ORDER BY id"),
      applicationRows("SELECT * FROM plan_policies ORDER BY plan"),
      applicationRows("SELECT sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'serpapi_usage_%' ORDER BY name"),
    ])).toEqual(before);
  });

  test("preserves existing ledger rows on repeated initialization", async () => {
    await seedPeriod();
    await insert("serpapi_usage_operations", operation);
    await initializeSerpApiUsage();
    expect(await read("SELECT * FROM serpapi_usage_periods")).toEqual([period]);
    expect(await read("SELECT * FROM serpapi_usage_operations")).toEqual([operation]);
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
});
