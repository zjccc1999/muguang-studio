// JavaScript ESM, server/userUuid.js, Node.js 24+, all supported hosts.
import crypto from 'node:crypto';

export const USER_UUID_MIN_LENGTH = 4;
export const USER_UUID_MAX_LENGTH = 8;
const USER_UUID_PATTERN = new RegExp(`^[0-9]{${USER_UUID_MIN_LENGTH},${USER_UUID_MAX_LENGTH}}$`);

function invalidUserUuid() {
  const error = new Error(`用户 ID 需为 ${USER_UUID_MIN_LENGTH}–${USER_UUID_MAX_LENGTH} 位数字`);
  error.status = 400;
  return error;
}

export function isUserUuid(value) {
  return typeof value === 'string' && USER_UUID_PATTERN.test(value);
}

export function generateUserUuid({ isTaken = () => false } = {}) {
  for (let length = USER_UUID_MIN_LENGTH; length <= USER_UUID_MAX_LENGTH; length++) {
    const min = 10 ** (length - 1);
    const max = 10 ** length;
    for (let attempt = 0; attempt < 128; attempt++) {
      const candidate = String(crypto.randomInt(min, max));
      if (!isTaken(candidate)) return candidate;
    }
  }
  const error = new Error('无法生成唯一用户 ID，请减少用户数量或手动指定');
  error.status = 500;
  throw error;
}

export function normalizeUserUuid(value) {
  if (typeof value !== 'string') throw invalidUserUuid();
  const normalized = value.trim();
  if (!USER_UUID_PATTERN.test(normalized)) throw invalidUserUuid();
  return normalized;
}
