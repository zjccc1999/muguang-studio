// JavaScript ESM, server/shotNaming.js, Node.js 24+, pure shot naming rules.
export function nextDuplicateCode(sourceCode, existingCodes) {
  const base = String(sourceCode).match(/^(E\d+-F\d+)(?:-\d+)*$/)?.[1] || String(sourceCode);
  const used = new Set(existingCodes);
  let suffix = 1;
  while (used.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}
