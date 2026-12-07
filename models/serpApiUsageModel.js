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

module.exports = { createOpenUsagePeriod, reserveCredit };
