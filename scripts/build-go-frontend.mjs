#!/usr/bin/env node
// Builds the React frontend and stages it at <repo>/webdist/dist for go:embed.
// Supports both layouts:
//   - classic: <repo>/package.json + <repo>/src
//   - frontend: <repo>/frontend/package.json + <repo>/frontend/src
// frontend/ wins when it contains a package.json; the repository root is the Go
// application and the React frontend source tree lives in frontend/.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FRONTEND_DIR_NAME = 'frontend';
const tag = '[build-go-frontend]';

function log(message) {
  console.log(`${tag} ${message}`);
}

function fail(message) {
  console.error(`${tag} error: ${message}`);
  process.exit(1);
}

function is_truthy_env(value) {
  if (value === undefined) return false;
  return !['', '0', 'false'].includes(String(value).trim().toLowerCase());
}

function has_package_json(dir) {
  return fs.existsSync(path.join(dir, 'package.json'));
}

function resolve_frontend_dir() {
  const override = (process.env.MUGUANG_FRONTEND_DIR || '').trim();
  if (override) {
    const dir = path.resolve(root, override);
    if (!has_package_json(dir)) {
      fail(`MUGUANG_FRONTEND_DIR=${override} does not contain package.json (${dir})`);
    }
    return dir;
  }

  const frontend_candidate = path.join(root, FRONTEND_DIR_NAME);
  if (has_package_json(frontend_candidate)) return frontend_candidate;
  if (has_package_json(root)) return root;

  fail(`no package.json found in ${frontend_candidate} or ${root}`);
}

function run_npm(args, cwd) {
  log(`$ npm ${args.join(' ')}  (cwd: ${cwd})`);
  const is_windows = process.platform === 'win32';
  // Prefer npm's JS entrypoint next to the running node binary; avoids the
  // Windows .cmd shim (and child_process shell:true deprecation warnings).
  const bundled_cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  let command = is_windows ? 'npm.cmd' : 'npm';
  let command_args = args;
  if (fs.existsSync(bundled_cli)) {
    command = process.execPath;
    command_args = [bundled_cli, ...args];
  } else if (is_windows) {
    command = process.env.ComSpec || 'cmd.exe';
    command_args = ['/d', '/s', '/c', ['npm.cmd', ...args].join(' ')];
  }
  const result = spawnSync(command, command_args, {
    cwd,
    env: process.env,
    stdio: 'inherit',
  });
  if (result.error) fail(`failed to start npm: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`npm ${args.join(' ')} exited with ${result.status ?? result.signal}`);
  }
}

function assert_index_html(dir, label) {
  const index = path.join(dir, 'index.html');
  let stat;
  try {
    stat = fs.statSync(index);
  } catch {
    fail(`${label} is missing index.html: ${index}`);
  }
  if (!stat.isFile() || stat.size === 0) {
    fail(`${label} has an empty or non-file index.html: ${index}`);
  }
}

function stage_skills_data(frontend_dir) {
  const source = path.join(frontend_dir, 'skills-data');
  const target = path.join(root, 'webdist', 'skills-data');
  let stat;
  try {
    stat = fs.statSync(source);
  } catch {
    log(`no skills-data under ${path.relative(root, frontend_dir) || '.'}; keeping existing ${path.relative(root, target)}`);
    return;
  }
  if (!stat.isDirectory()) {
    log(`${path.relative(root, source)} is not a directory; keeping existing ${path.relative(root, target)}`);
    return;
  }

  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true, force: true });
  log(`staged ${source} -> ${target}`);
}

function main() {
  const frontend_dir = resolve_frontend_dir();
  const relative_frontend = path.relative(root, frontend_dir) || '.';
  log(`repo root: ${root}`);
  log(`frontend project: ${relative_frontend}`);

  const node_modules = path.join(frontend_dir, 'node_modules');
  const skip_ci = ['1', 'true'].includes(String(process.env.SKIP_NPM_CI || '').trim().toLowerCase());
  const ci_env = is_truthy_env(process.env.CI);
  const has_node_modules = fs.existsSync(node_modules);

  if (skip_ci) {
    if (!has_node_modules) {
      fail(`SKIP_NPM_CI=1 but ${node_modules} does not exist; run npm ci first`);
    }
    log('SKIP_NPM_CI is set; skipping npm ci');
  } else if (ci_env || !has_node_modules) {
    log(ci_env ? 'CI environment detected; running npm ci' : 'node_modules missing; running npm ci');
    run_npm(['ci'], frontend_dir);
  } else {
    log('node_modules present and not in CI; skipping npm ci (set CI=1 or delete node_modules to force)');
  }

  run_npm(['run', 'build'], frontend_dir);

  const source_dist = path.join(frontend_dir, 'dist');
  const target_dist = path.join(root, 'webdist', 'dist');
  assert_index_html(source_dist, 'frontend build output');

  if (path.resolve(source_dist) === path.resolve(target_dist)) {
    fail('frontend dist and webdist/dist resolve to the same directory');
  }

  fs.rmSync(target_dist, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target_dist), { recursive: true });
  fs.cpSync(source_dist, target_dist, { recursive: true, force: true });
  assert_index_html(target_dist, 'staged embed directory');

  stage_skills_data(frontend_dir);

  const placeholder = path.join(root, 'webdist', 'placeholder.txt');
  if (fs.existsSync(placeholder)) {
    log('kept webdist/placeholder.txt (only webdist/dist is replaced)');
  }
  log(`staged ${source_dist} -> ${target_dist}`);
  log('frontend build complete; webdist/dist/index.html and webdist/skills-data are ready for go:embed');
}

main();
