const { runLedgerTransaction } = require("../db/ledgerConnection");

const APPLICATION_BUDGET = 200;
const CURRENT_TIME_SQL = "SELECT CAST(strftime('%s', 'now') AS INTEGER) AS now";

function requireIdentifier(name, value) {
  if (typeof value !== "string" || !/[^ \t\n\v\f\r]/.test(value)) {
    throw new TypeError(`${name} must be a nonblank string.`);
  }
}

function validateIdentity(identity) {
  let available = true;
  for (const [name, value] of Object.entries(identity)) {
    if (value === undefined || value === null) available = false;
    else requireIdentifier(name, value);
  }
  return available;
}

function periodResult(status, period) {
  return {
    status,
    period: {
      periodId: period.id,
      accountScope: period.account_scope,
      providerPeriodKey: period.provider_period_key,
      applicationBudget: period.application_budget,
      state: period.state,
      createdAt: period.created_at,
      providerPeriodStartAt: period.provider_period_start_at,
      providerPeriodEndAt: period.provider_period_end_at,
    },
  };
}

async function createOpenUsagePeriod({
  periodId,
  accountScope,
  providerPeriodKey,
  providerPeriodStartAt = null,
  providerPeriodEndAt = null,
} = {}) {
  const identityAvailable = validateIdentity({ periodId, accountScope, providerPeriodKey });
  for (const [name, value] of Object.entries({ providerPeriodStartAt, providerPeriodEndAt })) {
    if (value !== null && !Number.isSafeInteger(value)) {
      throw new TypeError(`${name} must be null or a safe-integer Unix timestamp in seconds.`);
    }
  }
  if (
    providerPeriodStartAt !== null && providerPeriodEndAt !== null
    && providerPeriodEndAt <= providerPeriodStartAt
  ) {
    throw new RangeError("Provider period end must be greater than its start.");
  }
  if (!identityAvailable) {
    return { status: "rejected", reason: "period_identity_unavailable" };
  }

  return runLedgerTransaction(async (sql) => {
    const { now } = await sql.get(CURRENT_TIME_SQL);
    const existing = await sql.get(
      "SELECT * FROM serpapi_usage_periods WHERE id = ?", [periodId],
    );
    if (existing) {
      if (existing.account_scope !== accountScope || existing.provider_period_key !== providerPeriodKey) {
        return { status: "rejected", reason: "period_conflict" };
      }
      if (existing.state === "closed") {
        return { status: "rejected", reason: "period_closed" };
      }
      if (
        existing.application_budget !== APPLICATION_BUDGET
        || existing.provider_period_start_at !== providerPeriodStartAt
        || existing.provider_period_end_at !== providerPeriodEndAt
      ) {
        return { status: "rejected", reason: "period_conflict" };
      }
      return periodResult("existing", existing);
    }

    const cycle = await sql.get(
      "SELECT state FROM serpapi_usage_periods WHERE account_scope = ? AND provider_period_key = ?",
      [accountScope, providerPeriodKey],
    );
    if (cycle) {
      return {
        status: "rejected",
        reason: cycle.state === "closed" ? "period_closed" : "period_conflict",
      };
    }
    const open = await sql.get(
      "SELECT id FROM serpapi_usage_periods WHERE account_scope = ? AND state = ?",
      [accountScope, "open"],
    );
    if (open) return { status: "rejected", reason: "open_period_conflict" };

    await sql.run(
      `INSERT INTO serpapi_usage_periods (
        id, account_scope, provider_period_key, application_budget, state,
        created_at, provider_period_start_at, provider_period_end_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [periodId, accountScope, providerPeriodKey, APPLICATION_BUDGET, "open",
        now, providerPeriodStartAt, providerPeriodEndAt],
    );
    return periodResult("created", {
      id: periodId,
      account_scope: accountScope,
      provider_period_key: providerPeriodKey,
      application_budget: APPLICATION_BUDGET,
      state: "open",
      created_at: now,
      provider_period_start_at: providerPeriodStartAt,
      provider_period_end_at: providerPeriodEndAt,
    });
  });
}

async function reserveCredit({
  operationId,
  periodId,
  accountScope,
  providerPeriodKey,
  requestFingerprint,
  reservationTtlSeconds,
} = {}) {
  requireIdentifier("operationId", operationId);
  requireIdentifier("requestFingerprint", requestFingerprint);
  const identityAvailable = validateIdentity({ periodId, accountScope, providerPeriodKey });
  if (!Number.isSafeInteger(reservationTtlSeconds) || reservationTtlSeconds <= 0) {
    throw new TypeError("reservationTtlSeconds must be a positive safe integer.");
  }
  if (!identityAvailable) {
    return { status: "rejected", reason: "period_identity_unavailable" };
  }

  return runLedgerTransaction(async (sql) => {
    const { now } = await sql.get(CURRENT_TIME_SQL);
    const period = await sql.get(
      "SELECT * FROM serpapi_usage_periods WHERE id = ?", [periodId],
    );
    if (!period) return { status: "rejected", reason: "period_missing" };
    if (period.account_scope !== accountScope || period.provider_period_key !== providerPeriodKey) {
      return { status: "rejected", reason: "period_mismatch" };
    }
    if (period.state !== "open") return { status: "rejected", reason: "period_closed" };

    const existing = await sql.get(
      "SELECT * FROM serpapi_usage_operations WHERE id = ?", [operationId],
    );
    if (existing) {
      if (
        existing.period_id !== periodId
        || existing.request_fingerprint !== requestFingerprint
        || existing.reservation_expires_at - existing.reserved_at !== reservationTtlSeconds
      ) {
        return { status: "rejected", reason: "operation_conflict" };
      }
      return {
        status: "rejected",
        reason: "operation_exists",
        operationId,
        periodId,
        state: existing.state,
        reservedAt: existing.reserved_at,
        reservationExpiresAt: existing.reservation_expires_at,
        dispatchAuthorizedAt: existing.dispatch_authorized_at,
        resolvedAt: existing.resolved_at,
      };
    }

    // Expiry alone is not a release; all unreleased reservations retain exposure.
    const { exposure } = await sql.get(
      `SELECT COUNT(*) AS exposure FROM serpapi_usage_operations
       WHERE period_id = ? AND state IN (?, ?, ?, ?)`,
      [periodId, "reserved", "dispatch_authorized", "uncertain", "billable"],
    );
    const remainingCapacity = Math.max(0, period.application_budget - exposure);
    if (remainingCapacity === 0) {
      return {
        status: "rejected", reason: "capacity_exhausted", periodId,
        applicationBudget: period.application_budget, exposure, remainingCapacity,
      };
    }

    const reservationExpiresAt = now + reservationTtlSeconds;
    if (!Number.isSafeInteger(reservationExpiresAt)) {
      throw new RangeError("Reservation expiry exceeds the safe-integer timestamp range.");
    }
    await sql.run(
      `INSERT INTO serpapi_usage_operations (
        id, period_id, request_fingerprint, state, reserved_at, reservation_expires_at,
        dispatch_authorized_at, resolved_at, provider_search_id, provider_status,
        outcome_classification
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
      [operationId, periodId, requestFingerprint, "reserved", now, reservationExpiresAt],
    );
    return {
      status: "reserved", operationId, periodId, reservedAt: now,
      reservationExpiresAt, exposure: exposure + 1,
      remainingCapacity: remainingCapacity - 1,
    };
  });
}

const OUTCOME_STATES = new Map([
  ["provider_success_results", "billable"],
  ["provider_success_empty", "billable"],
  ["transport_timeout", "uncertain"],
  ["transport_failure", "uncertain"],
  ["request_aborted_unknown", "uncertain"],
  ["provider_response_unclassifiable", "uncertain"],
  ["provider_outcome_pending", "uncertain"],
  ["provider_outcome_unknown", "uncertain"],
]);
const RELEASE_REASONS = new Set([
  "cancelled_before_authorization",
  "expired_before_authorization",
]);

function lifecycleRejection(reason) {
  return { status: "rejected", reason, dispatchAllowed: false };
}

function lifecycleResult(status, operation) {
  return {
    status,
    operationId: operation.id,
    periodId: operation.period_id,
    state: operation.state,
    dispatchAuthorizedAt: operation.dispatch_authorized_at,
    resolvedAt: operation.resolved_at,
    classification: operation.outcome_classification,
    providerSearchId: operation.provider_search_id,
    providerStatus: operation.provider_status,
    dispatchAllowed: false,
  };
}

// All lifecycle methods check period existence, identity, operation, then period binding.
async function readLifecycleOperation(sql, operationId, periodId, accountScope, providerPeriodKey) {
  const period = await sql.get("SELECT * FROM serpapi_usage_periods WHERE id = ?", [periodId]);
  if (!period) return { reason: "period_missing" };
  if (period.account_scope !== accountScope || period.provider_period_key !== providerPeriodKey) {
    return { reason: "period_mismatch" };
  }
  const operation = await sql.get("SELECT * FROM serpapi_usage_operations WHERE id = ?", [operationId]);
  if (!operation) return { reason: "operation_missing" };
  if (operation.period_id !== periodId) return { reason: "period_mismatch" };
  return { period, operation };
}

function requireSingleLifecycleChange(result) {
  if (result.changes !== 1) {
    throw new Error("Ledger lifecycle transition must update exactly one operation.");
  }
}

async function authorizeDispatch({ operationId, periodId, accountScope, providerPeriodKey } = {}) {
  requireIdentifier("operationId", operationId);
  if (!validateIdentity({ periodId, accountScope, providerPeriodKey })) {
    return lifecycleRejection("period_identity_unavailable");
  }

  return runLedgerTransaction(async (sql) => {
    const { now } = await sql.get(CURRENT_TIME_SQL);
    const { period, operation, reason } = await readLifecycleOperation(
      sql, operationId, periodId, accountScope, providerPeriodKey,
    );
    if (reason) return lifecycleRejection(reason);
    if (period.state !== "open") return lifecycleRejection("period_closed");
    if (period.provider_period_start_at !== null && now < period.provider_period_start_at) {
      return lifecycleRejection("period_not_started");
    }
    if (period.provider_period_end_at !== null && now >= period.provider_period_end_at) {
      return lifecycleRejection("period_ended");
    }
    if (operation.state === "dispatch_authorized") return lifecycleRejection("already_authorized");
    if (operation.state === "uncertain") return lifecycleRejection("operation_uncertain");
    if (operation.state === "billable" || operation.state === "released") {
      return lifecycleRejection("operation_terminal");
    }
    if (
      operation.state !== "reserved" || operation.dispatch_authorized_at !== null
      || operation.resolved_at !== null
    ) {
      return lifecycleRejection("invalid_operation_state");
    }
    if (operation.provider_search_id !== null || operation.provider_status !== null) {
      return lifecycleRejection("evidence_conflict");
    }
    if (now < operation.reserved_at) return lifecycleRejection("clock_regression");
    if (now >= operation.reservation_expires_at) return lifecycleRejection("reservation_expired");

    requireSingleLifecycleChange(await sql.run(
      `UPDATE serpapi_usage_operations SET state = ?, dispatch_authorized_at = ?
       WHERE id = ? AND period_id = ? AND state = ?
         AND dispatch_authorized_at IS NULL AND resolved_at IS NULL
         AND reserved_at <= ? AND reservation_expires_at > ?`,
      ["dispatch_authorized", now, operationId, periodId, "reserved", now, now],
    ));
    return {
      status: "authorized", operationId, periodId,
      dispatchAuthorizedAt: now, dispatchAllowed: true,
    };
  });
}

async function recordProviderOutcome({
  operationId,
  periodId,
  accountScope,
  providerPeriodKey,
  classification,
  providerSearchId = null,
  providerStatus = null,
} = {}) {
  requireIdentifier("operationId", operationId);
  const identityAvailable = validateIdentity({ periodId, accountScope, providerPeriodKey });
  const target = OUTCOME_STATES.get(classification);
  if (!target) throw new TypeError("Unsupported provider outcome classification.");
  // Only opaque IDs and status labels are accepted, not URLs, errors or response objects.
  if (providerSearchId !== null && (
    typeof providerSearchId !== "string" || providerSearchId.length === 0
    || providerSearchId.length > 128 || /[^A-Za-z0-9_-]/.test(providerSearchId)
  )) {
    throw new TypeError("providerSearchId must be null or an opaque token of at most 128 characters.");
  }
  if (providerStatus !== null && (
    typeof providerStatus !== "string" || !/^[A-Za-z]/.test(providerStatus)
    || providerStatus.length > 64 || /[^A-Za-z0-9_-]/.test(providerStatus)
  )) {
    throw new TypeError("providerStatus must be null or a status label of at most 64 characters.");
  }
  if (!identityAvailable) return lifecycleRejection("period_identity_unavailable");

  return runLedgerTransaction(async (sql) => {
    const { now } = await sql.get(CURRENT_TIME_SQL);
    const { operation, reason } = await readLifecycleOperation(
      sql, operationId, periodId, accountScope, providerPeriodKey,
    );
    if (reason) return lifecycleRejection(reason);
    if (operation.state === "released") return lifecycleRejection("terminal_contradiction");

    const identical = operation.state === target
      && operation.outcome_classification === classification
      && operation.provider_search_id === providerSearchId
      && operation.provider_status === providerStatus;
    if (identical) return lifecycleResult("unchanged", operation);
    if (operation.state === "billable") return lifecycleRejection("terminal_conflict");
    if (operation.state !== "dispatch_authorized" && operation.state !== "uncertain") {
      return lifecycleRejection("not_authorized");
    }
    if (operation.provider_search_id !== null && operation.provider_search_id !== providerSearchId) {
      return lifecycleRejection("evidence_conflict");
    }
    if (operation.state === "uncertain" && target === "uncertain") {
      return lifecycleRejection("outcome_conflict");
    }
    if (now < operation.reserved_at || now < operation.dispatch_authorized_at) {
      return lifecycleRejection("clock_regression");
    }

    const resolvedAt = target === "billable" ? now : null;
    requireSingleLifecycleChange(await sql.run(
      `UPDATE serpapi_usage_operations
       SET state = ?, outcome_classification = ?, provider_search_id = ?,
           provider_status = ?, resolved_at = ?
       WHERE id = ? AND period_id = ? AND state = ?
         AND dispatch_authorized_at IS NOT NULL AND resolved_at IS NULL`,
      [target, classification, providerSearchId, providerStatus, resolvedAt,
        operationId, periodId, operation.state],
    ));
    return lifecycleResult("recorded", {
      ...operation, state: target, outcome_classification: classification,
      provider_search_id: providerSearchId, provider_status: providerStatus, resolved_at: resolvedAt,
    });
  });
}

async function releaseUndispatchedReservation({
  operationId, periodId, accountScope, providerPeriodKey, reason,
} = {}) {
  requireIdentifier("operationId", operationId);
  const identityAvailable = validateIdentity({ periodId, accountScope, providerPeriodKey });
  if (!RELEASE_REASONS.has(reason)) throw new TypeError("Unsupported reservation release reason.");
  if (!identityAvailable) return lifecycleRejection("period_identity_unavailable");

  return runLedgerTransaction(async (sql) => {
    const { now } = await sql.get(CURRENT_TIME_SQL);
    const { operation, reason: lookupReason } = await readLifecycleOperation(
      sql, operationId, periodId, accountScope, providerPeriodKey,
    );
    if (lookupReason) return lifecycleRejection(lookupReason);
    if (operation.state === "released") {
      if (
        operation.outcome_classification === reason && operation.dispatch_authorized_at === null
        && operation.provider_search_id === null && operation.provider_status === null
      ) {
        return lifecycleResult("unchanged", operation);
      }
      return lifecycleRejection("release_conflict");
    }
    if (
      operation.state !== "reserved" || operation.dispatch_authorized_at !== null
      || operation.resolved_at !== null
    ) {
      return lifecycleRejection("not_reserved");
    }
    if (operation.provider_search_id !== null || operation.provider_status !== null) {
      return lifecycleRejection("evidence_conflict");
    }
    if (now < operation.reserved_at) return lifecycleRejection("clock_regression");
    if (reason === "expired_before_authorization" && now < operation.reservation_expires_at) {
      return lifecycleRejection("not_expired");
    }
    requireSingleLifecycleChange(await sql.run(
      `UPDATE serpapi_usage_operations SET state = ?, outcome_classification = ?, resolved_at = ?
       WHERE id = ? AND period_id = ? AND state = ?
         AND dispatch_authorized_at IS NULL AND resolved_at IS NULL AND reserved_at <= ?
         AND (? = ? OR reservation_expires_at <= ?)`,
      ["released", reason, now, operationId, periodId, "reserved", now,
        reason, "cancelled_before_authorization", now],
    ));
    return lifecycleResult("released", {
      ...operation, state: "released", outcome_classification: reason, resolved_at: now,
    });
  });
}

module.exports = {
  createOpenUsagePeriod,
  reserveCredit,
  authorizeDispatch,
  recordProviderOutcome,
  releaseUndispatchedReservation,
};
