const { runLedgerTransaction } = require("./ledgerConnection");

const definitions = [
  {
    name: "serpapi_usage_periods",
    sql: `CREATE TABLE IF NOT EXISTS serpapi_usage_periods (
      id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id, char(9, 10, 11, 12, 13, 32))) > 0),
      account_scope TEXT NOT NULL CHECK (length(trim(account_scope, char(9, 10, 11, 12, 13, 32))) > 0),
      provider_period_key TEXT NOT NULL
        CHECK (length(trim(provider_period_key, char(9, 10, 11, 12, 13, 32))) > 0),
      application_budget INTEGER NOT NULL
        CHECK (typeof(application_budget) = 'integer' AND application_budget > 0),
      state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
      created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer'),
      provider_period_start_at INTEGER
        CHECK (provider_period_start_at IS NULL OR typeof(provider_period_start_at) = 'integer'),
      provider_period_end_at INTEGER
        CHECK (provider_period_end_at IS NULL OR typeof(provider_period_end_at) = 'integer'),
      CHECK (
        provider_period_start_at IS NULL OR provider_period_end_at IS NULL
        OR provider_period_end_at > provider_period_start_at
      ),
      UNIQUE (account_scope, provider_period_key)
    )`,
  },
  {
    name: "serpapi_usage_operations",
    sql: `CREATE TABLE IF NOT EXISTS serpapi_usage_operations (
      id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id, char(9, 10, 11, 12, 13, 32))) > 0),
      period_id TEXT NOT NULL CHECK (length(trim(period_id, char(9, 10, 11, 12, 13, 32))) > 0)
        REFERENCES serpapi_usage_periods(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
      request_fingerprint TEXT NOT NULL
        CHECK (length(trim(request_fingerprint, char(9, 10, 11, 12, 13, 32))) > 0),
      state TEXT NOT NULL
        CHECK (state IN ('reserved', 'dispatch_authorized', 'uncertain', 'billable', 'released')),
      reserved_at INTEGER NOT NULL CHECK (typeof(reserved_at) = 'integer'),
      reservation_expires_at INTEGER NOT NULL
        CHECK (typeof(reservation_expires_at) = 'integer'),
      dispatch_authorized_at INTEGER
        CHECK (dispatch_authorized_at IS NULL OR typeof(dispatch_authorized_at) = 'integer'),
      resolved_at INTEGER
        CHECK (resolved_at IS NULL OR typeof(resolved_at) = 'integer'),
      provider_search_id TEXT
        CHECK (provider_search_id IS NULL
          OR length(trim(provider_search_id, char(9, 10, 11, 12, 13, 32))) > 0),
      provider_status TEXT,
      outcome_classification TEXT,
      CHECK (reservation_expires_at > reserved_at),
      CHECK (dispatch_authorized_at IS NULL OR dispatch_authorized_at >= reserved_at),
      CHECK (
        state NOT IN ('billable', 'released')
        OR (outcome_classification IS NOT NULL
          AND length(trim(outcome_classification, char(9, 10, 11, 12, 13, 32))) > 0)
      ),
      CHECK (
        (state = 'reserved' AND dispatch_authorized_at IS NULL AND resolved_at IS NULL)
        OR (state IN ('dispatch_authorized', 'uncertain')
          AND dispatch_authorized_at IS NOT NULL AND resolved_at IS NULL)
        OR (state = 'billable' AND dispatch_authorized_at IS NOT NULL AND resolved_at IS NOT NULL)
        OR (state = 'released' AND resolved_at IS NOT NULL)
      )
    )`,
  },
  {
    name: "serpapi_usage_periods_one_open_account",
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS serpapi_usage_periods_one_open_account
      ON serpapi_usage_periods (account_scope) WHERE state = 'open'`,
  },
  {
    name: "serpapi_usage_operations_period_state",
    sql: `CREATE INDEX IF NOT EXISTS serpapi_usage_operations_period_state
      ON serpapi_usage_operations (period_id, state)`,
  },
  {
    name: "serpapi_usage_operations_reserved_expiry",
    sql: `CREATE INDEX IF NOT EXISTS serpapi_usage_operations_reserved_expiry
      ON serpapi_usage_operations (reservation_expires_at) WHERE state = 'reserved'`,
  },
  {
    name: "serpapi_usage_operations_provider_search",
    sql: `CREATE INDEX IF NOT EXISTS serpapi_usage_operations_provider_search
      ON serpapi_usage_operations (provider_search_id) WHERE provider_search_id IS NOT NULL`,
  },
];

function normalizeDefinition(sql) {
  return sql.replace(/\bIF NOT EXISTS\b/gi, "").replace(/\s+/g, " ").trim();
}

async function initializeSerpApiUsage() {
  await runLedgerTransaction(async (sql) => {
    for (const definition of definitions) {
      await sql.run(definition.sql);
      const object = await sql.get(
        "SELECT sql FROM sqlite_master WHERE name = ?",
        [definition.name],
      );

      if (
        !object ||
        normalizeDefinition(object.sql || "") !== normalizeDefinition(definition.sql)
      ) {
        throw new Error(`Incompatible SerpAPI usage schema: ${definition.name}`);
      }
    }

    const objects = await sql.all(
      `SELECT name, type, sql FROM sqlite_master
       WHERE tbl_name IN (?, ?)`,
      ["serpapi_usage_periods", "serpapi_usage_operations"],
    );
    const expected = new Set(definitions.map(({ name }) => name));

    // Fail closed on definition drift, including changed CHECKs or extra unique indexes.
    for (const object of objects) {
      if (object.type === "index" && object.sql === null) continue;

      if (!expected.has(object.name)) {
        throw new Error(`Incompatible SerpAPI usage schema: ${object.name}`);
      }
    }
  });
}

module.exports = initializeSerpApiUsage;
