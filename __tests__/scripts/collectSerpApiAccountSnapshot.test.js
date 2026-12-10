const fs = require("node:fs");
const vm = require("node:vm");
const os = require("node:os");
const path = require("node:path");
const {
  runCollectionCommand,
} = require("../../scripts/collectSerpApiAccountSnapshot");

const scriptPath = require.resolve("../../scripts/collectSerpApiAccountSnapshot");

function recordedOutcome(status = "complete", errorClass = null) {
  return {
    status,
    errorClass,
    event: {
      status,
      accountScope: "test-account",
      observationId: "observation-1",
      sequence: 12,
      totalSearchesLeft: 1200,
      thisMonthUsage: 300,
      accountId: "provider-account",
    },
  };
}

function createDependencies(overrides = {}) {
  const calls = [];
  const outcome = overrides.outcome || recordedOutcome();
  const service = {
    collectAccountSnapshot: jest.fn(async () => {
      calls.push("collect");
      if (overrides.collect) return overrides.collect();
      return outcome;
    }),
  };
  const dependencies = {
    initLedgerDb: jest.fn(async () => calls.push("ledger")),
    initializeSerpApiUsage: jest.fn(async () => calls.push("schema")),
    createSerpApiAccountClient: jest.fn(() => {
      calls.push("client");
      return { fetchAccount: jest.fn() };
    }),
    snapshotModel: {
      startAccountObservation: jest.fn(),
      finalizeAccountObservation: jest.fn(),
    },
    getSerpApiAccountScope: jest.fn(() => "test-account"),
    createSerpApiAccountSnapshotService: jest.fn((options) => {
      calls.push("service");
      expect(options.snapshotModel).toBe(dependencies.snapshotModel);
      expect(options.getAccountScope).toBe(dependencies.getSerpApiAccountScope);
      return service;
    }),
    randomUUID: jest.fn()
      .mockReturnValueOnce("event-1")
      .mockReturnValueOnce("observation-1"),
    closeLedgerDb: jest.fn(async () => calls.push("close")),
  };

  for (const [name, replacement] of Object.entries(overrides.dependencies || {})) {
    dependencies[name] = replacement;
  }

  return { dependencies, calls, service };
}

function loadCliHarness({
  outcome = recordedOutcome(),
  failures = {},
  databasePath = path.join(os.tmpdir(), "snapshot-cli.sqlite"),
  stat = async () => ({ isFile: () => true }),
  getDatabasePath = () => databasePath,
} = {}) {
  const calls = [];
  const stdout = [];
  const stderr = [];
  const statPaths = [];
  const ledgerOpenOptions = [];
  const processStub = { exitCode: undefined };
  const event = {
    status: outcome.status,
    accountScope: "test-account",
    observationId: "observation-1",
    totalSearchesLeft: 1200,
    privateKey: "never-print-this",
    rawResponse: "raw-provider-body",
  };
  const snapshotModel = {
    startAccountObservation: jest.fn(),
    finalizeAccountObservation: jest.fn(),
  };
  const ledger = {
    initLedgerDb: async (options) => {
      calls.push("ledger");
      ledgerOpenOptions.push(options);
      if (failures.ledger) throw new Error("private ledger failure");
    },
    closeLedgerDb: async () => {
      calls.push("close");
      if (failures.close) throw new Error("private close failure");
    },
  };
  const service = {
    collectAccountSnapshot: jest.fn(async () => {
      calls.push("collect");
      if (failures.collect) {
        const error = new Error("private provider or database details");
        error.response = { data: "private Axios response body" };
        throw error;
      }
      return { ...outcome, event };
    }),
  };
  const stubs = {
    dotenv: {
      config: () => calls.push("dotenv"),
    },
    "node:fs/promises": {
      stat: async (filename) => {
        calls.push("stat");
        statPaths.push(filename);
        return stat(filename);
      },
    },
    "../db": {
      getDatabasePath: () => {
        calls.push("database-path");
        return getDatabasePath();
      },
    },
    "../db/ledgerConnection": ledger,
    "../db/initializeSerpApiUsage": async () => {
      calls.push("schema");
      if (failures.schema) throw new Error("private schema details");
    },
    "../providers/serpApiAccountClient": {
      createSerpApiAccountClient: () => {
        calls.push("client");
        if (failures.client) throw new Error("private client details");
        return { fetchAccount: jest.fn() };
      },
    },
    "../models/serpApiAccountSnapshotModel": snapshotModel,
    "../config/serpApiAccountConfig": {
      getSerpApiAccountScope: () => "test-account",
    },
    "../services/serpApiAccountSnapshotService": {
      createSerpApiAccountSnapshotService: () => {
        calls.push("service");
        return service;
      },
    },
    "node:crypto": {
      randomUUID: jest.fn()
        .mockReturnValueOnce("event-1")
        .mockReturnValueOnce("observation-1"),
    },
  };
  const cliModule = { exports: {} };
  const actualRequire = require;
  const cliRequire = (id) => {
    calls.push(`require:${id}`);
    if (Object.hasOwn(stubs, id)) return stubs[id];
    throw new Error(`Unexpected dependency requested: ${id}`);
  };
  cliRequire.main = {};

  vm.runInNewContext(fs.readFileSync(scriptPath, "utf8"), {
    require: cliRequire,
    module: cliModule,
    process: processStub,
    console: {
      log: (line) => {
        calls.push("output");
        stdout.push(line);
      },
      error: (line) => stderr.push(line),
    },
    Object,
    Set,
    Error,
    TypeError,
    JSON,
  }, { filename: path.resolve(scriptPath) });

  return {
    calls,
    cli: cliModule.exports,
    process: processStub,
    stdout,
    stderr,
    statPaths,
    ledgerOpenOptions,
    service,
    snapshotModel,
    actualRequire,
  };
}

describe("collectSerpApiAccountSnapshot CLI runner", () => {
  test("initializes, collects once, closes before returning sanitized output", async () => {
    const { dependencies, calls, service } = createDependencies();

    await expect(runCollectionCommand(dependencies)).resolves.toEqual({
      status: "complete",
      accountScope: "test-account",
      errorClass: null,
      observationId: "observation-1",
    });
    expect(calls).toEqual([
      "ledger",
      "schema",
      "client",
      "service",
      "collect",
      "close",
    ]);
    expect(service.collectAccountSnapshot).toHaveBeenCalledTimes(1);
    expect(dependencies.createSerpApiAccountSnapshotService)
      .toHaveBeenCalledWith(expect.objectContaining({
        createEventId: dependencies.randomUUID,
        createObservationId: dependencies.randomUUID,
      }));
  });

  test.each([
    ["incomplete", "incomplete_response"],
    ["malformed", "malformed_response"],
    ["failed", "http_error"],
    ["failed", "missing_credentials"],
  ])("returns sanitized recorded %s outcome", async (status, errorClass) => {
    const { dependencies } = createDependencies({
      outcome: recordedOutcome(status, errorClass),
    });
    await expect(runCollectionCommand(dependencies)).resolves.toEqual({
      status,
      accountScope: "test-account",
      errorClass,
      observationId: "observation-1",
    });
  });

  test("does not return account metrics or raw values", async () => {
    const { dependencies } = createDependencies();
    const output = await runCollectionCommand(dependencies);
    const serialized = JSON.stringify(output);

    expect(serialized).not.toContain("1200");
    expect(serialized).not.toContain("300");
    expect(serialized).not.toContain("provider-account");
    expect(serialized).not.toContain("privateKey");
    expect(serialized).not.toContain("rawResponse");
  });

  test.each([
    "incomplete",
    "malformed",
    "failed",
    "complete",
  ])("rejects unexpected error classification on %s outcome", async (status) => {
    const { dependencies } = createDependencies({
      outcome: recordedOutcome(status, "raw provider error"),
    });
    await expect(runCollectionCommand(dependencies)).rejects.toMatchObject({
      code: "operation_failed",
    });
    expect(dependencies.closeLedgerDb).toHaveBeenCalledTimes(1);
  });

  test("closes after ledger initialization failure", async () => {
    const failure = new Error("private ledger details");
    const { dependencies, calls } = createDependencies({
      dependencies: {
        initLedgerDb: jest.fn(async () => {
          calls.push("ledger");
          throw failure;
        }),
      },
    });
    await expect(runCollectionCommand(dependencies)).rejects.toMatchObject({
      code: "operation_failed",
    });
    expect(dependencies.initializeSerpApiUsage).not.toHaveBeenCalled();
    expect(dependencies.closeLedgerDb).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["ledger", "close"]);
  });

  test("closes after schema initialization failure and does not collect", async () => {
    const { dependencies, calls, service } = createDependencies({
      dependencies: {
        initializeSerpApiUsage: jest.fn(async () => {
          calls.push("schema");
          throw new Error("private schema details");
        }),
      },
    });
    await expect(runCollectionCommand(dependencies)).rejects.toMatchObject({
      code: "operation_failed",
    });
    expect(service.collectAccountSnapshot).not.toHaveBeenCalled();
    expect(dependencies.closeLedgerDb).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["ledger", "schema", "close"]);
  });

  test("closes after collection/finalization failure and never retries", async () => {
    const failure = new Error("private persistence details");
    const { dependencies, calls, service } = createDependencies({
      collect: async () => { throw failure; },
    });
    await expect(runCollectionCommand(dependencies)).rejects.toMatchObject({
      code: "operation_failed",
    });
    expect(service.collectAccountSnapshot).toHaveBeenCalledTimes(1);
    expect(dependencies.closeLedgerDb).toHaveBeenCalledTimes(1);
    expect(calls[calls.length - 1]).toBe("close");
  });

  test("distinguishes primary and cleanup failures without exposing either message", async () => {
    const { dependencies } = createDependencies({
      collect: async () => { throw new Error("private primary details"); },
      dependencies: {
        closeLedgerDb: jest.fn(async () => {
          throw new Error("private cleanup details");
        }),
      },
    });
    await expect(runCollectionCommand(dependencies)).rejects.toMatchObject({
      code: "operation_and_cleanup_failed",
    });
  });

  test("treats cleanup failure after a recorded result as command failure", async () => {
    const { dependencies } = createDependencies({
      dependencies: {
        closeLedgerDb: jest.fn(async () => {
          throw new Error("private cleanup details");
        }),
      },
    });
    await expect(runCollectionCommand(dependencies)).rejects.toMatchObject({
      code: "cleanup_failed",
    });
  });
});

describe("collectSerpApiAccountSnapshot CLI process behavior", () => {
  test("loads dotenv first, closes before output, and exits 0 for complete", async () => {
    const harness = loadCliHarness();
    await harness.cli.main();

    expect(harness.calls[0]).toBe("require:dotenv");
    expect(harness.calls[1]).toBe("dotenv");
    expect(harness.calls.indexOf("database-path")).toBeLessThan(
      harness.calls.indexOf("stat"),
    );
    expect(harness.calls.indexOf("stat")).toBeLessThan(
      harness.calls.indexOf("ledger"),
    );
    expect(harness.statPaths).toEqual([path.join(os.tmpdir(), "snapshot-cli.sqlite")]);
    expect(harness.ledgerOpenOptions).toEqual([{
      filename: harness.statPaths[0],
      openExisting: true,
    }]);
    expect(harness.calls.indexOf("ledger")).toBeLessThan(harness.calls.indexOf("schema"));
    expect(harness.calls.indexOf("schema")).toBeLessThan(harness.calls.indexOf("client"));
    expect(harness.calls.indexOf("client")).toBeLessThan(harness.calls.indexOf("service"));
    expect(harness.calls.indexOf("service")).toBeLessThan(harness.calls.indexOf("collect"));
    expect(harness.calls.indexOf("collect")).toBeLessThan(harness.calls.indexOf("close"));
    expect(harness.calls.indexOf("close")).toBeLessThan(harness.calls.indexOf("output"));
    expect(harness.process.exitCode).toBe(0);
    expect(harness.stdout).toHaveLength(1);
    expect(JSON.parse(harness.stdout[0])).toEqual({
      status: "complete",
      accountScope: "test-account",
      errorClass: null,
      observationId: "observation-1",
    });
    expect(harness.service.collectAccountSnapshot).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["missing target", "ENOENT"],
    ["missing parent directory", "ENOENT"],
    ["permission denied", "EACCES"],
    ["operation not permitted", "EPERM"],
  ])("rejects a %s preflight before opening the ledger", async (_label, code) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-preflight-"));
    const filename = code === "ENOENT" && _label === "missing parent directory"
      ? path.join(directory, "missing-parent", "database.sqlite")
      : path.join(directory, "missing.sqlite");
    const error = Object.assign(new Error("private filesystem details"), { code });
    const harness = loadCliHarness({
      databasePath: filename,
      stat: async () => { throw error; },
    });

    try {
      await harness.cli.main();
      expect(harness.process.exitCode).toBe(1);
      expect(harness.stdout).toHaveLength(0);
      expect(harness.stderr).toEqual([
        code === "ENOENT"
          ? "Snapshot database file or parent directory does not exist."
          : "Snapshot database path could not be inspected.",
      ]);
      expect(harness.calls).not.toContain("ledger");
      expect(harness.calls).not.toContain("schema");
      expect(harness.calls).not.toContain("client");
      expect(harness.calls).not.toContain("service");
      expect(harness.calls).not.toContain("collect");
      expect(harness.calls).not.toContain("close");
      expect(fs.existsSync(filename)).toBe(false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("rejects a directory target", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-nonfile-"));
    const harness = loadCliHarness({
      databasePath: directory,
      stat: (filename) => fs.promises.stat(filename),
    });

    try {
      await harness.cli.main();
      expect(harness.process.exitCode).toBe(1);
      expect(harness.stderr).toEqual([
        "Snapshot database path is not a regular file.",
      ]);
      expect(harness.calls).not.toContain("ledger");
      expect(harness.calls).not.toContain("schema");
      expect(harness.calls).not.toContain("client");
      expect(harness.calls).not.toContain("service");
      expect(harness.calls).not.toContain("collect");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("rejects other non-regular stat results", async () => {
    const harness = loadCliHarness({
      stat: async () => ({ isFile: () => false }),
    });
    await harness.cli.main();
    expect(harness.process.exitCode).toBe(1);
    expect(harness.stderr).toEqual([
      "Snapshot database path is not a regular file.",
    ]);
    expect(harness.calls).not.toContain("ledger");
    expect(harness.calls).not.toContain("schema");
    expect(harness.calls).not.toContain("client");
    expect(harness.calls).not.toContain("service");
    expect(harness.calls).not.toContain("collect");
  });

  test("rejects an in-memory path without inspecting or opening it", async () => {
    const harness = loadCliHarness({ databasePath: ":memory:" });
    await harness.cli.main();
    expect(harness.process.exitCode).toBe(1);
    expect(harness.stderr).toEqual([
      "Snapshot collection requires an existing on-disk database.",
    ]);
    expect(harness.calls).not.toContain("stat");
    expect(harness.calls).not.toContain("ledger");
  });

  test("uses the application resolver once for relative and absolute DB_PATH values", async () => {
    const db = require("../../db");
    const originalPath = process.env.DB_PATH;
    const paths = [
      path.relative(process.cwd(), path.join(os.tmpdir(), "relative-snapshot.sqlite")),
      path.join(os.tmpdir(), "absolute-snapshot.sqlite"),
    ];

    try {
      for (const configuredPath of paths) {
        process.env.DB_PATH = configuredPath;
        const getDatabasePath = jest.fn(() => db.getDatabasePath());
        const harness = loadCliHarness({ getDatabasePath });
        await harness.cli.main();

        const expectedPath = path.resolve(configuredPath);
        expect(getDatabasePath).toHaveBeenCalledTimes(1);
        expect(harness.statPaths).toEqual([expectedPath]);
        expect(harness.ledgerOpenOptions).toEqual([{
          filename: expectedPath,
          openExisting: true,
        }]);
        expect(harness.process.exitCode).toBe(0);
      }
    } finally {
      if (originalPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = originalPath;
    }
  });

  test("accepts a symlink to a regular file and rejects a broken symlink where supported", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-symlink-"));
    const target = path.join(directory, "database.sqlite");
    const link = path.join(directory, "database-link.sqlite");
    const brokenLink = path.join(directory, "broken-link.sqlite");
    fs.writeFileSync(target, "");

    try {
      fs.symlinkSync(target, link, "file");
      fs.symlinkSync(path.join(directory, "missing.sqlite"), brokenLink, "file");
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true });
      if (["EACCES", "EPERM", "ENOTSUP"].includes(error.code)) return;
      throw error;
    }

    try {
      const accepted = loadCliHarness({
        databasePath: link,
        stat: (filename) => fs.promises.stat(filename),
      });
      await accepted.cli.main();
      expect(accepted.process.exitCode).toBe(0);
      expect(accepted.ledgerOpenOptions).toEqual([{
        filename: link,
        openExisting: true,
      }]);

      const rejected = loadCliHarness({
        databasePath: brokenLink,
        stat: (filename) => fs.promises.stat(filename),
      });
      await rejected.cli.main();
      expect(rejected.process.exitCode).toBe(1);
      expect(rejected.stderr).toEqual([
        "Snapshot database file or parent directory does not exist.",
      ]);
      expect(rejected.calls).not.toContain("ledger");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([
    ["incomplete", "incomplete_response"],
    ["malformed", "malformed_response"],
    ["failed", "missing_credentials"],
  ])("exits 2 for recorded %s outcome", async (status, errorClass) => {
    const harness = loadCliHarness({ outcome: recordedOutcome(status, errorClass) });
    await harness.cli.main();
    expect(harness.process.exitCode).toBe(2);
    expect(JSON.parse(harness.stdout[0])).toMatchObject({ status, errorClass });
  });

  test.each([
    [{ ledger: true }, "Snapshot collection command failed."],
    [{ schema: true }, "Snapshot collection command failed."],
    [{ collect: true }, "Snapshot collection command failed."],
    [{ close: true }, "Snapshot collection outcome could not be confirmed because ledger cleanup failed."],
    [{
      collect: true,
      close: true,
    }, "Snapshot collection failed, and ledger cleanup also failed."],
  ])("reports sanitized command failure for %p", async (failures, expectedMessage) => {
    const harness = loadCliHarness({ failures });
    await harness.cli.main();
    expect(harness.process.exitCode).toBe(1);
    expect(harness.stdout).toHaveLength(0);
    expect(harness.stderr).toEqual([expectedMessage]);
    expect(harness.stderr.join(" ")).not.toContain("private");
  });

  test("does not load or invoke flight-search providers", async () => {
    const harness = loadCliHarness();
    await harness.cli.main();
    expect(harness.calls.some((call) =>
      call.includes("serpApiProvider") ||
      call.includes("providerFactory") ||
      call.includes("search.json"),
    )).toBe(false);
    expect(harness.actualRequire).toBe(require);
  });

  test("prints only allowed fields and never outputs raw failures or metrics", async () => {
    const harness = loadCliHarness();
    await harness.cli.main();
    const output = harness.stdout.join("\n") + harness.stderr.join("\n");
    for (const forbidden of [
      "never-print-this",
      "raw-provider-body",
      "private provider or database details",
      "private Axios response body",
      "1200",
      "privateKey",
      "rawResponse",
    ]) {
      expect(output).not.toContain(forbidden);
    }
    expect(Object.keys(JSON.parse(harness.stdout[0])).sort()).toEqual([
      "accountScope",
      "errorClass",
      "observationId",
      "status",
    ]);
  });
});
