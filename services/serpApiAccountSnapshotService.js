const WHITESPACE_ONLY = /^[ \t\n\v\f\r]*$/;

function requireFunction(value, name) {
  if (typeof value !== "function") {
    throw new TypeError(`${name} must be a function.`);
  }
}

function requireDependencyObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object.`);
  }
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

function requireTimestamp(name, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a nonnegative safe-integer timestamp in milliseconds.`);
  }
  return value;
}

function snapshotObservationRejected(result) {
  const error = new Error(
    `Snapshot observation ${result.status === "rejected" ? "rejected" : "finalization rejected"}: ${result.reason}`,
  );
  error.status = "rejected";
  error.reason = result.reason;
  error.observationId = result.observationId;
  return error;
}

function createSerpApiAccountSnapshotService({
  accountClient,
  snapshotModel,
  getAccountScope,
  now = Date.now,
  createEventId,
  createObservationId,
} = {}) {
  requireDependencyObject(accountClient, "accountClient");
  requireDependencyObject(snapshotModel, "snapshotModel");
  requireFunction(accountClient.fetchAccount, "accountClient.fetchAccount");
  requireFunction(snapshotModel.startAccountObservation, "snapshotModel.startAccountObservation");
  requireFunction(snapshotModel.finalizeAccountObservation, "snapshotModel.finalizeAccountObservation");
  requireFunction(getAccountScope, "getAccountScope");
  requireFunction(now, "now");
  requireFunction(createEventId, "createEventId");
  requireFunction(createObservationId, "createObservationId");

  async function collectAccountSnapshot() {
    const accountScope = requireIdentifier("accountScope", getAccountScope());
    const eventId = requireIdentifier("eventId", createEventId());
    const observationId = requireIdentifier("observationId", createObservationId());
    const requestStartedAtMs = requireTimestamp("requestStartedAtMs", now());

    const start = await snapshotModel.startAccountObservation({
      eventId,
      observationId,
      accountScope,
      requestStartedAtMs,
    });
    if (!start || start.status !== "started") {
      throw snapshotObservationRejected(
        start || { status: "rejected", reason: "observation_start_rejected", observationId },
      );
    }

    let response;
    let responseReceivedAtMs;
    let status;
    let errorClass;

    try {
      response = await accountClient.fetchAccount();
      status = "complete";
      errorClass = null;
    } catch (error) {
      responseReceivedAtMs = null;
      if (error?.code === "incomplete_response") {
        status = "incomplete";
        errorClass = "incomplete_response";
      } else if (error?.code === "malformed_response") {
        status = "malformed";
        errorClass = "malformed_response";
      } else {
        status = "failed";
        const allowedFailureClasses = new Set([
          "missing_credentials",
          "http_error",
          "timeout",
          "network_error",
          "unexpected_error",
        ]);
        errorClass = typeof error?.code === "string" && allowedFailureClasses.has(error.code)
          ? error.code
          : "unexpected_error";
      }
    }

    if (status === "complete" || status === "incomplete" || status === "malformed") {
      responseReceivedAtMs = requireTimestamp("responseReceivedAtMs", now());
    }

    const completedAtMs = requireTimestamp("completedAtMs", now());
    if (responseReceivedAtMs !== null) {
      if (responseReceivedAtMs < requestStartedAtMs) {
        throw new RangeError("responseReceivedAtMs must not precede requestStartedAtMs.");
      }
      if (completedAtMs < responseReceivedAtMs) {
        throw new RangeError("completedAtMs must not precede responseReceivedAtMs.");
      }
    } else if (status !== "failed" && completedAtMs < requestStartedAtMs) {
      throw new RangeError("completedAtMs must not precede requestStartedAtMs.");
    }

    const terminal = {
      eventId,
      observationId,
      accountScope,
      requestStartedAtMs,
      status,
      responseReceivedAtMs,
      completedAtMs,
      errorClass,
    };

    if (status === "complete") {
      const metricNames = [
        "account_id",
        "plan_searches_left",
        "total_searches_left",
        "this_month_usage",
        "this_hour_searches",
        "last_hour_searches",
        "account_rate_limit_per_hour",
        "plan_renewal_date",
      ];
      const camelNames = {
        account_id: "accountId",
        plan_searches_left: "planSearchesLeft",
        total_searches_left: "totalSearchesLeft",
        this_month_usage: "thisMonthUsage",
        this_hour_searches: "thisHourSearches",
        last_hour_searches: "lastHourSearches",
        account_rate_limit_per_hour: "accountRateLimitPerHour",
        plan_renewal_date: "planRenewalDate",
      };
      for (const name of metricNames) {
        if (Object.hasOwn(response, name)) {
          terminal[camelNames[name]] = response[name];
        }
      }
    }

    const finalized = await snapshotModel.finalizeAccountObservation(terminal);
    if (!finalized || finalized.status !== "recorded") {
      throw snapshotObservationRejected(
        finalized || { status: "rejected", reason: "observation_finalize_rejected", observationId },
      );
    }

    return {
      status,
      errorClass,
      event: finalized.event,
    };
  }

  return Object.freeze({ collectAccountSnapshot });
}

module.exports = { createSerpApiAccountSnapshotService };
