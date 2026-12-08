const { runLedgerTransaction } = require("./ledgerConnection");

const SNAPSHOT_TABLE = "serpapi_account_snapshots";
const SNAPSHOT_SCHEMA_MARKER = "serpapi_account_snapshots_schema_v1";
const MAX_SAFE_INTEGER = 9007199254740991;
const WHITESPACE = "char(9, 10, 11, 12, 13, 32)";
const SNAPSHOT_ERROR_CLASSES = [
  "missing_credentials",
  "http_error",
  "timeout",
  "network_error",
  "malformed_response",
  "incomplete_response",
  "unexpected_error",
];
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
    name: SNAPSHOT_TABLE,
    sql: `CREATE TABLE IF NOT EXISTS serpapi_account_snapshots (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE
        CHECK (length(trim(event_id, ${WHITESPACE})) > 0),
      observation_id TEXT NOT NULL
        CHECK (length(trim(observation_id, ${WHITESPACE})) > 0),
      account_scope TEXT NOT NULL
        CHECK (length(trim(account_scope, ${WHITESPACE})) > 0),
      status TEXT NOT NULL
        CHECK (status IN ('in_progress', 'complete', 'incomplete', 'malformed', 'failed')),
      request_started_at_ms INTEGER NOT NULL
        CHECK (
          typeof(request_started_at_ms) = 'integer'
          AND request_started_at_ms >= 0
          AND request_started_at_ms <= ${MAX_SAFE_INTEGER}
        ),
      response_received_at_ms INTEGER
        CHECK (
          response_received_at_ms IS NULL OR (
            typeof(response_received_at_ms) = 'integer'
            AND response_received_at_ms >= 0
            AND response_received_at_ms <= ${MAX_SAFE_INTEGER}
          )
        ),
      completed_at_ms INTEGER
        CHECK (
          completed_at_ms IS NULL OR (
            typeof(completed_at_ms) = 'integer'
            AND completed_at_ms >= 0
            AND completed_at_ms <= ${MAX_SAFE_INTEGER}
          )
        ),
      account_id TEXT
        CHECK (account_id IS NULL OR length(trim(account_id, ${WHITESPACE})) > 0),
      plan_searches_left INTEGER
        CHECK (
          plan_searches_left IS NULL OR (
            typeof(plan_searches_left) = 'integer'
            AND plan_searches_left >= 0
            AND plan_searches_left <= ${MAX_SAFE_INTEGER}
          )
        ),
      total_searches_left INTEGER
        CHECK (
          total_searches_left IS NULL OR (
            typeof(total_searches_left) = 'integer'
            AND total_searches_left >= 0
            AND total_searches_left <= ${MAX_SAFE_INTEGER}
          )
        ),
      this_month_usage INTEGER
        CHECK (
          this_month_usage IS NULL OR (
            typeof(this_month_usage) = 'integer'
            AND this_month_usage >= 0
            AND this_month_usage <= ${MAX_SAFE_INTEGER}
          )
        ),
      this_hour_searches INTEGER
        CHECK (
          this_hour_searches IS NULL OR (
            typeof(this_hour_searches) = 'integer'
            AND this_hour_searches >= 0
            AND this_hour_searches <= ${MAX_SAFE_INTEGER}
          )
        ),
      last_hour_searches INTEGER
        CHECK (
          last_hour_searches IS NULL OR (
            typeof(last_hour_searches) = 'integer'
            AND last_hour_searches >= 0
            AND last_hour_searches <= ${MAX_SAFE_INTEGER}
          )
        ),
      account_rate_limit_per_hour INTEGER
        CHECK (
          account_rate_limit_per_hour IS NULL OR (
            typeof(account_rate_limit_per_hour) = 'integer'
            AND account_rate_limit_per_hour >= 0
            AND account_rate_limit_per_hour <= ${MAX_SAFE_INTEGER}
          )
        ),
      plan_renewal_date TEXT,
      error_class TEXT
        CHECK (
          error_class IS NULL OR error_class IN (
            ${SNAPSHOT_ERROR_CLASSES.map((value) => `'${value}'`).join(", ")}
          )
        ),
      CHECK (
        response_received_at_ms IS NULL
        OR response_received_at_ms >= request_started_at_ms
      ),
      CHECK (
        response_received_at_ms IS NULL OR completed_at_ms IS NULL
        OR completed_at_ms >= response_received_at_ms
      ),
      CHECK (
        (status = 'in_progress'
          AND response_received_at_ms IS NULL AND completed_at_ms IS NULL
          AND account_id IS NULL AND plan_searches_left IS NULL
          AND total_searches_left IS NULL AND this_month_usage IS NULL
          AND this_hour_searches IS NULL AND last_hour_searches IS NULL
          AND account_rate_limit_per_hour IS NULL AND plan_renewal_date IS NULL
          AND error_class IS NULL)
        OR
        (status = 'complete'
          AND response_received_at_ms IS NOT NULL AND completed_at_ms IS NOT NULL
          AND total_searches_left IS NOT NULL AND this_month_usage IS NOT NULL
          AND error_class IS NULL)
        OR
        (status = 'incomplete'
          AND response_received_at_ms IS NOT NULL AND completed_at_ms IS NOT NULL
          AND account_id IS NULL AND plan_searches_left IS NULL
          AND total_searches_left IS NULL AND this_month_usage IS NULL
          AND this_hour_searches IS NULL AND last_hour_searches IS NULL
          AND account_rate_limit_per_hour IS NULL AND plan_renewal_date IS NULL
          AND error_class = 'incomplete_response')
        OR
        (status = 'malformed'
          AND response_received_at_ms IS NOT NULL AND completed_at_ms IS NOT NULL
          AND account_id IS NULL AND plan_searches_left IS NULL
          AND total_searches_left IS NULL AND this_month_usage IS NULL
          AND this_hour_searches IS NULL AND last_hour_searches IS NULL
          AND account_rate_limit_per_hour IS NULL AND plan_renewal_date IS NULL
          AND error_class = 'malformed_response')
        OR
        (status = 'failed'
          AND completed_at_ms IS NOT NULL
          AND account_id IS NULL AND plan_searches_left IS NULL
          AND total_searches_left IS NULL AND this_month_usage IS NULL
          AND this_hour_searches IS NULL AND last_hour_searches IS NULL
          AND account_rate_limit_per_hour IS NULL AND plan_renewal_date IS NULL
          AND error_class IN (
            'missing_credentials', 'http_error', 'timeout',
            'network_error', 'unexpected_error'
          ))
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
  {
    name: "serpapi_account_snapshots_observation_start",
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS serpapi_account_snapshots_observation_start
      ON serpapi_account_snapshots (observation_id) WHERE status = 'in_progress'`,
  },
  {
    name: "serpapi_account_snapshots_observation_terminal",
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS serpapi_account_snapshots_observation_terminal
      ON serpapi_account_snapshots (observation_id)
      WHERE status IN ('complete', 'incomplete', 'malformed', 'failed')`,
  },
  {
    name: "serpapi_account_snapshots_latest_complete",
    sql: `CREATE INDEX IF NOT EXISTS serpapi_account_snapshots_latest_complete
      ON serpapi_account_snapshots (
        account_scope, response_received_at_ms DESC, sequence DESC
      ) WHERE status = 'complete'`,
  },
  {
    name: "serpapi_account_snapshots_account_history",
    sql: `CREATE INDEX IF NOT EXISTS serpapi_account_snapshots_account_history
      ON serpapi_account_snapshots (account_scope, sequence DESC)`,
  },
  {
    name: "serpapi_account_snapshots_start_once",
    sql: `CREATE TRIGGER IF NOT EXISTS serpapi_account_snapshots_start_once
      BEFORE INSERT ON serpapi_account_snapshots
      WHEN NEW.status = 'in_progress'
        AND EXISTS (
          SELECT 1 FROM serpapi_account_snapshots
          WHERE observation_id = NEW.observation_id
        )
      BEGIN
        SELECT RAISE(ABORT, 'snapshot observation already exists');
      END`,
  },
  {
    name: "serpapi_account_snapshots_terminal_requires_start",
    sql: `CREATE TRIGGER IF NOT EXISTS serpapi_account_snapshots_terminal_requires_start
      BEFORE INSERT ON serpapi_account_snapshots
      WHEN NEW.status IN ('complete', 'incomplete', 'malformed', 'failed')
        AND NOT EXISTS (
          SELECT 1 FROM serpapi_account_snapshots
          WHERE observation_id = NEW.observation_id
            AND account_scope = NEW.account_scope
            AND request_started_at_ms = NEW.request_started_at_ms
            AND status = 'in_progress'
        )
      BEGIN
        SELECT RAISE(ABORT, 'snapshot terminal event requires matching start');
      END`,
  },
  {
    name: "serpapi_account_snapshots_no_update",
    sql: `CREATE TRIGGER IF NOT EXISTS serpapi_account_snapshots_no_update
      BEFORE UPDATE ON serpapi_account_snapshots
      BEGIN
        SELECT RAISE(ABORT, 'snapshot events are append-only');
      END`,
  },
  {
    name: "serpapi_account_snapshots_no_delete",
    sql: `CREATE TRIGGER IF NOT EXISTS serpapi_account_snapshots_no_delete
      BEFORE DELETE ON serpapi_account_snapshots
      BEGIN
        SELECT RAISE(ABORT, 'snapshot events are append-only');
      END`,
  },
  {
    // Marks the snapshot schema without changing ledger operation behavior.
    name: SNAPSHOT_SCHEMA_MARKER,
    sql: `CREATE TRIGGER IF NOT EXISTS ${SNAPSHOT_SCHEMA_MARKER}
      AFTER INSERT ON serpapi_usage_operations
      WHEN 0
      BEGIN
        SELECT 1;
      END`,
  },
];

function normalizeDefinition(sql) {
  return sql.replace(/\bIF NOT EXISTS\b/gi, "").replace(/\s+/g, " ").trim();
}

function incompatibleSchema(name) {
  return new Error(`Incompatible SerpAPI usage schema: ${name}`);
}

async function requireExistingDefinitions(sql, requiredDefinitions) {
  for (const definition of requiredDefinitions) {
    const object = await sql.get(
      "SELECT type, sql FROM sqlite_master WHERE name = ?",
      [definition.name],
    );
    if (!object) throw incompatibleSchema(definition.name);
  }
}

async function verifyExistingSchemaGeneration(sql) {
  const [periods, operations, snapshots, marker] = await Promise.all([
    sql.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [
      "serpapi_usage_periods",
    ]),
    sql.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [
      "serpapi_usage_operations",
    ]),
    sql.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [
      SNAPSHOT_TABLE,
    ]),
    sql.get("SELECT name FROM sqlite_master WHERE name = ?", [
      SNAPSHOT_SCHEMA_MARKER,
    ]),
  ]);

  if (snapshots || marker) {
    await requireExistingDefinitions(sql, definitions);
    return;
  }

  if (periods || operations) {
    const legacyDefinitions = definitions.filter(
      ({ name }) =>
        name.startsWith("serpapi_usage_periods") ||
        name.startsWith("serpapi_usage_operations"),
    );
    await requireExistingDefinitions(sql, legacyDefinitions);
  }
}

async function initializeSerpApiUsage() {
  await runLedgerTransaction(async (sql) => {
    await verifyExistingSchemaGeneration(sql);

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
       WHERE tbl_name IN (?, ?, ?)`,
      ["serpapi_usage_periods", "serpapi_usage_operations", SNAPSHOT_TABLE],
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
