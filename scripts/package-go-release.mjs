#!/usr/bin/env node
// Validates the six Go release binaries, writes SHA256SUMS.txt and (optionally)
// renders the GitHub Release notes. No Node runtime is bundled into the assets.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const tag = '[package-go-release]';

const RELEASE_TARGETS = [
  { platform: 'Windows', arch: 'amd64', file: 'muguang-go-windows-amd64.exe' },
  { platform: 'Windows', arch: 'arm64', file: 'muguang-go-windows-arm64.exe' },
  { platform: 'Linux', arch: 'amd64', file: 'muguang-go-linux-amd64' },
  { platform: 'Linux', arch: 'arm64', file: 'muguang-go-linux-arm64' },
  { platform: 'macOS (darwin)', arch: 'amd64', file: 'muguang-go-darwin-amd64' },
  { platform: 'macOS (darwin)', arch: 'arm64', file: 'muguang-go-darwin-arm64' },
];

const CHECKSUM_FILE = 'SHA256SUMS.txt';
const STABLE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

function log(message) {
  console.log(`${tag} ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function usage() {
  return [
    'Usage: node scripts/package-go-release.mjs [options]',
    '',
    'Options:',
    '  --dist <dir>         Directory containing the six downloaded binaries (default: dist)',
    '  --version <x.y.z>    Release version; required with --notes-file',
    '  --notes-file <file>  Write GitHub Release notes (Markdown) to this path',
    '  -h, --help           Show this help',
  ].join('\n');
}

function parse_args(argv) {
  const options = { dist: 'dist', version: null, notes_file: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next_value = () => {
      if (i + 1 >= argv.length) fail(`missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--dist') {
      options.dist = next_value();
    } else if (arg === '--version') {
      options.version = next_value();
    } else if (arg === '--notes-file') {
      options.notes_file = next_value();
    } else if (arg === '-h' || arg === '--help') {
      console.log(usage());
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}\n${usage()}`);
    }
  }
  if (options.version !== null && !STABLE_VERSION.test(options.version)) {
    fail(`version must look like MAJOR.MINOR.PATCH (got "${options.version}")`);
  }
  if (options.notes_file !== null && options.version === null) {
    fail('--notes-file requires --version');
  }
  return options;
}

function sha256_file(file_path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file_path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function validate_assets(dist_dir) {
  if (!fs.existsSync(dist_dir) || !fs.statSync(dist_dir).isDirectory()) {
    fail(`asset directory does not exist: ${dist_dir}`);
  }

  const expected = new Set(RELEASE_TARGETS.map((target) => target.file));
  const present = fs.readdirSync(dist_dir);
  const missing = [];
  const empty = [];
  const unexpected = present.filter((name) => name.startsWith('muguang-go-') && !expected.has(name));

  for (const target of RELEASE_TARGETS) {
    const file_path = path.join(dist_dir, target.file);
    let stat;
    try {
      stat = fs.statSync(file_path);
    } catch {
      missing.push(target.file);
      continue;
    }
    if (!stat.isFile()) {
      missing.push(target.file);
    } else if (stat.size === 0) {
      empty.push(target.file);
    }
  }

  if (missing.length > 0) fail(`missing release asset(s): ${missing.join(', ')}`);
  if (empty.length > 0) fail(`empty release asset(s): ${empty.join(', ')}`);
  if (unexpected.length > 0) fail(`unexpected muguang-go-* asset(s): ${unexpected.join(', ')}`);
}

function build_release_notes(version) {
  const lines = [
    `# Muguang Studio Go ${version}`,
    '',
    'Go 版现在是完整的单文件应用：同一个可执行文件已通过 `go:embed` 内嵌 React 前端、完整 Go 后端、SQLite 驱动与内置技能数据。运行时不再需要安装 Node.js 或 npm，也不需要额外的前端静态目录、`node_modules` 或启动脚本。',
    '',
    '旧的 Node 版（含 v2.0.9）发行包与备份保持原样，不会被本次发布删除或覆盖；Go 版作为独立资产发布，可与旧版并存。',
    '',
    '## 下载资产',
    '',
    '| 平台 | 架构 | 文件 |',
    '| --- | --- | --- |',
    ...RELEASE_TARGETS.map((target) => `| ${target.platform} | ${target.arch} | \`${target.file}\` |`),
    `| 校验文件 | - | \`${CHECKSUM_FILE}\` |`,
    '',
    '仅发布以上六个二进制与校验文件，不包含 Node.js、`node_modules` 或旧版安装包。',
    '',
    '## 运行',
    '',
    'Linux / macOS（首次运行先加执行权限）：',
    '',
    '```sh',
    'chmod +x ./muguang-go-linux-amd64',
    './muguang-go-linux-amd64 start --root <data-root>',
    '```',
    '',
    'Windows PowerShell：',
    '',
    '```powershell',
    '.\\muguang-go-windows-amd64.exe start --root <data-root>',
    '```',
    '',
    '请按下载的平台与架构替换文件名（例如 Apple Silicon 使用 `muguang-go-darwin-arm64`）。',
    '',
    '## 数据与升级',
    '',
    '`<data-root>` 是数据根目录（建议使用绝对路径），SQLite 数据库以及上传/生成文件、日志等运行数据都保存在其中。升级时替换可执行文件并继续对同一个 `<data-root>` 执行 `muguang start --root <data-root>`，既有 SQLite 数据会保留，无需重新初始化。升级前建议先备份整个数据目录。',
    '',
    '## 校验下载文件',
    '',
    '`SHA256SUMS.txt` 每行格式为 `<sha256>  <文件名>`，覆盖上面六个二进制。',
    '',
    'Linux：',
    '',
    '```sh',
    'sha256sum --check SHA256SUMS.txt',
    '```',
    '',
    'macOS：',
    '',
    '```sh',
    'shasum -a 256 -c SHA256SUMS.txt',
    '```',
    '',
    'Windows PowerShell：',
    '',
    '```powershell',
    "Get-Content .\\SHA256SUMS.txt | ForEach-Object {",
    "  $expected, $file = $_ -split '\\s+', 2",
    '  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLower()',
    '  if ($actual -ne $expected) { throw "checksum mismatch: $file" }',
    '  "OK  $file"',
    '}',
    '```',
    '',
  ];
  return lines.join('\n');
}

async function main() {
  const options = parse_args(process.argv.slice(2));
  const dist_dir = path.resolve(process.cwd(), options.dist);

  validate_assets(dist_dir);

  const hashes = new Map();
  for (const target of RELEASE_TARGETS) {
    hashes.set(target.file, await sha256_file(path.join(dist_dir, target.file)));
  }

  const sorted_files = [...hashes.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sums_text = sorted_files.map((file) => `${hashes.get(file)}  ${file}`).join('\n') + '\n';
  const sums_path = path.join(dist_dir, CHECKSUM_FILE);
  fs.writeFileSync(sums_path, sums_text, 'utf8');

  // Read back what was written and confirm it covers exactly the six assets.
  const written_lines = fs.readFileSync(sums_path, 'utf8').trimEnd().split('\n');
  if (written_lines.length !== RELEASE_TARGETS.length) {
    fail(`${CHECKSUM_FILE} has ${written_lines.length} lines, expected ${RELEASE_TARGETS.length}`);
  }
  const verified = new Map();
  for (const line of written_lines) {
    const match = /^([0-9a-f]{64})  (\S+)$/.exec(line);
    if (!match) fail(`malformed checksum line: ${line}`);
    verified.set(match[2], match[1]);
  }
  for (const target of RELEASE_TARGETS) {
    if (verified.get(target.file) !== hashes.get(target.file)) {
      fail(`checksum verification failed for ${target.file}`);
    }
  }

  log(`validated ${RELEASE_TARGETS.length} binaries in ${dist_dir}`);
  for (const file of sorted_files) {
    log(`  ${hashes.get(file)}  ${file}`);
  }
  log(`wrote ${sums_path}`);

  if (options.notes_file !== null) {
    const notes_path = path.resolve(process.cwd(), options.notes_file);
    fs.mkdirSync(path.dirname(notes_path), { recursive: true });
    fs.writeFileSync(notes_path, build_release_notes(options.version), 'utf8');
    log(`wrote release notes for ${options.version}: ${notes_path}`);
  }
}

main().catch((error) => {
  console.error(`${tag} error: ${error.message}`);
  process.exit(1);
});
