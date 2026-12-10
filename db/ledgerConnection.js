const sqlite3 = require("sqlite3").verbose();
const { AsyncLocalStorage } = require("node:async_hooks");
const { getDatabasePath } = require("../db");

const BUSY_TIMEOUT_MS = 5000;
const SAFE_SQLITE_ERROR_CODES = new Set([
  "SQLITE_ABORT",
  "SQLITE_AUTH",
  "SQLITE_BUSY",
  "SQLITE_CANTOPEN",
  "SQLITE_CONSTRAINT",
  "SQLITE_CORRUPT",
  "SQLITE_DONE",
  "SQLITE_EMPTY",
  "SQLITE_ERROR",
  "SQLITE_FULL",
  "SQLITE_INTERRUPT",
  "SQLITE_IOERR",
  "SQLITE_LOCKED",
  "SQLITE_MISMATCH",
  "SQLITE_MISUSE",
  "SQLITE_NOMEM",
  "SQLITE_NOTADB",
  "SQLITE_PERM",
  "SQLITE_PROTOCOL",
  "SQLITE_RANGE",
  "SQLITE_READONLY",
  "SQLITE_ROW",
  "SQLITE_SCHEMA",
  "SQLITE_TOOBIG",
]);
const transactionContext = new AsyncLocalStorage();
let session;

function safeSQLiteErrorCode(error) {
  if (typeof error?.code !== "string") return "UNKNOWN";

  for (const code of SAFE_SQLITE_ERROR_CODES) {
    if (error.code === code || error.code.startsWith(`${code}_`)) return code;
  }

  return "UNKNOWN";
}

function databaseError(error, stage) {
  if (error.code !== "SQLITE_BUSY" && error.code !== "SQLITE_LOCKED") {
    return error;
  }

  const contention = new Error(`Ledger database contention during ${stage}`, {
    cause: error,
  });
  contention.code = error.code;
  contention.category = "contention";
  return contention;
}

function query(connection, method, sql, parameters = []) {
  return new Promise((resolve, reject) => {
    connection[method](sql, parameters, function (error, result) {
      if (error) {
        return reject(databaseError(error, method));
      }

      resolve(
        method === "run"
          ? { changes: this.changes, lastID: this.lastID }
          : result,
      );
    });
  });
}

function closeConnection(current) {
  if (!current.connectionClose) {
    current.connectionClose = new Promise((resolve, reject) => {
      current.connection.close((error) => {
        if (error) return reject(error);
        resolve();
      });
    });
  }

  return current.connectionClose;
}

async function initialize(current, options) {
  try {
    const filename = options.filename === undefined
      ? getDatabasePath()
      : options.filename;

    if (filename === ":memory:") {
      throw new Error("The ledger requires a shared on-disk SQLite database.");
    }

    await new Promise((resolve, reject) => {
      const callback = (error) => {
        if (error) return reject(error);
        current.connection = connection;
        resolve();
      };
      const connection = options.openExisting === true
        ? new sqlite3.Database(filename, sqlite3.OPEN_READWRITE, callback)
        : new sqlite3.Database(filename, callback);
    });

    const connection = current.connection;
    connection.configure("busyTimeout", BUSY_TIMEOUT_MS);
    await query(connection, "run", "PRAGMA foreign_keys = ON");
    const journal = await query(connection, "get", "PRAGMA journal_mode = WAL");

    // FULL synchronizes each WAL commit for durable accounting.
    await query(connection, "run", "PRAGMA synchronous = FULL");
    const foreignKeys = await query(connection, "get", "PRAGMA foreign_keys");
    const synchronous = await query(connection, "get", "PRAGMA synchronous");
    const busyTimeout = await query(connection, "get", "PRAGMA busy_timeout");

    if (
      journal.journal_mode !== "wal" ||
      foreignKeys.foreign_keys !== 1 ||
      synchronous.synchronous !== 2 ||
      busyTimeout.timeout !== BUSY_TIMEOUT_MS
    ) {
      throw new Error("Ledger SQLite settings could not be verified.");
    }

    if (current.phase === "initializing") current.phase = "ready";
  } catch (error) {
    current.failure = error;
    if (current.phase !== "closing") current.phase = "failed";

    if (current.connection) {
      try {
        await closeConnection(current);
      } catch (closeError) {
        error.closeError = closeError;
        console.error(
          "Ledger initialization cleanup failed:",
          safeSQLiteErrorCode(closeError),
        );
      }
    }

    throw error;
  }
}

function initLedgerDb(options = {}) {
  if (session && session.phase !== "closed") {
    if (session.phase === "closing") {
      return Promise.reject(new Error("Ledger database is closing."));
    }

    if (session.failure) return Promise.reject(session.failure);
    return session.initialization;
  }

  const current = {
    phase: "initializing",
    tail: Promise.resolve(),
    failure: null,
  };
  session = current;
  current.initialization = initialize(current, options);
  return current.initialization;
}

function createScope(connection) {
  let active = true;
  let tail = Promise.resolve();
  let failure;

  function submit(method, sql, parameters) {
    if (!active) {
      return Promise.reject(new Error("Ledger transaction scope has ended."));
    }

    const statement =
      typeof sql === "string"
        ? sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, "")
        : "";

    if (!/^(SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP)\b/i.test(statement)) {
      return Promise.reject(
        new Error("Ledger SQL must not control transactions or connection settings."),
      );
    }

    const result = tail.then(() => {
      if (failure) throw failure;
      return query(connection, method, sql, parameters);
    });
    tail = result.then(
      () => {},
      (error) => {
        failure = error;
      },
    );
    return result;
  }

  return {
    sql: Object.freeze({
      run: (sql, parameters) => submit("run", sql, parameters),
      get: (sql, parameters) => submit("get", sql, parameters),
      all: (sql, parameters) => submit("all", sql, parameters),
    }),
    async finish() {
      active = false;
      await tail;
      if (failure) throw failure;
    },
  };
}

async function executeTransaction(current, callback) {
  if (current.failure) throw current.failure;

  await query(current.connection, "run", "BEGIN IMMEDIATE");
  const scope = createScope(current.connection);
  let value;
  let operationError;

  try {
    value = await transactionContext.run(current, () => callback(scope.sql));
  } catch (error) {
    operationError = { error };
  }

  try {
    await scope.finish();
  } catch (error) {
    operationError ||= { error };
  }

  try {
    if (operationError) throw operationError.error;
    await query(current.connection, "run", "COMMIT");
    return value;
  } catch (error) {
    try {
      await query(current.connection, "run", "ROLLBACK");
    } catch (rollbackError) {
      current.failure = new Error(
        "Ledger transaction outcome is unsafe; close the database before reuse.",
        { cause: rollbackError },
      );
      if (error instanceof Error && Object.isExtensible(error)) {
        error.rollbackError = rollbackError;
      }
      console.error(
        "Ledger transaction rollback failed:",
        safeSQLiteErrorCode(rollbackError),
      );
    }

    throw error;
  }
}

// Callbacks are SQL-only; do not await HTTP, Redis, or other external work here.
function runLedgerTransaction(callback) {
  const current = session;

  if (!current || current.phase !== "ready" || current.failure) {
    return Promise.reject(
      current?.failure || new Error("Ledger database is not ready or is closing."),
    );
  }

  if (typeof callback !== "function") {
    return Promise.reject(new TypeError("Ledger transaction callback is required."));
  }

  if (transactionContext.getStore() === current) {
    return Promise.reject(new Error("Nested ledger transactions are not supported."));
  }

  const result = current.tail.then(() => executeTransaction(current, callback));
  current.tail = result.then(
    () => {},
    () => {},
  );
  return result;
}

function closeLedgerDb() {
  const current = session;

  if (!current) return Promise.resolve();
  if (transactionContext.getStore() === current) {
    return Promise.reject(new Error("Cannot close the ledger inside a transaction."));
  }
  if (current.closing) return current.closing;

  current.phase = "closing";
  current.closing = (async () => {
    await current.initialization.then(
      () => {},
      () => {},
    );
    await current.tail;
    if (current.connection) await closeConnection(current);
    current.phase = "closed";
  })();
  return current.closing;
}

module.exports = { initLedgerDb, runLedgerTransaction, closeLedgerDb };
