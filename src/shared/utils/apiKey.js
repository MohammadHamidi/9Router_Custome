import crypto from "crypto";

// Public built-in value: keys still work with it (they are validated by DB lookup), but the check
// digits are then forgeable. Startup warns and /api/provisioning/v1/whoami reports it.
const DEFAULT_API_KEY_SECRET = "endpoint-proxy-api-key-secret";
const API_KEY_SECRET = process.env.API_KEY_SECRET || DEFAULT_API_KEY_SECRET;

// 16 random bytes = 128 bits, hex so it never contains the "-" separator.
// Keys made before this have a 6-character keyId; parseApiKey accepts both.
const KEY_ID_BYTES = 16;

/** True when the server has its own API_KEY_SECRET (never exposes the value). */
export function isApiKeySecretConfigured() {
  const v = process.env.API_KEY_SECRET;
  return Boolean(v) && v !== DEFAULT_API_KEY_SECRET;
}

/**
 * Generate a 32-hex-char keyId from the OS CSPRNG.
 */
function generateKeyId() {
  return crypto.randomBytes(KEY_ID_BYTES).toString("hex");
}

/**
 * Generate CRC (8-char HMAC)
 */
function generateCrc(machineId, keyId) {
  return crypto
    .createHmac("sha256", API_KEY_SECRET)
    .update(machineId + keyId)
    .digest("hex")
    .slice(0, 8);
}

/**
 * Generate API key with machineId embedded
 * Format: sk-{machineId}-{keyId}-{crc8}
 * @param {string} machineId - 16-char machine ID
 * @returns {{ key: string, keyId: string }}
 */
export function generateApiKeyWithMachine(machineId) {
  const keyId = generateKeyId();
  const crc = generateCrc(machineId, keyId);
  const key = `sk-${machineId}-${keyId}-${crc}`;
  return { key, keyId };
}

/**
 * Parse API key and extract machineId + keyId
 * Supports both formats:
 * - New: sk-{machineId}-{keyId}-{crc8}  (keyId: 32 hex chars, or 6 chars for keys made earlier;
 *   the length is not checked, so both stay valid)
 * - Old: sk-{random8}
 * @param {string} apiKey
 * @returns {{ machineId: string, keyId: string, isNewFormat: boolean } | null}
 */
export function parseApiKey(apiKey) {
  if (!apiKey || !apiKey.startsWith("sk-")) return null;

  const parts = apiKey.split("-");
  
  // New format: sk-{machineId}-{keyId}-{crc8} = 4 parts
  if (parts.length === 4) {
    const [, machineId, keyId, crc] = parts;
    
    // Validate CRC
    const expectedCrc = generateCrc(machineId, keyId);
    if (crc !== expectedCrc) return null;
    
    return { machineId, keyId, isNewFormat: true };
  }
  
  // Old format: sk-{random8} = 2 parts
  if (parts.length === 2) {
    return { machineId: null, keyId: parts[1], isNewFormat: false };
  }
  
  return null;
}

/**
 * Verify API key CRC (only for new format)
 * @param {string} apiKey
 * @returns {boolean}
 */
export function verifyApiKeyCrc(apiKey) {
  const parsed = parseApiKey(apiKey);
  if (!parsed) return false;
  
  // Old format doesn't have CRC, always valid if parsed
  if (!parsed.isNewFormat) return true;
  
  // New format already verified in parseApiKey
  return true;
}

/**
 * Check if API key is new format (contains machineId)
 * @param {string} apiKey
 * @returns {boolean}
 */
export function isNewFormatKey(apiKey) {
  const parsed = parseApiKey(apiKey);
  return parsed?.isNewFormat === true;
}

