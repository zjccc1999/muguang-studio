import fs from 'node:fs/promises';
import { transform } from 'esbuild';

export async function resolve(specifier, context, nextResolve) {
  try { return await nextResolve(specifier, context); }
  catch (error) {
    if (!specifier.startsWith('.') || /\.[a-z]+$/i.test(specifier)) throw error;
    for (const extension of ['.ts', '.tsx']) {
      try { return await nextResolve(`${specifier}${extension}`, context); } catch {}
    }
    throw error;
  }
}

export async function load(url, context, nextLoad) {
  if (!/\.tsx?$/.test(url) || url.includes('/node_modules/')) return nextLoad(url, context);
  const source = await fs.readFile(new URL(url), 'utf8');
  const result = await transform(source, { loader: url.endsWith('.tsx') ? 'tsx' : 'ts', jsx: 'automatic', format: 'esm', target: 'es2022', sourcefile: new URL(url).pathname });
  return { format: 'module', source: result.code, shortCircuit: true };
}
