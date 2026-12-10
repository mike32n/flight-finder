const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const sqlite3 = require("sqlite3").verbose();
const { getDb, getDatabasePath, closeDb } = require("../../db");
const {
  initLedgerDb,
  runLedgerTransaction,
  closeLedgerDb,
} = require("../../db/ledgerConnection");

function run(connection, sql, parameters = []) {
  return new Promise((resolve, reject) => {
    connection.run(sql, parameters, function (error) {
      if (error) return reject(error);
      resolve(this.changes);
    });
  });
}

function all(connection, sql) {
  return new Promise((resolve, reject) => {
    connection.all(sql, (error, rows) => {
      if (error) return reject(error);
      resolve(rows);
    });
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function expectStarted(started, operation) {
  await expect(
    Promise.race([
      started.promise.then(() => "started"),
      operation.then(
        () => "completed without starting",
        () => "failed without starting",
      ),
    ]),
  ).resolves.toBe("started");
}

describe("dedicated ledger connection", () => {
  let directory;
  let application;
  let originalPath;

  beforeEach(async () => {
    originalPath = process.env.DB_PATH;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "flight-finder-ledger-"));
    process.env.DB_PATH = path.join(directory, "database.sqlite");
    application = getDb();
    await run(application, "CREATE TABLE test_entries (value TEXT NOT NULL)");
  });

  afterEach(async () => {
    try {
      await closeLedgerDb();
      await closeDb();
    } finally {
      jest.restoreAllMocks();
      if (originalPath === undefined) {
        delete process.env.DB_PATH;
      } else {
        process.env.DB_PATH = originalPath;
      }
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test("uses the application's resolved file and a separate connection", async () => {
    const Database = sqlite3.Database;
    const constructor = jest.spyOn(sqlite3, "Database").mockImplementation(
      (filename, callback) => new Database(filename, callback),
    );
    process.env.DB_PATH = path.join(directory, "different.sqlite");

    await initLedgerDb();
    expect(constructor).toHaveBeenCalledTimes(1);
    expect(constructor).toHaveBeenCalledWith(
      getDatabasePath(),
      expect.any(Function),
    );

    const files = await runLedgerTransaction((sql) =>
      sql.all("SELECT file FROM pragma_database_list WHERE name = 'main'"),
    );
    expect(files).toEqual([{ file: path.join(directory, "database.sqlite") }]);

    const applicationSettings = await all(
      application,
      "SELECT foreign_keys FROM pragma_foreign_keys",
    );
    const ledgerSettings = await runLedgerTransaction((sql) =>
      sql.all("SELECT foreign_keys FROM pragma_foreign_keys"),
    );
    expect(applicationSettings).toEqual([{ foreign_keys: 0 }]);
    expect(ledgerSettings).toEqual([{ foreign_keys: 1 }]);
  });

  test("resolves relative paths using the existing application rules", async () => {
    await closeDb();
    process.env.DB_PATH = path.relative(
      process.cwd(),
      path.join(directory, "relative.sqlite"),
    );
    application = getDb();
    await run(application, "CREATE TABLE test_entries (value TEXT NOT NULL)");
    await initLedgerDb();

    const files = await runLedgerTransaction((sql) =>
      sql.all("SELECT file FROM pragma_database_list WHERE name = 'main'"),
    );
    expect(files).toEqual([{ file: path.join(directory, "relative.sqlite") }]);
  });

  test("requires awaited initialization and shares concurrent initialization", async () => {
    const Database = sqlite3.Database;
    const constructor = jest.spyOn(sqlite3, "Database").mockImplementation(
      (filename, callback) => new Database(filename, callback),
    );
    const initialization = initLedgerDb();
    const concurrent = initLedgerDb();
    const callback = jest.fn();

    expect(concurrent).toBe(initialization);
    await expect(runLedgerTransaction(callback)).rejects.toThrow("not ready");
    expect(callback).not.toHaveBeenCalled();

    await initialization;
    await expect(initLedgerDb()).resolves.toBeUndefined();
    expect(constructor).toHaveBeenCalledTimes(1);
    await expect(runLedgerTransaction((sql) => sql.get("SELECT 1 AS ready")))
      .resolves.toEqual({ ready: 1 });
  });

  test("verifies WAL, FULL durability, foreign keys and bounded busy timeout", async () => {
    await initLedgerDb();
    const settings = await runLedgerTransaction((sql) =>
      sql.get(`
        SELECT journal_mode, synchronous, foreign_keys, timeout
        FROM pragma_journal_mode, pragma_synchronous,
             pragma_foreign_keys, pragma_busy_timeout
      `),
    );
    expect(settings).toEqual({
      journal_mode: "wal",
      synchronous: 2,
      foreign_keys: 1,
      timeout: 5000,
    });

    await run(application, "CREATE TABLE test_parents (id INTEGER PRIMARY KEY)");
    await run(
      application,
      "CREATE TABLE test_children (parent_id INTEGER REFERENCES test_parents(id))",
    );
    await expect(
      runLedgerTransaction((sql) =>
        sql.run("INSERT INTO test_children (parent_id) VALUES (?)", [999]),
      ),
    ).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT" });
    expect(await all(application, "SELECT * FROM test_children")).toEqual([]);
  });

  test("serializes concurrent transactions through completion", async () => {
    await initLedgerDb();
    const started = deferred();
    const finish = deferred();
    const order = [];
    const secondCallback = jest.fn(async (sql) => {
      order.push("second");
      return sql.run("INSERT INTO test_entries VALUES (?)", ["second"]);
    });

    const first = runLedgerTransaction(async (sql) => {
      await sql.run("INSERT INTO test_entries VALUES (?)", ["first"]);
      order.push("first started");
      started.resolve();
      await finish.promise;
      order.push("first finished");
    });
    await expectStarted(started, first);
    const second = runLedgerTransaction(secondCallback);
    expect(secondCallback).not.toHaveBeenCalled();

    finish.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first started", "first finished", "second"]);
    expect(await all(application, "SELECT value FROM test_entries ORDER BY rowid"))
      .toEqual([{ value: "first" }, { value: "second" }]);
  });

  test("rolls back failure and processes a later accepted transaction", async () => {
    await initLedgerDb();
    const failure = new Error("Operation failed");
    const first = runLedgerTransaction(async (sql) => {
      await sql.run("INSERT INTO test_entries VALUES (?)", ["rolled back"]);
      throw failure;
    });
    const assertion = expect(first).rejects.toBe(failure);
    const second = runLedgerTransaction((sql) =>
      sql.run("INSERT INTO test_entries VALUES (?)", ["committed"]),
    );

    await assertion;
    await second;
    expect(await all(application, "SELECT * FROM test_entries"))
      .toEqual([{ value: "committed" }]);
  });

  test("does not include an application connection's write in ledger rollback", async () => {
    await initLedgerDb();
    const started = deferred();
    const finish = deferred();
    const failure = new Error("Rollback ledger only");
    const transaction = runLedgerTransaction(async (sql) => {
      await sql.run("INSERT INTO test_entries VALUES (?)", ["ledger"]);
      started.resolve();
      await finish.promise;
      throw failure;
    });
    const assertion = expect(transaction).rejects.toBe(failure);
    await expectStarted(started, transaction);

    expect(await all(application, "SELECT * FROM test_entries")).toEqual([]);
    const applicationWrite = run(application, "INSERT INTO test_entries VALUES (?)", ["app"]);
    finish.resolve();
    await assertion;
    await applicationWrite;

    expect(await all(application, "SELECT * FROM test_entries"))
      .toEqual([{ value: "app" }]);
  });

  test("drains submitted SQL and revokes the transaction scope before later work", async () => {
    await initLedgerDb();
    let saved;
    await runLedgerTransaction((sql) => {
      saved = sql;
      sql.run("INSERT INTO test_entries VALUES (?)", ["accepted"]);
    });

    await expect(saved.run("INSERT INTO test_entries VALUES (?)", ["late"]))
      .rejects.toThrow("scope has ended");
    expect(await all(application, "SELECT * FROM test_entries"))
      .toEqual([{ value: "accepted" }]);
  });

  test("rolls back even when a submitted SQL failure was caught by the callback", async () => {
    await initLedgerDb();
    await expect(
      runLedgerTransaction(async (sql) => {
        await sql.run("INSERT INTO test_entries VALUES (?)", ["rollback"]);
        await sql.run("INSERT INTO missing_table VALUES (1)").catch(() => {});
      }),
    ).rejects.toMatchObject({ code: "SQLITE_ERROR" });
    expect(await all(application, "SELECT * FROM test_entries")).toEqual([]);
  });

  test("rolls back a failed commit without retrying the callback", async () => {
    await initLedgerDb();
    const originalRun = sqlite3.Database.prototype.run;
    const busy = Object.assign(new Error("Commit busy"), { code: "SQLITE_BUSY" });
    const callback = jest.fn((sql) =>
      sql.run("INSERT INTO test_entries VALUES (?)", ["rollback"]),
    );
    const statements = jest.spyOn(sqlite3.Database.prototype, "run")
      .mockImplementation(function (sql, parameters, finish) {
        if (sql === "COMMIT") {
          finish.call(this, busy);
          return this;
        }
        return originalRun.call(this, sql, parameters, finish);
      });

    await expect(runLedgerTransaction(callback)).rejects.toMatchObject({
      category: "contention",
      cause: busy,
    });
    expect(callback).toHaveBeenCalledTimes(1);
    statements.mockRestore();
    expect(await all(application, "SELECT * FROM test_entries")).toEqual([]);
    await expect(runLedgerTransaction((sql) => sql.get("SELECT 1 AS ready")))
      .resolves.toEqual({ ready: 1 });
  });

  test.each(["COMMIT", "ROLLBACK", "BEGIN", "SAVEPOINT unsafe", "PRAGMA foreign_keys = OFF"])(
    "rejects connection/transaction control from the callback: %s",
    async (statement) => {
      await initLedgerDb();
      await expect(runLedgerTransaction((sql) => sql.run(`/* comment */ ${statement}`)))
        .rejects.toThrow("must not control");
      await expect(runLedgerTransaction((sql) => sql.get("SELECT 1 AS ready")))
        .resolves.toEqual({ ready: 1 });
    },
  );

  test("rejects nested transactions and closing from inside a transaction", async () => {
    await initLedgerDb();
    await runLedgerTransaction(async (sql) => {
      await expect(runLedgerTransaction(() => {})).rejects.toThrow("Nested");
      await expect(closeLedgerDb()).rejects.toThrow("inside a transaction");
      await sql.run("INSERT INTO test_entries VALUES (?)", ["committed"]);
    });
    expect(await all(application, "SELECT * FROM test_entries"))
      .toEqual([{ value: "committed" }]);
  });

  test("bounds contention without invoking or retrying the callback", async () => {
    await initLedgerDb();
    await run(application, "BEGIN IMMEDIATE");
    const callback = jest.fn();

    try {
      await expect(runLedgerTransaction(callback)).rejects.toMatchObject({
        code: "SQLITE_BUSY",
        category: "contention",
        cause: expect.objectContaining({ code: "SQLITE_BUSY" }),
      });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await run(application, "ROLLBACK");
    }

    await runLedgerTransaction((sql) =>
      sql.run("INSERT INTO test_entries VALUES (?)", ["after busy"]),
    );
    expect(await all(application, "SELECT * FROM test_entries"))
      .toEqual([{ value: "after busy" }]);
  }, 15000);

  test("distinguishes SQLITE_LOCKED and preserves callback errors during failed rollback", async () => {
    await initLedgerDb();
    const originalRun = sqlite3.Database.prototype.run;
    const locked = Object.assign(new Error("locked"), { code: "SQLITE_LOCKED" });
    jest.spyOn(sqlite3.Database.prototype, "run").mockImplementationOnce(
      function (_, __, callback) {
        callback.call(this, locked);
        return this;
      },
    );
    await expect(runLedgerTransaction(() => {})).rejects.toMatchObject({
      code: "SQLITE_LOCKED",
      category: "contention",
      cause: locked,
    });
    sqlite3.Database.prototype.run.mockRestore();

    const failure = new Error("Original operation failure");
    const rollbackFailure = Object.assign(new Error("RAW ROLLBACK DETAILS"), {
      code: "SQLITE_IOERR_READ",
    });
    const diagnostic = jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(sqlite3.Database.prototype, "run").mockImplementation(
      function (sql, parameters, callback) {
        if (sql === "ROLLBACK") {
          callback.call(this, rollbackFailure);
          return this;
        }
        return originalRun.call(this, sql, parameters, callback);
      },
    );
    const failed = runLedgerTransaction(async (sql) => {
      await sql.run("INSERT INTO test_entries VALUES (?)", ["uncommitted"]);
      throw failure;
    });
    const rejected = expect(failed).rejects.toBe(failure);
    const queued = runLedgerTransaction(() => {});
    const queuedRejection = expect(queued).rejects.toThrow("outcome is unsafe");
    await rejected;
    await queuedRejection;
    expect(failure.rollbackError).toBe(rollbackFailure);
    expect(diagnostic).toHaveBeenCalledWith(
      "Ledger transaction rollback failed:",
      "SQLITE_IOERR",
    );
    expect(diagnostic.mock.calls.flat().join(" ")).not.toContain(
      rollbackFailure.message,
    );
    await expect(runLedgerTransaction(() => {})).rejects.toThrow("outcome is unsafe");

    sqlite3.Database.prototype.run.mockRestore();
    await closeLedgerDb();
    expect(await all(application, "SELECT * FROM test_entries")).toEqual([]);
  });

  test("closing rejects new work, drains accepted transactions and closes once", async () => {
    await initLedgerDb();
    const close = jest.spyOn(sqlite3.Database.prototype, "close");
    const started = deferred();
    const finish = deferred();
    const first = runLedgerTransaction(async (sql) => {
      await sql.run("INSERT INTO test_entries VALUES (?)", ["first"]);
      started.resolve();
      await finish.promise;
    });
    await expectStarted(started, first);
    const second = runLedgerTransaction((sql) =>
      sql.run("INSERT INTO test_entries VALUES (?)", ["accepted before close"]),
    );
    const closing = closeLedgerDb();
    expect(closeLedgerDb()).toBe(closing);
    await expect(runLedgerTransaction(() => {})).rejects.toThrow("closing");
    await expect(initLedgerDb()).rejects.toThrow("closing");
    expect(close).not.toHaveBeenCalled();

    finish.resolve();
    await Promise.all([first, second, closing]);
    await closeLedgerDb();
    expect(close).toHaveBeenCalledTimes(1);
    await expect(runLedgerTransaction(() => {})).rejects.toThrow("not ready");
    expect(await all(application, "SELECT * FROM test_entries ORDER BY rowid"))
      .toEqual([{ value: "first" }, { value: "accepted before close" }]);
    close.mockRestore();
  });

  test("closing during initialization waits and leaves the connection unusable", async () => {
    const close = jest.spyOn(sqlite3.Database.prototype, "close");
    const initializing = initLedgerDb();
    const closing = closeLedgerDb();
    await Promise.all([initializing, closing]);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(runLedgerTransaction(() => {})).rejects.toThrow("not ready");
    close.mockRestore();
  });

  test("an initialization failure closes the partial connection and requires explicit reinitialization", async () => {
    const close = jest.spyOn(sqlite3.Database.prototype, "close");
    const originalGet = sqlite3.Database.prototype.get;
    jest.spyOn(sqlite3.Database.prototype, "get").mockImplementation(
      function (sql, parameters, callback) {
        if (sql === "PRAGMA foreign_keys") {
          callback.call(this, null, { foreign_keys: 0 });
          return this;
        }
        return originalGet.call(this, sql, parameters, callback);
      },
    );
    await expect(initLedgerDb()).rejects.toThrow("could not be verified");
    expect(close).toHaveBeenCalledTimes(1);
    await expect(runLedgerTransaction(() => {})).rejects.toThrow("could not be verified");
    await expect(initLedgerDb()).rejects.toThrow("could not be verified");
    await closeLedgerDb();
    expect(close).toHaveBeenCalledTimes(1);

    sqlite3.Database.prototype.get.mockRestore();
    close.mockRestore();
    await initLedgerDb();
    await runLedgerTransaction((sql) =>
      sql.run("INSERT INTO test_entries VALUES (?)", ["reinitialized"]),
    );
    expect(await all(application, "SELECT * FROM test_entries"))
      .toEqual([{ value: "reinitialized" }]);
  });

  test("rejects in-memory databases rather than opening an independent ledger", async () => {
    await closeDb();
    process.env.DB_PATH = ":memory:";
    await expect(initLedgerDb()).rejects.toThrow("shared on-disk");
    await expect(runLedgerTransaction(() => {})).rejects.toThrow("shared on-disk");
  });

  test("reports connection-open failure without accepting work", async () => {
    await closeDb();
    process.env.DB_PATH = path.join(directory, "missing", "database.sqlite");
    await expect(initLedgerDb()).rejects.toMatchObject({ code: "SQLITE_CANTOPEN" });
    await expect(runLedgerTransaction(() => {}))
      .rejects.toMatchObject({ code: "SQLITE_CANTOPEN" });
  });

  test("opens an existing database in explicit open-existing mode", async () => {
    const filename = getDatabasePath();
    await initLedgerDb({ filename, openExisting: true });

    await expect(
      runLedgerTransaction((sql) => sql.get("SELECT 1 AS ready")),
    ).resolves.toEqual({ ready: 1 });
    expect((await fs.stat(filename)).isFile()).toBe(true);
  });

  test("open-existing mode does not create a missing database", async () => {
    const filename = path.join(directory, "must-not-be-created.sqlite");
    await expect(
      initLedgerDb({ filename, openExisting: true }),
    ).rejects.toMatchObject({ code: "SQLITE_CANTOPEN" });
    await expect(fs.stat(filename)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(runLedgerTransaction(() => {}))
      .rejects.toMatchObject({ code: "SQLITE_CANTOPEN" });
  });

  test("default initialization still creates a missing database", async () => {
    await closeDb();
    const filename = path.join(directory, "default-create.sqlite");
    process.env.DB_PATH = filename;

    await expect(initLedgerDb()).resolves.toBeUndefined();
    expect((await fs.stat(filename)).isFile()).toBe(true);
  });

  test("sanitizes initialization cleanup logging and retains the original error", async () => {
    let isolatedLedger;
    jest.isolateModules(() => {
      isolatedLedger = require("../../db/ledgerConnection");
    });

    const originalClose = sqlite3.Database.prototype.close;
    const originalGet = sqlite3.Database.prototype.get;
    const closeError = Object.assign(new Error("RAW CLOSE DETAILS"), {
      code: "SQLITE_PRIVATE_DETAIL",
    });
    const diagnostic = jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(sqlite3.Database.prototype, "get").mockImplementation(
      function (sql, parameters, callback) {
        if (sql === "PRAGMA foreign_keys") {
          callback.call(this, null, { foreign_keys: 0 });
          return this;
        }
        return originalGet.call(this, sql, parameters, callback);
      },
    );
    jest.spyOn(sqlite3.Database.prototype, "close").mockImplementation(
      function (callback) {
        return originalClose.call(this, () => callback(closeError));
      },
    );

    try {
      const initialization = isolatedLedger.initLedgerDb();
      await expect(initialization).rejects.toThrow("could not be verified");
      const initializationError = await initialization.catch((error) => error);
      expect(initializationError.closeError).toBe(closeError);
      expect(diagnostic).toHaveBeenCalledWith(
        "Ledger initialization cleanup failed:",
        "UNKNOWN",
      );
      expect(diagnostic.mock.calls.flat().join(" ")).not.toContain(
        closeError.message,
      );
    } finally {
      sqlite3.Database.prototype.close.mockRestore();
      sqlite3.Database.prototype.get.mockRestore();
    }
  });
});
