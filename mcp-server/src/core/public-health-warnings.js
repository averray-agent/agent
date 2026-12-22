const privateFields = new Set([
  "sessionId", "sessionIds", "wallet", "wallets", "jobId", "jobIds",
  "claimant", "claimants", "address", "addresses", "account", "ref", "prUrl"
]);

// Admin readers share the cached originals. Copy only public scalar fields.
export function toPublicHealthWarnings(warnings) {
  if (!Array.isArray(warnings)) return [];
  return warnings.map(warning => {
    if (!warning || typeof warning !== "object" || Array.isArray(warning)) return {};
    return Object.fromEntries(Object.entries(warning).filter(([key, value]) => {
      if (key === "code") return true;
      if (privateFields.has(key)) return false;
      if (typeof value === "string") return !/0x[0-9a-fA-F]{40}/.test(value);
      return value === null || typeof value === "number" || typeof value === "boolean";
    }));
  });
}
