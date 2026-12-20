import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, STORAGE_DIR } from './env.js';
import { ensureDir, fileExists, mediaUrlToPath, storagePath } from './util.js';
import { posterSvg, svgToPng, THEMES } from './art.js';

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
export const activeRenderers = new Map();

function even(n) {
  return Math.max(2, Math.round(n / 2) * 2);
}

export function dimensionsFor(resolution = '720P', ratio = '9:16') {
  const base = { '480P': 480, '720P': 720, '1080P': 1080, '2K': 1440, '4K': 2160 }[String(resolution).toUpperCase()] || 720;
  const r = !ratio || ['自适应', 'adaptive', 'auto'].includes(ratio) ? '9:16' : ratio;
  const [a, b] = r.split(':').map(Number);
  if (!a || !b || a === b) return { width: even(base), height: even(base) };
  if (a > b) return { width: even(base * a / b), height: even(base) };
  return { width: even(base), height: even(base * b / a) };
}

function relToRoot(filePath) {
  return path.relative(ROOT, filePath).replace(/\\/g, '/');
}

export async function probeMedia(filePath) {
  try {
    const { stdout } = await execFileAsync(FFPROBE, [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type,width,height,duration',
      '-of', 'json',
      filePath
    ], { timeout: 20000, windowsHide: true });
    const info = JSON.parse(stdout || '{}');
    const streams = info.streams || [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    return {
      duration: Number(info.format?.duration || video?.duration || audio?.duration || 0) || null,
      width: video?.width || null,
      height: video?.height || null,
      hasVideo: Boolean(video),
      hasAudio: Boolean(audio)
    };
  } catch {
    return { duration: null, width: null, height: null, hasVideo: false, hasAudio: false };
  }
}

export async function extractThumb(videoPath, thumbPath, atSeconds = 0.35) {
  ensureDir(path.dirname(thumbPath));
  try {
    await execFileAsync(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', String(atSeconds),
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', 'scale=640:-2',
      '-q:v', '4',
      thumbPath
    ], { timeout: 45000, windowsHide: true });
    return fileExists(thumbPath);
  } catch {
    return false;
  }
}

function resolveInputImage(gen) {
  const refs = gen.references || [];
  const images = refs.filter((ref) => ref.mediaType === 'image' || ref.type === 'image');
  const ordered = [
    ...images.filter((ref) => ref.category === 'scene'),
    ...images.filter((ref) => ref.category !== 'scene')
  ];
  for (const ref of ordered) {
    let file = ref.path && fileExists(ref.path) ? ref.path : mediaUrlToPath(ref.filePath);
    if (file && fileExists(file)) return file;
  }
  return null;
}

function resolveInputAudio(gen) {
  const refs = gen.references || [];
  for (const ref of refs) {
    if (ref.mediaType === 'audio' || ref.type === 'audio') {
      const file = ref.path && fileExists(ref.path) ? ref.path : mediaUrlToPath(ref.filePath);
      if (file && fileExists(file)) return file;
    }
  }
  return null;
}

function cleanLine(text, max = 26) {
  const chars = Array.from(String(text || '').replace(/\s+/g, ' ').trim());
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, max - 1).join('') + '…';
}

function fontFile(bold = false) {
  const candidates = bold
    ? ['C:/Windows/Fonts/msyhbd.ttc', 'C:/Windows/Fonts/NotoSansSC-VF.ttf', 'C:/Windows/Fonts/simhei.ttf']
    : ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/NotoSansSC-VF.ttf', 'C:/Windows/Fonts/simsun.ttc'];
  return candidates.find((p) => fileExists(p)) || candidates[0];
}

function ffPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1\\:');
}

export async function renderDemoVideo({
  gen,
  outputPath,
  tmpDir,
  options = {},
  onProgress = () => {},
  onProcess = () => {},
  timeoutMs = 0
}) {
  ensureDir(path.dirname(outputPath));
  ensureDir(tmpDir);
  const dims = options.width && options.height ? { width: options.width, height: options.height } : dimensionsFor(gen.resolution, options.ratio || gen.ratio);
  const width = even(dims.width);
  const height = even(dims.height);
  const duration = Math.max(2, Math.min(30, Number(gen.duration) || 5));
  const frames = Math.round(duration * 24);
  const aspect = width / height;

  let imagePath = resolveInputImage(gen);
  if (!imagePath) {
    const themeKey = Object.prototype.hasOwnProperty.call(THEMES, options.coverTheme) ? options.coverTheme : 'midnight';
    const svg = posterSvg({
      title: options.projectTitle || gen.projectTitle || '一夜成片',
      kicker: 'MUGUANG STUDIO · DEMO RENDER',
      subtitle: '本地演示样片 · 非 AI 模型生成',
      theme: themeKey,
      index: (String(gen.id).charCodeAt(2) || 0) % 4,
      badge: '演示渲染',
      width: Math.round(width * 0.8),
      height: Math.round(width * 0.8 / aspect)
    });
    imagePath = path.join(tmpDir, 'source-poster.png');
    await svgToPng(svg, imagePath);
  }

  const title = cleanLine(options.shotTitle || gen.shotTitle || '本地演示样片', aspect < 0.8 ? 13 : 20);
  const caption = cleanLine(gen.prompt || '把一句灵感，拍成一帧光影。', aspect < 0.8 ? 17 : 42);
  const kicker = `MUGUANG · 本地演示渲染 · ${String(gen.resolution || '720P')}`;
  const titleFile = path.join(tmpDir, 'title.txt');
  const captionFile = path.join(tmpDir, 'caption.txt');
  const kickerFile = path.join(tmpDir, 'kicker.txt');
  fs.writeFileSync(titleFile, title, 'utf8');
  fs.writeFileSync(captionFile, caption, 'utf8');
  fs.writeFileSync(kickerFile, kicker, 'utf8');

  const boldFont = ffPath(fontFile(true));
  const regularFont = ffPath(fontFile(false));
  const titleSize = Math.round(Math.min(width * 0.062, height * 0.042));
  const capSize = Math.round(Math.max(13, Math.min(width * 0.031, height * 0.021)));
  const kickSize = Math.round(Math.max(11, Math.min(width * 0.022, height * 0.016)));
  const pad = Math.round(Math.min(width, height) * 0.06);
  const lowerY = Math.round(height * (aspect < 0.8 ? 0.775 : 0.79));
  const capY = Math.round(lowerY + titleSize * 1.55);
  const audioFile = resolveInputAudio(gen);
  const fadeOutStart = Math.max(0, duration - 0.75);
  const titleRelative = relToRoot(titleFile);
  const captionRelative = relToRoot(captionFile);
  const kickerRelative = relToRoot(kickerFile);
  const durationFade = Math.max(0.3, duration - 0.65);

  const textAndGrade = [
    `drawbox=x=0:y=${Math.round(height * 0.66)}:w=iw:h=${height - Math.round(height * 0.66)}:color=black@0.24:t=fill`,
    `drawbox=x=0:y=0:w=iw:h=${Math.round(height * 0.15)}:color=black@0.16:t=fill`,
    `drawtext=fontfile='${boldFont}':textfile='${kickerRelative}':expansion=none:fontcolor=white@0.88:fontsize=${kickSize}:x=${pad}:y=${Math.round(height * 0.058)}`,
    `drawtext=fontfile='${boldFont}':textfile='${titleRelative}':expansion=none:fontcolor=white:fontsize=${titleSize}:x=${pad}:y=${lowerY}`,
    `drawtext=fontfile='${regularFont}':textfile='${captionRelative}':expansion=none:fontcolor=white@0.78:fontsize=${capSize}:x=${pad}:y=${capY}`,
    `drawbox=x=${pad}:y=${Math.round(capY + capSize * 2.3)}:w=${Math.round(Math.min(width * 0.16, 110))}:h=4:color=0xffb25c@0.95:t=fill`,
    `drawbox=x=0:y=${height - 5}:w=iw:h=5:color=0xffb25c@0.85:t=fill`,
    `fade=t=in:st=0:d=0.55`,
    `fade=t=out:st=${fadeOutStart}:d=0.75`
  ].join(',');

  const vf = [
    `[0:v]scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${width * 2}:${height * 2}`,
    `zoompan=z='1+0.095*on/${frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=24`,
    `noise=alls=4:allf=t+u`,
    `vignette=PI/4.8`,
    textAndGrade,
    'format=yuv420p[v]'
  ].join(',');

  const args = ['-hide_banner', '-loglevel', 'warning', '-y', '-i', imagePath];
  let af;
  if (audioFile) {
    args.push('-stream_loop', '-1', '-i', audioFile);
    af = `[1:a]atrim=0:${duration},asetpts=PTS-STARTPTS,volume=0.88,afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0.1, duration - 0.9)}:d=0.9[a]`;
  } else {
    args.push('-f', 'lavfi', '-t', String(duration), '-i', 'sine=frequency=110:sample_rate=44100');
    af = `[1:a]volume=0.1,tremolo=f=0.11:d=0.45,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(0.1, duration - 1.35)}:d=1.35[a]`;
  }
  const filterFile = path.join(tmpDir, 'filter.txt');
  fs.writeFileSync(filterFile, `${vf};\n${af}`, 'utf8');
  args.push(
    '-filter_complex_script', relToRoot(filterFile),
    '-map', '[v]', '-map', '[a]',
    '-t', String(duration),
    '-r', '24',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
    '-movflags', '+faststart',
    outputPath
  );

  let ffmpegLog = '';
  await new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    activeRenderers.set(gen.id, { child, canceled: false });
    onProcess(child);
    let timedOut = false;
    const timeoutTimer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs) : null;
    let lastProgress = -1;
    let lastUpdate = 0;
    const timer = setInterval(() => {
      const current = activeRenderers.get(gen.id);
      const entry = current || { canceled: false };
      const match = ffmpegLog.match(/time=(\d+):(\d+):([\d.]+)/g);
      if (match && match.length) {
        const parts = match[match.length - 1].slice(5).split(':').map(Number);
        const seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
        const pct = Math.max(30, Math.min(92, Math.round(25 + (seconds / duration) * 68)));
        const now = Date.now();
        if (pct !== lastProgress && now - lastUpdate > 700) {
          lastProgress = pct;
          lastUpdate = now;
          onProgress(pct, '演示通道正在合成动态样片');
        }
      }
      if (entry.canceled && !child.killed) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 250);
    child.stderr.on('data', (chunk) => {
      ffmpegLog += chunk.toString();
      if (ffmpegLog.length > 30000) ffmpegLog = ffmpegLog.slice(-30000);
    });
    child.on('error', (error) => {
      clearInterval(timer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      activeRenderers.delete(gen.id);
      reject(new Error(`无法启动 FFmpeg：${error.message}`));
    });
    child.on('close', (code) => {
      clearInterval(timer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      const state = activeRenderers.get(gen.id);
      activeRenderers.delete(gen.id);
      if (state?.canceled) {
        const error = new Error('任务已取消');
        error.code = 'CANCELED';
        reject(error);
      } else if (timedOut) {
        reject(new Error('本地演示渲染超过渠道超时时间'));
      } else if (code !== 0) {
        reject(new Error(`FFmpeg 合成失败（退出码 ${code}）：${ffmpegLog.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 300)}`));
      } else {
        resolve();
      }
    });
  });

  onProgress(96, '正在生成成片封面');
  const thumbPath = storagePath('thumbs', `${gen.id}.jpg`);
  await extractThumb(outputPath, thumbPath, Math.min(0.4, duration / 3));
  const probe = await probeMedia(outputPath);
  return {
    outputPath,
    width: probe.width || width,
    height: probe.height || height,
    duration: probe.duration || duration
  };
}

export function cancelRenderer(genId) {
  const entry = activeRenderers.get(genId);
  if (!entry) return false;
  entry.canceled = true;
  try { entry.child.kill('SIGKILL'); } catch {}
  return true;
}
