const { runLedgerTransaction } = require("../db/ledgerConnection");

const START_KEYS = new Set([
  "eventId",
  "observationId",
  "accountScope",
  "requestStartedAtMs",
]);
const FINALIZE_KEYS = new Set([
  "eventId",
  "observationId",
  "accountScope",
  "requestStartedAtMs",
  "status",
  "responseReceivedAtMs",
  "completedAtMs",
  "accountId",
  "planSearchesLeft",
  "totalSearchesLeft",
  "thisMonthUsage",
  "thisHourSearches",
  "lastHourSearches",
  "accountRateLimitPerHour",
  "planRenewalDate",
  "errorClass",
]);
const HISTORY_OPTIONS = new Set(["limit", "beforeSequence"]);
const TERMINAL_STATUSES = new Set(["complete", "incomplete", "malformed", "failed"]);
const METRIC_FIELDS = Object.freeze([
  ["planSearchesLeft", "plan_searches_left"],
  ["totalSearchesLeft", "total_searches_left"],
  ["thisMonthUsage", "this_month_usage"],
  ["thisHourSearches", "this_hour_searches"],
  ["lastHourSearches", "last_hour_searches"],
  ["accountRateLimitPerHour", "account_rate_limit_per_hour"],
]);
const OPTIONAL_ACCOUNT_FIELDS = Object.freeze([
  "accountId",
  ...METRIC_FIELDS.map(([name]) => name),
  "planRenewalDate",
]);
const ERROR_CLASSES = new Set([
  "missing_credentials",
  "http_error",
  "timeout",
  "network_error",
  "malformed_response",
  "incomplete_response",
  "unexpected_error",
]);
const FAILED_ERROR_CLASSES = new Set([
  "missing_credentials",
  "http_error",
  "timeout",
  "network_error",
  "unexpected_error",
]);
const SNAPSHOT_COLUMNS = `sequence, event_id, observation_id, account_scope, status,
  request_started_at_ms, response_received_at_ms, completed_at_ms, account_id,
  plan_searches_left, total_searches_left, this_month_usage, this_hour_searches,
  last_hour_searches, account_rate_limit_per_hour, plan_renewal_date, error_class`;
const WHITESPACE_ONLY = /^[ \t\n\v\f\r]*$/;

function assertRecord(input, name) {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(input))
  ) {
    throw new TypeError(`${name} must be a plain object.`);
  }
}

function assertAllowedKeys(input, allowedKeys, name) {
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      throw new TypeError(`${name} contains an unsupported field.`);
    }
  }
}

function requiredValue(input, name) {
  if (!Object.hasOwn(input, name) || input[name] === undefined) {
    throw new TypeError(`${name} is required.`);
  }
  return input[name];
}

function requireIdentifier(name, value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    WHITESPACE_ONLY.test(value)
  ) {
    throw new TypeError(`${name} must be a nonblank string.`);
  }
  return value;
}

function requireSafeTimestamp(name, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a nonnegative safe-integer timestamp in milliseconds.`);
  }
  return value;
}

function optionalAccountValue(input, name, validate) {
  if (!Object.hasOwn(input, name)) return null;
  const value = input[name];
  if (value === undefined) {
    throw new TypeError(`${name} must be omitted or have a valid value.`);
  }
  return value === null ? null : validate(name, value);
}

function requireMetric(name, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a nonnegative safe integer.`);
  }
  return value;
}

function requireAccountId(name, value) {
  if (typeof value === "string") {
    if (value.trim().length === 0) {
      throw new TypeError(`${name} must be a nonblank string or nonnegative safe integer.`);
    }
    return value;
  }
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  throw new TypeError(`${name} must be a nonblank string or nonnegative safe integer.`);
}

function isValidRenewalDate(value) {
  if (typeof value !== "string") return false;

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  const dateTime =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  if (!dateTime) return false;

  const date = value.slice(0, 10);
  const parsedDate = new Date(`${date}T00:00:00.000Z`);
  return (
    Number.isFinite(parsedDate.getTime()) &&
    parsedDate.toISOString().slice(0, 10) === date &&
    Number.isFinite(Date.parse(value))
  );
}

function requireRenewalDate(name, value) {
  if (!isValidRenewalDate(value)) {
    throw new TypeError(`${name} must be a valid Account API date or date-time string.`);
  }
  return value;
}

function requiredInput(input, allowedKeys, name, fields) {
  assertRecord(input, name);
  assertAllowedKeys(input, allowedKeys, name);
  for (const field of fields) requiredValue(input, field);
}

function validateStartInput(input) {
  requiredInput(input, START_KEYS, "input", [
    "eventId",
    "observationId",
    "accountScope",
    "requestStartedAtMs",
  ]);
  return {
    eventId: requireIdentifier("eventId", input.eventId),
    observationId: requireIdentifier("observationId", input.observationId),
    accountScope: requireIdentifier("accountScope", input.accountScope),
    requestStartedAtMs: requireSafeTimestamp(
      "requestStartedAtMs",
      input.requestStartedAtMs,
    ),
  };
}

function validateFinalizationInput(input) {
  requiredInput(input, FINALIZE_KEYS, "input", [
    "eventId",
    "observationId",
    "accountScope",
    "requestStartedAtMs",
    "status",
    "responseReceivedAtMs",
    "completedAtMs",
    "errorClass",
  ]);

  const status = input.status;
  if (typeof status !== "string" || !TERMINAL_STATUSES.has(status)) {
    throw new TypeError("status must be a supported terminal status.");
  }

  const eventId = requireIdentifier("eventId", input.eventId);
  const observationId = requireIdentifier("observationId", input.observationId);
  const accountScope = requireIdentifier("accountScope", input.accountScope);
  const requestStartedAtMs = requireSafeTimestamp(
    "requestStartedAtMs",
    input.requestStartedAtMs,
  );
  const completedAtMs = requireSafeTimestamp("completedAtMs", input.completedAtMs);
  let responseReceivedAtMs;

  if (input.responseReceivedAtMs === null && status === "failed") {
    responseReceivedAtMs = null;
  } else {
    responseReceivedAtMs = requireSafeTimestamp(
      "responseReceivedAtMs",
      input.responseReceivedAtMs,
    );
    if (responseReceivedAtMs < requestStartedAtMs) {
      throw new RangeError("responseReceivedAtMs must not precede requestStartedAtMs.");
    }
    if (completedAtMs < responseReceivedAtMs) {
      throw new RangeError("completedAtMs must not precede responseReceivedAtMs.");
    }
  }

  const errorClass = input.errorClass;
  if (status === "complete" && errorClass !== null) {
    throw new TypeError("complete observations require a null errorClass.");
  }
  if (
    status === "incomplete" &&
    errorClass !== "incomplete_response"
  ) {
    throw new TypeError("incomplete observations require errorClass incomplete_response.");
  }
  if (status === "malformed" && errorClass !== "malformed_response") {
    throw new TypeError("malformed observations require errorClass malformed_response.");
  }
  if (status === "failed" && !FAILED_ERROR_CLASSES.has(errorClass)) {
    throw new TypeError("failed observations require an allowed failure errorClass.");
  }
  if (typeof errorClass !== "string" && errorClass !== null) {
    throw new TypeError("errorClass must be a string or null.");
  }
  if (errorClass !== null && !ERROR_CLASSES.has(errorClass)) {
    throw new TypeError("errorClass is not allowed.");
  }

  const accountId = optionalAccountValue(input, "accountId", requireAccountId);
  const planRenewalDate = optionalAccountValue(
    input,
    "planRenewalDate",
    requireRenewalDate,
  );
  const metrics = {};
  for (const [name] of METRIC_FIELDS) {
    metrics[name] = optionalAccountValue(input, name, requireMetric);
  }

  if (status === "complete") {
    for (const name of ["totalSearchesLeft", "thisMonthUsage"]) {
      if (!Object.hasOwn(input, name) || input[name] === null) {
        throw new TypeError(`complete observations require ${name}.`);
      }
    }
  } else {
    const nonNullAccountField = OPTIONAL_ACCOUNT_FIELDS.find(
      (name) => ({
        accountId,
        planRenewalDate,
        ...metrics,
      })[name] !== null,
    );
    if (nonNullAccountField) {
      throw new TypeError(`${status} observations cannot include ${nonNullAccountField}.`);
    }
  }

  return {
    eventId,
    observationId,
    accountScope,
    requestStartedAtMs,
    status,
    responseReceivedAtMs,
    completedAtMs,
    accountId,
    ...metrics,
    planRenewalDate,
    errorClass,
  };
}

function normalizeEvent(row) {
  return {
    sequence: row.sequence,
    eventId: row.event_id,
    observationId: row.observation_id,
    accountScope: row.account_scope,
    status: row.status,
    requestStartedAtMs: row.request_started_at_ms,
    responseReceivedAtMs: row.response_received_at_ms,
    completedAtMs: row.completed_at_ms,
    accountId: row.account_id,
    planSearchesLeft: row.plan_searches_left,
    totalSearchesLeft: row.total_searches_left,
    thisMonthUsage: row.this_month_usage,
    thisHourSearches: row.this_hour_searches,
    lastHourSearches: row.last_hour_searches,
    accountRateLimitPerHour: row.account_rate_limit_per_hour,
    planRenewalDate: row.plan_renewal_date,
    errorClass: row.error_class,
  };
}

function lifecycleRejection(reason, observationId) {
  return { status: "rejected", reason, observationId };
}

async function startAccountObservation(input) {
  const observation = validateStartInput(input);

  return runLedgerTransaction(async (sql) => {
    const existing = await sql.get(
      `SELECT event_id, observation_id FROM serpapi_account_snapshots
       WHERE event_id = ? OR observation_id = ? LIMIT 1`,
      [observation.eventId, observation.observationId],
    );
    if (existing?.event_id === observation.eventId) {
      return lifecycleRejection("event_id_conflict", observation.observationId);
    }
    if (existing) {
      return lifecycleRejection("observation_exists", observation.observationId);
    }

    await sql.run(
      `INSERT INTO serpapi_account_snapshots (
        event_id, observation_id, account_scope, status, request_started_at_ms,
        response_received_at_ms, completed_at_ms, account_id, plan_searches_left,
        total_searches_left, this_month_usage, this_hour_searches, last_hour_searches,
        account_rate_limit_per_hour, plan_renewal_date, error_class
      ) VALUES (?, ?, ?, 'in_progress', ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
      [
        observation.eventId,
        observation.observationId,
        observation.accountScope,
        observation.requestStartedAtMs,
      ],
    );
    return { status: "started", ...observation };
  });
}

async function finalizeAccountObservation(input) {
  const observation = validateFinalizationInput(input);

  return runLedgerTransaction(async (sql) => {
    const start = await sql.get(
      `SELECT event_id, observation_id, account_scope, request_started_at_ms
       FROM serpapi_account_snapshots
       WHERE observation_id = ? AND status = 'in_progress'`,
      [observation.observationId],
    );

    if (!start) {
      const terminal = await sql.get(
        `SELECT event_id FROM serpapi_account_snapshots
         WHERE observation_id = ?
           AND status IN ('complete', 'incomplete', 'malformed', 'failed')
         LIMIT 1`,
        [observation.observationId],
      );
      return lifecycleRejection(
        terminal ? "observation_already_finalized" : "observation_start_missing",
        observation.observationId,
      );
    }

    if (
      start.account_scope !== observation.accountScope ||
      start.request_started_at_ms !== observation.requestStartedAtMs
    ) {
      return lifecycleRejection(
        "observation_identity_mismatch",
        observation.observationId,
      );
    }

    const terminal = await sql.get(
      `SELECT event_id FROM serpapi_account_snapshots
       WHERE observation_id = ?
         AND status IN ('complete', 'incomplete', 'malformed', 'failed')
       LIMIT 1`,
      [observation.observationId],
    );
    if (terminal) {
      return lifecycleRejection(
        "observation_already_finalized",
        observation.observationId,
      );
    }

    const result = await sql.run(
      `INSERT INTO serpapi_account_snapshots (
        event_id, observation_id, account_scope, status, request_started_at_ms,
        response_received_at_ms, completed_at_ms, account_id, plan_searches_left,
        total_searches_left, this_month_usage, this_hour_searches, last_hour_searches,
        account_rate_limit_per_hour, plan_renewal_date, error_class
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        observation.eventId,
        start.observation_id,
        start.account_scope,
        observation.status,
        start.request_started_at_ms,
        observation.responseReceivedAtMs,
        observation.completedAtMs,
        observation.accountId,
        ...METRIC_FIELDS.map(([name]) => observation[name]),
        observation.planRenewalDate,
        observation.errorClass,
      ],
    );
    const [row] = await sql.all(
      `SELECT ${SNAPSHOT_COLUMNS} FROM serpapi_account_snapshots WHERE sequence = ?`,
      [result.lastID],
    );
    if (!row) throw new Error("Inserted snapshot event could not be read back.");

    return { status: "recorded", event: normalizeEvent(row) };
  });
}

function validateAccountScope(accountScope) {
  return requireIdentifier("accountScope", accountScope);
}

async function getLatestCompleteAccountSnapshot(accountScope) {
  const scope = validateAccountScope(accountScope);
  return runLedgerTransaction(async (sql) => {
    const row = await sql.get(
      `SELECT ${SNAPSHOT_COLUMNS} FROM serpapi_account_snapshots
       WHERE account_scope = ? AND status = 'complete'
       ORDER BY response_received_at_ms DESC, sequence DESC
       LIMIT 1`,
      [scope],
    );
    return row ? normalizeEvent(row) : null;
  });
}

function validateHistoryOptions(options) {
  if (options === undefined) options = {};
  assertRecord(options, "options");
  assertAllowedKeys(options, HISTORY_OPTIONS, "options");

  let limit = 50;
  if (Object.hasOwn(options, "limit")) {
    limit = requiredValue(options, "limit");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("limit must be a safe integer from 1 through 100.");
    }
  }

  let beforeSequence = null;
  if (Object.hasOwn(options, "beforeSequence")) {
    beforeSequence = requiredValue(options, "beforeSequence");
    if (!Number.isSafeInteger(beforeSequence) || beforeSequence < 1) {
      throw new TypeError("beforeSequence must be a positive safe integer.");
    }
  }
  return { limit, beforeSequence };
}

async function listAccountSnapshotEvents(accountScope, options) {
  const scope = validateAccountScope(accountScope);
  const { limit, beforeSequence } = validateHistoryOptions(options);
  return runLedgerTransaction(async (sql) => {
    const rows = beforeSequence === null
      ? await sql.all(
        `SELECT ${SNAPSHOT_COLUMNS} FROM serpapi_account_snapshots
         WHERE account_scope = ?
         ORDER BY sequence DESC LIMIT ?`,
        [scope, limit],
      )
      : await sql.all(
        `SELECT ${SNAPSHOT_COLUMNS} FROM serpapi_account_snapshots
         WHERE account_scope = ? AND sequence < ?
         ORDER BY sequence DESC LIMIT ?`,
        [scope, beforeSequence, limit],
      );
    return rows.map(normalizeEvent);
  });
}

module.exports = {
  startAccountObservation,
  finalizeAccountObservation,
  getLatestCompleteAccountSnapshot,
  listAccountSnapshotEvents,
};
