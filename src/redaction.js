'use strict';

const REDACTED = '[REDACTED]';

function normalizeSecrets(secrets) {
  const values = Array.isArray(secrets) ? secrets : [secrets];
  return values
    .filter((value) => typeof value === 'string' && value.length > 0)
    .sort((a, b) => b.length - a.length);
}

function redact(value, secrets = []) {
  let output = value === undefined || value === null ? '' : String(value);
  for (const secret of normalizeSecrets(secrets)) {
    output = output.split(secret).join(REDACTED);
  }
  output = output.replace(/(\bAuthorization\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`);
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`);
  return output;
}

function truncate(value, maxLength = 512) {
  const output = value === undefined || value === null ? '' : String(value);
  if (output.length <= maxLength) {
    return output;
  }
  return `${output.slice(0, Math.max(0, maxLength - 1))}…`;
}

module.exports = {
  REDACTED,
  redact,
  truncate,
};
