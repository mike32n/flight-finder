function isSnapshotFresh(snapshot, nowMs = Date.now()) {
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return false;
  }

  if (snapshot.status !== "complete") {
    return false;
  }

  if (
    !Number.isSafeInteger(snapshot.responseReceivedAtMs) ||
    snapshot.responseReceivedAtMs < 0
  ) {
    return false;
  }

  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    return false;
  }

  const ageMs = nowMs - snapshot.responseReceivedAtMs;
  return ageMs >= 0 && ageMs < 300000;
}

module.exports = isSnapshotFresh;
