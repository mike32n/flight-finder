const appConfig = require("../../config/appConfig");
const {
  getSerpApiPrivateKey,
  getSerpApiAccountScope,
} = require("../../config/serpApiAccountConfig");
const {
  SerpApiAccountApiError,
  createSerpApiAccountClient,
} = require("../../providers/serpApiAccountClient");

function validResponse(overrides = {}) {
  return {
    total_searches_left: 1200,
    this_month_usage: 300,
    account_id: 42,
    plan_searches_left: 900,
    this_hour_searches: 3,
    last_hour_searches: 8,
    account_rate_limit_per_hour: 100,
    plan_renewal_date: "2027-04-12T00:00:00Z",
    ...overrides,
  };
}

function axiosError({ code, response, request } = {}) {
  return Object.assign(new Error("private-key-must-not-escape"), {
    isAxiosError: true,
    code,
    response,
    request,
  });
}

describe("SerpAPI Account API configuration", () => {
  const originalPrivateKey = process.env.SERPAPI_PRIVATE_KEY;
  const originalSearchKey = process.env.SERPAPI_KEY;
  const originalScope = process.env.SERPAPI_ACCOUNT_SCOPE;

  afterEach(() => {
    if (originalPrivateKey === undefined) delete process.env.SERPAPI_PRIVATE_KEY;
    else process.env.SERPAPI_PRIVATE_KEY = originalPrivateKey;
    if (originalSearchKey === undefined) delete process.env.SERPAPI_KEY;
    else process.env.SERPAPI_KEY = originalSearchKey;
    if (originalScope === undefined) delete process.env.SERPAPI_ACCOUNT_SCOPE;
    else process.env.SERPAPI_ACCOUNT_SCOPE = originalScope;
  });

  test("keeps the private key and account scope independent from the search key", () => {
    process.env.SERPAPI_KEY = "flight-search-key";
    delete process.env.SERPAPI_PRIVATE_KEY;
    process.env.SERPAPI_ACCOUNT_SCOPE = "  primary-account  ";

    expect(getSerpApiPrivateKey()).toBeNull();
    expect(getSerpApiAccountScope()).toBe("primary-account");

    process.env.SERPAPI_PRIVATE_KEY = "account-private-key";
    expect(getSerpApiPrivateKey()).toBe("account-private-key");
    expect(getSerpApiAccountScope()).toBe("primary-account");
  });

  test("treats blank credentials and blank account scopes as unavailable", () => {
    process.env.SERPAPI_PRIVATE_KEY = " \t ";
    process.env.SERPAPI_ACCOUNT_SCOPE = " \t ";

    expect(getSerpApiPrivateKey()).toBeNull();
    expect(getSerpApiAccountScope()).toBeNull();
  });
});

describe("SerpAPI Account API client", () => {
  const privateKey = "account-private-key";
  let httpClient;
  let client;

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    client = createSerpApiAccountClient({
      getPrivateKey: () => privateKey,
      httpClient,
    });
  });

  test("uses the account endpoint, GET, dedicated key, and configured timeout", async () => {
    httpClient.get.mockResolvedValue({ data: validResponse() });

    await client.fetchAccount();

    expect(httpClient.get).toHaveBeenCalledTimes(1);
    expect(httpClient.get).toHaveBeenCalledWith(
      "https://serpapi.com/account.json",
      expect.objectContaining({
        timeout: appConfig.api.timeoutMs,
        maxRedirects: 0,
        responseType: "json",
        transitional: { silentJSONParsing: false },
        params: { api_key: privateKey },
      }),
    );
  });

  test("returns only validated supported fields and preserves optional nulls", async () => {
    const source = validResponse({
      account_id: null,
      plan_searches_left: null,
      plan_renewal_date: null,
      api_key: privateKey,
      unrecognized_field: "discard-me",
    });
    httpClient.get.mockResolvedValue({ data: source });

    const result = await client.fetchAccount();

    expect(result).toEqual({
      account_id: null,
      total_searches_left: 1200,
      this_month_usage: 300,
      plan_searches_left: null,
      this_hour_searches: 3,
      last_hour_searches: 8,
      account_rate_limit_per_hour: 100,
      plan_renewal_date: null,
    });
    expect(result).not.toHaveProperty("api_key");
    expect(result).not.toHaveProperty("unrecognized_field");
    expect(result).not.toBe(source);
    expect(JSON.stringify(result)).not.toContain(privateKey);
  });

  test("allows optional fields to be absent without inventing values", async () => {
    httpClient.get.mockResolvedValue({
      data: { total_searches_left: 0, this_month_usage: 0 },
    });

    await expect(client.fetchAccount()).resolves.toEqual({
      total_searches_left: 0,
      this_month_usage: 0,
    });
  });

  test.each([
    ["total_searches_left"],
    ["this_month_usage"],
  ])("rejects a response missing required field %s as incomplete", async (field) => {
    const data = validResponse();
    delete data[field];
    httpClient.get.mockResolvedValue({ data });

    await expect(client.fetchAccount()).rejects.toMatchObject({
      name: "SerpApiAccountApiError",
      code: "incomplete_response",
    });
  });

  test.each(["total_searches_left", "this_month_usage"])(
    "treats null required field %s as incomplete",
    async (field) => {
      httpClient.get.mockResolvedValue({
        data: validResponse({ [field]: null }),
      });

      await expect(client.fetchAccount()).rejects.toMatchObject({
        code: "incomplete_response",
      });
    },
  );

  test.each([
    ["total_searches_left", "1200"],
    ["total_searches_left", true],
    ["total_searches_left", -1],
    ["total_searches_left", 1.5],
    ["total_searches_left", Infinity],
    ["total_searches_left", Number.MAX_SAFE_INTEGER + 1],
    ["this_month_usage", "300"],
    ["this_month_usage", false],
    ["this_month_usage", -1],
    ["this_month_usage", 1.25],
    ["this_month_usage", NaN],
    ["this_month_usage", Number.MAX_SAFE_INTEGER + 1],
    ["plan_searches_left", "900"],
    ["this_hour_searches", -1],
    ["last_hour_searches", 2.5],
    ["account_rate_limit_per_hour", true],
  ])("rejects invalid numeric field %s = %p", async (field, value) => {
    httpClient.get.mockResolvedValue({ data: validResponse({ [field]: value }) });

    await expect(client.fetchAccount()).rejects.toMatchObject({
      code: "malformed_response",
    });
  });

  test.each([null, [], "not-an-object", 42])(
    "rejects malformed response data %p",
    async (data) => {
      httpClient.get.mockResolvedValue({ data });

      await expect(client.fetchAccount()).rejects.toMatchObject({
        code: "malformed_response",
      });
    },
  );

  test.each([{}, [], "", -1, 1.2, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid account identifier %p",
    async (account_id) => {
      httpClient.get.mockResolvedValue({ data: validResponse({ account_id }) });

      await expect(client.fetchAccount()).rejects.toMatchObject({
        code: "malformed_response",
      });
    },
  );

  test.each([
    "2027-02-29",
    "2027-02-29T00:00:00Z",
    "2027-04-12T00:00:00",
    "April 12, 2027",
    20270412,
    {},
  ])("rejects invalid plan renewal date %p", async (plan_renewal_date) => {
    httpClient.get.mockResolvedValue({
      data: validResponse({ plan_renewal_date }),
    });

    await expect(client.fetchAccount()).rejects.toMatchObject({
      code: "malformed_response",
    });
  });

  test.each([
    ["HTTP error", axiosError({ response: { status: 401, data: { message: privateKey } } }), "http_error"],
    ["timeout", axiosError({ code: "ETIMEDOUT" }), "timeout"],
    ["network failure", axiosError({ code: "ERR_NETWORK", request: {} }), "network_error"],
    [
      "invalid JSON",
      axiosError({ code: "ERR_BAD_RESPONSE", response: { status: 200 } }),
      "malformed_response",
    ],
  ])("maps %s to a safe typed error", async (_, failure, code) => {
    httpClient.get.mockRejectedValue(failure);

    let error;
    try {
      await client.fetchAccount();
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(SerpApiAccountApiError);
    expect(error.code).toBe(code);
    expect(error.message).not.toContain(privateKey);
    expect(JSON.stringify(error)).not.toContain(privateKey);
    expect(error).not.toHaveProperty("cause");
    expect(error).not.toHaveProperty("response");
    expect(error).not.toHaveProperty("config");
  });

  test("rejects missing credentials before making an HTTP request", async () => {
    const missingCredentialClient = createSerpApiAccountClient({
      getPrivateKey: () => null,
      httpClient,
    });

    await expect(missingCredentialClient.fetchAccount()).rejects.toMatchObject({
      code: "missing_credentials",
    });
    expect(httpClient.get).not.toHaveBeenCalled();
  });

  test("does not fall back to SERPAPI_KEY", async () => {
    const originalSearchKey = process.env.SERPAPI_KEY;
    const originalPrivateKey = process.env.SERPAPI_PRIVATE_KEY;
    process.env.SERPAPI_KEY = "flight-search-key";
    delete process.env.SERPAPI_PRIVATE_KEY;
    const environmentClient = createSerpApiAccountClient({ httpClient });

    try {
      await expect(environmentClient.fetchAccount()).rejects.toMatchObject({
        code: "missing_credentials",
      });
      expect(httpClient.get).not.toHaveBeenCalled();
    } finally {
      if (originalSearchKey === undefined) delete process.env.SERPAPI_KEY;
      else process.env.SERPAPI_KEY = originalSearchKey;
      if (originalPrivateKey === undefined) delete process.env.SERPAPI_PRIVATE_KEY;
      else process.env.SERPAPI_PRIVATE_KEY = originalPrivateKey;
    }
  });

  test("keeps unexpected programming errors distinct and does not expose their details", async () => {
    const programmingError = new TypeError(`Unexpected failure: ${privateKey}`);
    httpClient.get.mockRejectedValue(programmingError);

    let error;
    try {
      await client.fetchAccount();
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(SerpApiAccountApiError);
    expect(error.code).toBe("unexpected_error");
    expect(error.message).not.toContain(privateKey);
    expect(JSON.stringify(error)).not.toContain(privateKey);
  });

  test("rejects invalid timeout configuration", () => {
    expect(() => createSerpApiAccountClient({ timeoutMs: 0 }))
      .toThrow("timeoutMs must be a positive safe integer");
  });
});
