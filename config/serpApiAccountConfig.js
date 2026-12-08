function getSerpApiPrivateKey() {
  const value = process.env.SERPAPI_PRIVATE_KEY;
  return typeof value === "string" && value.trim() ? value : null;
}

function getSerpApiAccountScope() {
  const value = process.env.SERPAPI_ACCOUNT_SCOPE;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

module.exports = { getSerpApiPrivateKey, getSerpApiAccountScope };
