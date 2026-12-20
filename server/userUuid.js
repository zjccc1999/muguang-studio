// JavaScript ESM, server/userUuid.js, Node.js 24+, all supported hosts.
import crypto from 'node:crypto';

export const USER_UUID_MIN_LENGTH = 4;
export const USER_UUID_MAX_LENGTH = 64;
const USER_UUID_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${USER_UUID_MIN_LENGTH},${USER_UUID_MAX_LENGTH}}$`);

export function generateUserUuid() {
  return crypto.randomUUID();
}

export function normalizeUserUuid(value) {
  if (typeof value !== 'string') {
    const error = new Error(`用户 UUID 需为 ${USER_UUID_MIN_LENGTH}–${USER_UUID_MAX_LENGTH} 位字母、数字、下划线或连字符`);
    error.status = 400;
    throw error;
  }
  const normalized = value.trim().toLowerCase();
  if (!USER_UUID_PATTERN.test(normalized)) {
    const error = new Error(`用户 UUID 需为 ${USER_UUID_MIN_LENGTH}–${USER_UUID_MAX_LENGTH} 位字母、数字、下划线或连字符`);
    error.status = 400;
    throw error;
  }
  return normalized;
}
