import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Map();
for (let i = 2; i < process.argv.length; i += 1) {
  const value = process.argv[i];
  if (!value.startsWith('--')) continue;
  const [key, inline] = value.slice(2).split('=', 2);
  if (inline !== undefined) args.set(key, inline);
  else if (process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) args.set(key, process.argv[++i]);
  else args.set(key, 'true');
}

const version = args.get('version') || readJson(path.join(root, 'package.json')).version || '0.0.0';
const platform = args.get('platform') || process.platform;
const outDir = path.resolve(root, args.get('out-dir') || 'release');
const tmpRoot = path.join(root, '.tmp', 'release');
const packageName = 'muguang-studio';
const proxy = process.env.MUGUANG_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy || '';

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function remove(target) { fs.rmSync(target, { recursive: true, force: true }); }
function mkdir(target) { fs.mkdirSync(target, { recursive: true }); }
function copyFile(source, target) { mkdir(path.dirname(target)); fs.copyFileSync(source, target); }
function isExcluded(relative) {
  const normalized = relative.replaceAll('\\', '/');
  return normalized === '.env' || normalized === '.git' || normalized.startsWith('.git/') ||
    normalized === 'release' || normalized.startsWith('release/') ||
    normalized === 'release-local' || normalized.startsWith('release-local/') ||
    /(?:^|\/)agent-config[^/]*\.json$/i.test(normalized) ||
    /(?:^|\/)mcp-config[^/]*\.json$/i.test(normalized) ||
    /\.local\.json$/i.test(normalized) ||
    normalized === 'initial-admin.txt' || normalized.endsWith('/initial-admin.txt') ||
    normalized === 'node_modules' || normalized.startsWith('node_modules/') ||
    normalized === 'data' || normalized.startsWith('data/') ||
    normalized === 'storage' || normalized.startsWith('storage/') ||
    normalized === 'logs' || normalized.startsWith('logs/') ||
    normalized === 'runtime' || normalized.startsWith('runtime/') ||
    normalized === '.runtime' || normalized.startsWith('.runtime/') ||
    normalized === '.tmp' || normalized.startsWith('.tmp/') ||
    normalized === 'dist/.vite' || normalized.startsWith('dist/.vite/') ||
    normalized.endsWith('.log') || normalized.endsWith('.zip') || normalized.endsWith('.tar.gz');
}
function copyTree(source, target, relative = '') {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const rel = relative ? path.join(relative, entry.name) : entry.name;
    if (isExcluded(rel)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(from, to, rel);
    else if (entry.isFile()) copyFile(from, to);
  }
}
function copyPaths(target, paths) {
  for (const entry of paths) {
    const source = path.join(root, entry);
    if (!fs.existsSync(source)) continue;
    const destination = path.join(target, entry);
    if (fs.statSync(source).isDirectory()) copyTree(source, destination, entry);
    else copyFile(source, destination);
  }
}
function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { cwd: root, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
}
function commandPath(name) {
  const result = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], { encoding: 'utf8' });
  if (result.status !== 0) return '';
  return String(result.stdout).split(/\r?\n/).find(Boolean) || '';
}
function sha256(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}
function archive(sourceDir, archivePath, kind) {
  mkdir(path.dirname(archivePath));
  const parent = path.dirname(sourceDir);
  const folder = path.basename(sourceDir);
  const tar = commandPath('tar');
  if (!tar) throw new Error('需要 tar 创建发行归档');
  if (kind === 'zip') run(tar, ['-a', '-c', '-f', archivePath, '-C', parent, folder]);
  else run(tar, ['-czf', archivePath, '-C', parent, folder]);
}
function writeReadme(dir, text) { fs.writeFileSync(path.join(dir, 'START-HERE.txt'), text, 'utf8'); }
function npmCommand() {
  const bundledCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(bundledCli)) return [process.execPath, bundledCli];
  if (process.platform === 'win32') return ['cmd.exe', '/d', '/s', '/c', 'npm ci --omit=dev --ignore-scripts=false'];
  return ['npm'];
}
function installProductionDependencies(appDir) {
  const env = { ...process.env };
  if (proxy) {
    if (!env.HTTP_PROXY && !env.http_proxy) env.HTTP_PROXY = proxy;
    if (!env.HTTPS_PROXY && !env.https_proxy) env.HTTPS_PROXY = proxy;
  }
  const commandSpec = npmCommand();
  const command = commandSpec[0];
  const commandArgs = commandSpec.length === 2
    ? [commandSpec[1], 'ci', '--omit=dev', '--ignore-scripts=false']
    : commandSpec.length > 1
      ? commandSpec.slice(1)
      : ['ci', '--omit=dev', '--ignore-scripts=false'];
  run(command, commandArgs, { cwd: appDir, env });
}
function findCsc() {
  const candidates = [
    process.env.CSC,
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
    commandPath('csc')
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}
function compileWindowsLauncher(destination) {
  const csc = findCsc();
  if (!csc) throw new Error('Windows 发行包需要 .NET Framework csc.exe，未找到编译器');
  const source = path.join(root, 'deploy', 'windows', 'launcher.cs');
  run(csc, ['/nologo', '/target:winexe', '/optimize+', `/out:${destination}`, source]);
}
function sourcePackage(stageDir, name, readme) {
  const pkg = path.join(stageDir, name);
  mkdir(pkg);
  copyPaths(pkg, [
    'package.json', 'package-lock.json', 'index.html', 'vite.config.js', 'tsconfig.json', '.env.example', 'README.md', 'LICENSE',
    'public', 'src', 'server', 'dist', 'scripts', 'tests', 'deploy', 'docs', '.github',
    'Dockerfile', 'compose.yaml', '.dockerignore', '.gitattributes'
  ]);
  writeReadme(pkg, readme);
  for (const file of ['scripts/install.sh', 'scripts/start.sh', 'scripts/stop.sh', 'scripts/install-release.sh', 'scripts/start.command', 'scripts/install.command']) {
    const target = path.join(pkg, file);
    if (fs.existsSync(target)) fs.chmodSync(target, 0o755);
  }
  return pkg;
}
function windowsPackage(stageDir) {
  const pkg = path.join(stageDir, `${packageName}-windows-x64`);
  const app = path.join(pkg, 'app');
  mkdir(app);
  copyPaths(app, ['package.json', 'package-lock.json', '.env.example', 'public', 'server', 'dist', 'scripts', 'README.md', 'LICENSE']);
  installProductionDependencies(app);
  const nodeDir = path.join(pkg, 'node');
  mkdir(nodeDir);
  copyFile(process.execPath, path.join(nodeDir, 'node.exe'));
  compileWindowsLauncher(path.join(pkg, 'launch.exe'));
  fs.writeFileSync(path.join(pkg, 'Stop Muguang.bat'), '@echo off\r\nlaunch.exe --stop\r\n', 'utf8');
  fs.writeFileSync(path.join(pkg, 'Status Muguang.bat'), '@echo off\r\nlaunch.exe --status\r\nif exist runtime\\run\\status.txt type runtime\\run\\status.txt\r\npause\r\n', 'utf8');
  writeReadme(pkg, [
    '幕光 Studio Windows x64 便携包',
    '',
    '双击 launch.exe 启动。它会使用包内 Node.js，数据写入 runtime\\data 与 runtime\\storage，日志写入 runtime\\logs。',
    '停止服务可双击「Stop Muguang.bat」。端口和 PID 保存在 runtime\\run。',
    '可复制 app\\.env.example 为 app\\.env 写入本机渠道配置，启动器不会覆盖已有 .env。',
    '此包不包含任何用户数据、日志或凭据。'
  ].join('\r\n'));
  return pkg;
}
function makeArtifact(pkg, targetPlatform) {
  const artifactName = targetPlatform === 'windows'
    ? `${packageName}-windows-x64-portable.zip`
    : targetPlatform === 'macos'
      ? `${packageName}-macos-arm64-source.tar.gz`
      : `${packageName}-linux-source.tar.gz`;
  const artifact = path.join(outDir, artifactName);
  archive(pkg, artifact, targetPlatform === 'windows' ? 'zip' : 'tar.gz');
  const artifacts = [artifact];
  if (targetPlatform === 'windows') {
    const launcherArtifact = path.join(outDir, `${packageName}-windows-x64-launch.exe`);
    copyFile(path.join(pkg, 'launch.exe'), launcherArtifact);
    artifacts.push(launcherArtifact);
  }
  return artifacts;
}

remove(tmpRoot);
mkdir(tmpRoot);
mkdir(outDir);
if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
  console.log('dist 不存在，先构建前端');
  run(process.execPath, [path.join(root, 'scripts', 'build.mjs')]);
}

const artifacts = [];
if (platform === 'windows' || platform === 'win32' || platform === 'all') {
  if (process.platform !== 'win32') throw new Error('Windows 便携包必须在 Windows runner 构建，以避免误打包其他平台 native modules');
  artifacts.push(...makeArtifact(windowsPackage(tmpRoot), 'windows'));
}
if (platform === 'linux' || platform === 'linux-x64' || platform === 'all') {
  artifacts.push(...makeArtifact(sourcePackage(tmpRoot, `${packageName}-linux-source`, '幕光 Studio Linux 源码发行包\n\n先运行 ./scripts/install.sh，再运行 ./scripts/start.sh。'), 'linux'));
}
if (platform === 'macos' || platform === 'darwin' || platform === 'macos-arm64' || platform === 'all') {
  artifacts.push(...makeArtifact(sourcePackage(tmpRoot, `${packageName}-macos-arm64-source`, '幕光 Studio macOS Apple Silicon 源码发行包\n\n本包未在 Windows 本机执行 macOS 原生依赖验证。请在 Apple Silicon runner 或目标 Mac 上运行 ./scripts/install.sh。'), 'macos'));
}
if (!artifacts.length) throw new Error(`未知平台：${platform}`);

const lines = artifacts.map((artifact) => `${sha256(artifact)}  ${path.basename(artifact)}`);
fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`, 'utf8');
for (const artifact of artifacts) fs.writeFileSync(`${artifact}.sha256`, `${sha256(artifact)}  ${path.basename(artifact)}\n`, 'utf8');
console.log(JSON.stringify({ version, platform, artifacts, checksums: lines }, null, 2));
