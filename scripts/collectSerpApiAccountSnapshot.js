const ALLOWED_STATUSES = new Set([
  "complete",
  "incomplete",
  "malformed",
  "failed",
]);
const ALLOWED_ERROR_CLASSES = new Set([
  "incomplete_response",
  "malformed_response",
  "missing_credentials",
  "http_error",
  "timeout",
  "network_error",
  "unexpected_error",
]);

function requireFunction(value, name) {
  if (typeof value !== "function") {
    throw new TypeError(`${name} must be a function.`);
  }
}

function sanitizeOutcome(result) {
  if (
    result === null ||
    typeof result !== "object" ||
    !ALLOWED_STATUSES.has(result.status) ||
    result.event === null ||
    typeof result.event !== "object" ||
    result.event.status !== result.status ||
    typeof result.event.accountScope !== "string" ||
    !result.event.accountScope.trim() ||
    typeof result.event.observationId !== "string" ||
    !result.event.observationId.trim()
  ) {
    throw new TypeError("Snapshot service returned an invalid recorded outcome.");
  }

  if (
    (result.status === "complete" && result.errorClass !== null) ||
    (result.status !== "complete" &&
      (typeof result.errorClass !== "string" ||
        !ALLOWED_ERROR_CLASSES.has(result.errorClass)))
  ) {
    throw new TypeError("Snapshot service returned an invalid error classification.");
  }

  return {
    status: result.status,
    accountScope: result.event.accountScope,
    errorClass: result.errorClass,
    observationId: result.event.observationId,
  };
}

function commandFailure(code) {
  const error = new Error("Snapshot collection command failed.");
  error.code = code;
  return error;
}

async function runCollectionCommand({
  initLedgerDb,
  initializeSerpApiUsage,
  createSerpApiAccountClient,
  snapshotModel,
  getSerpApiAccountScope,
  createSerpApiAccountSnapshotService,
  randomUUID,
  closeLedgerDb,
} = {}) {
  requireFunction(initLedgerDb, "initLedgerDb");
  requireFunction(initializeSerpApiUsage, "initializeSerpApiUsage");
  requireFunction(createSerpApiAccountClient, "createSerpApiAccountClient");
  requireFunction(getSerpApiAccountScope, "getSerpApiAccountScope");
  requireFunction(createSerpApiAccountSnapshotService, "createSerpApiAccountSnapshotService");
  requireFunction(randomUUID, "randomUUID");
  requireFunction(closeLedgerDb, "closeLedgerDb");
  if (snapshotModel === null || typeof snapshotModel !== "object") {
    throw new TypeError("snapshotModel must be an object.");
  }

  let outcome;
  let operationFailed = false;
  let cleanupFailed = false;

  try {
    await initLedgerDb();
    await initializeSerpApiUsage();

    const accountClient = createSerpApiAccountClient();
    const service = createSerpApiAccountSnapshotService({
      accountClient,
      snapshotModel,
      getAccountScope: getSerpApiAccountScope,
      createEventId: randomUUID,
      createObservationId: randomUUID,
    });
    if (
      service === null ||
      typeof service !== "object" ||
      typeof service.collectAccountSnapshot !== "function"
    ) {
      throw new TypeError("Snapshot service factory returned an invalid service.");
    }

    outcome = sanitizeOutcome(await service.collectAccountSnapshot());
  } catch {
    operationFailed = true;
  } finally {
    try {
      await closeLedgerDb();
    } catch {
      cleanupFailed = true;
    }
  }

  if (operationFailed && cleanupFailed) {
    throw commandFailure("operation_and_cleanup_failed");
  }
  if (operationFailed) {
    throw commandFailure("operation_failed");
  }
  if (cleanupFailed) {
    throw commandFailure("cleanup_failed");
  }

  return outcome;
}

function safeFailureMessage(code) {
  if (code === "operation_and_cleanup_failed") {
    return "Snapshot collection failed, and ledger cleanup also failed.";
  }
  if (code === "cleanup_failed") {
    return "Snapshot collection outcome could not be confirmed because ledger cleanup failed.";
  }
  return "Snapshot collection command failed.";
}

// Operator rule: run only one invocation at a time for each account scope.
async function main() {
  try {
    require("dotenv").config();

    const { randomUUID } = require("node:crypto");
    const ledger = require("../db/ledgerConnection");
    const initializeSerpApiUsage = require("../db/initializeSerpApiUsage");
    const { createSerpApiAccountClient } = require("../providers/serpApiAccountClient");
    const snapshotModel = require("../models/serpApiAccountSnapshotModel");
    const { getSerpApiAccountScope } = require("../config/serpApiAccountConfig");
    const {
      createSerpApiAccountSnapshotService,
    } = require("../services/serpApiAccountSnapshotService");

    const outcome = await runCollectionCommand({
      initLedgerDb: ledger.initLedgerDb,
      initializeSerpApiUsage,
      createSerpApiAccountClient,
      snapshotModel,
      getSerpApiAccountScope,
      createSerpApiAccountSnapshotService,
      randomUUID,
      closeLedgerDb: ledger.closeLedgerDb,
    });

    console.log(JSON.stringify(outcome));
    process.exitCode = outcome.status === "complete" ? 0 : 2;
  } catch (error) {
    console.error(safeFailureMessage(error?.code));
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, runCollectionCommand };
