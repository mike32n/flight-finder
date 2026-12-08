const axios = require("axios");
const appConfig = require("../config/appConfig");
const { getSerpApiPrivateKey } = require("../config/serpApiAccountConfig");

const ACCOUNT_API_ENDPOINT = "https://serpapi.com/account.json";
const REQUIRED_COUNT_FIELDS = ["total_searches_left", "this_month_usage"];
const COUNT_FIELDS = [
  "plan_searches_left",
  "total_searches_left",
  "this_month_usage",
  "this_hour_searches",
  "last_hour_searches",
  "account_rate_limit_per_hour",
];
const OPTIONAL_FIELDS = [
  "account_id",
  "plan_searches_left",
  "this_hour_searches",
  "last_hour_searches",
  "account_rate_limit_per_hour",
  "plan_renewal_date",
];
const ERROR_MESSAGES = Object.freeze({
  missing_credentials: "SerpAPI Account API credentials are not configured.",
  http_error: "SerpAPI Account API request failed.",
  timeout: "SerpAPI Account API request timed out.",
  network_error: "SerpAPI Account API network request failed.",
  malformed_response: "SerpAPI Account API returned a malformed response.",
  incomplete_response: "SerpAPI Account API response is incomplete.",
  unexpected_error: "Unexpected SerpAPI Account API client error.",
});

class SerpApiAccountApiError extends Error {
  constructor(code) {
    super(ERROR_MESSAGES[code]);
    this.name = "SerpApiAccountApiError";
    this.code = code;
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message };
  }
}

function isRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonnegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isValidAccountId(value) {
  return (
    (typeof value === "string" && value.trim().length > 0) ||
    isNonnegativeSafeInteger(value)
  );
}

function isValidRenewalDate(value) {
  if (typeof value !== "string") return false;

  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (dateOnly) {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }

  const dateTime =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    );
  if (!dateTime) return false;

  const date = value.slice(0, 10);
  const parsedDate = new Date(`${date}T00:00:00.000Z`);
  return (
    Number.isFinite(parsedDate.getTime()) &&
    parsedDate.toISOString().slice(0, 10) === date &&
    Number.isFinite(Date.parse(value))
  );
}

function validateAccountResponse(data) {
  if (!isRecord(data)) {
    throw new SerpApiAccountApiError("malformed_response");
  }

  for (const field of REQUIRED_COUNT_FIELDS) {
    if (!Object.hasOwn(data, field) || data[field] === null) {
      throw new SerpApiAccountApiError("incomplete_response");
    }
  }

  const normalized = {};

  if (Object.hasOwn(data, "account_id")) {
    const value = data.account_id;
    if (value !== null && !isValidAccountId(value)) {
      throw new SerpApiAccountApiError("malformed_response");
    }
    normalized.account_id = value;
  }

  for (const field of COUNT_FIELDS) {
    if (!Object.hasOwn(data, field)) continue;

    const value = data[field];
    if (value === null && OPTIONAL_FIELDS.includes(field)) {
      normalized[field] = null;
      continue;
    }
    if (!isNonnegativeSafeInteger(value)) {
      throw new SerpApiAccountApiError("malformed_response");
    }
    normalized[field] = value;
  }

  if (Object.hasOwn(data, "plan_renewal_date")) {
    const value = data.plan_renewal_date;
    if (value !== null && !isValidRenewalDate(value)) {
      throw new SerpApiAccountApiError("malformed_response");
    }
    normalized.plan_renewal_date = value;
  }

  return normalized;
}

function classifyAxiosError(error) {
  const status = error.response?.status;
  if (Number.isInteger(status)) {
    if (
      status >= 200 &&
      status < 300 &&
      error.code === "ERR_BAD_RESPONSE"
    ) {
      return "malformed_response";
    }
    return "http_error";
  }

  if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
    return "timeout";
  }

  if (
    error.request ||
    ["ERR_NETWORK", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN"].includes(
      error.code,
    )
  ) {
    return "network_error";
  }

  return null;
}

function createSerpApiAccountClient({
  getPrivateKey = getSerpApiPrivateKey,
  httpClient = axios,
  timeoutMs = appConfig.api.timeoutMs || 10000,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs must be a positive safe integer.");
  }

  async function fetchAccount({ signal } = {}) {
    const privateKey = getPrivateKey();
    if (typeof privateKey !== "string" || !privateKey.trim()) {
      throw new SerpApiAccountApiError("missing_credentials");
    }

    let response;
    try {
      response = await httpClient.get(ACCOUNT_API_ENDPOINT, {
        signal,
        timeout: timeoutMs,
        maxRedirects: 0,
        responseType: "json",
        transitional: { silentJSONParsing: false },
        params: { api_key: privateKey },
      });
    } catch (error) {
      if (error?.isAxiosError !== true) {
        throw new SerpApiAccountApiError("unexpected_error");
      }
      const code = classifyAxiosError(error) || "unexpected_error";
      throw new SerpApiAccountApiError(code);
    }

    return validateAccountResponse(response?.data);
  }

  return Object.freeze({ fetchAccount });
}

module.exports = {
  SerpApiAccountApiError,
  createSerpApiAccountClient,
};
