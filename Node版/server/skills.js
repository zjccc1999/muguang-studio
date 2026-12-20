import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT } from './env.js';
import { all, one, run, mapSkill, getSetting, setSetting } from './db.js';
import { nowIso } from './util.js';

const DATA_DIR = path.join(ROOT, 'server', 'skills-data');

function loadAssetContent() {
  const base = path.join(DATA_DIR, 'ai-short-drama-asset-designer');
  const main = fs.readFileSync(path.join(base, 'SKILL.md'), 'utf8');
  const charRef = fs.readFileSync(path.join(base, 'references', 'character-five-view.md'), 'utf8');
  const propRef = fs.readFileSync(path.join(base, 'references', 'prop-three-view.md'), 'utf8');
  return [
    main,
    '\n\n===== 固定参考文件：references/character-five-view.md =====\n', charRef,
    '\n\n===== 固定参考文件：references/prop-three-view.md =====\n', propRef
  ].join('\n');
}

function loadCostumeContent() {
  return fs.readFileSync(path.join(DATA_DIR, 'character-costume-designer', 'SKILL.md'), 'utf8');
}

function loadFlovaContent() {
  const base = path.join(DATA_DIR, 'flova-emotion-director-45s-shotlist');
  const main = fs.readFileSync(path.join(base, 'SKILL.md'), 'utf8');
  const parts = [main];
  for (const [title, file] of [
    ['情绪与表演参考（完整 50 条人物表演库）', 'emotion-performance-library.md'],
    ['景别与镜头语言', 'camera-language.md'],
    ['多语言对白时长参考', 'dialogue-timing.md']
  ]) {
    parts.push(`\n\n===== 必读参考：${title} · references/${file} =====\n`, fs.readFileSync(path.join(base, 'references', file), 'utf8'));
  }
  return parts.join('\n');
}

export function skillContentFingerprint(content) {
  return crypto.createHash('sha256').update(String(content || '').replace(/\r\n/g, '\n')).digest('hex');
}

const BUILTIN_DEFS = [
  {
    key: 'asset_designer', name: 'AI 短剧资产设计师', short_name: '资产设计师', badge: '图像提示词', output_type: 'image', tone: 'cobalt',
    description: '角色、道具、场景设定板提示词。支持文生图、人物参考图五格设定板与道具三视图固定模板。',
    task_label: '要设计的资产', task_placeholder: '例如：为林晚设计角色设定板；设计关键道具「旧底片」三视图；设计「雨夜老港口」无人物场景设定板……',
    default_instruction: '请根据剧本，为其中最重要的一个角色设计角色设定板。',
    fields: [
      { key: 'targetType', label: '对象类型', type: 'select', defaultValue: 'auto', options: [{ value: 'auto', label: '自动判断' }, { value: 'character', label: '角色' }, { value: 'prop', label: '道具' }, { value: 'scene', label: '场景' }] },
      { key: 'designMode', label: '版式 / 模式', type: 'select', defaultValue: 'auto', options: [{ value: 'auto', label: '按技能自动判断' }, { value: 'text', label: '文生图通用设定板' }, { value: 'ref-five-view', label: '人物参考图 · 五格设定板' }, { value: 'prop-three-view', label: '道具三视图固定模板' }] }
    ],
    content: loadAssetContent
  },
  {
    key: 'costume_designer', name: '角色服装设计师', short_name: '服装设计师', badge: '服装方案 + 绘图提示词', output_type: 'costume', tone: 'rose',
    description: '从身份、时代、场景与动作出发，输出完整服装设计方案与可直接用于 AI 绘图的提示词。',
    task_label: '角色与造型需求', task_placeholder: '例如：为林晚设计第一集雨夜造型——28 岁调查记者，清冷利落，需要在暴雨港口长时间行走……',
    default_instruction: '请根据剧本，为主角设计一套符合其身份、时代与主要场景的服装造型，并给出可直接绘图的参考提示词。',
    fields: [
      { key: 'promptOnly', label: '输出内容', type: 'select', defaultValue: 'full', options: [{ value: 'full', label: '完整设计方案 + 参考提示词' }, { value: 'prompt', label: '只要参考提示词' }] },
      { key: 'wardrobeScene', label: '适用场次 / 场景', type: 'text', defaultValue: '', placeholder: '可选，例如：第 1 集雨夜港口 / 日常 / 正式场合' }
    ],
    content: loadCostumeContent
  },
  {
    key: 'flova_emotion_director', name: 'Flova 情绪分镜导演', short_name: '情绪分镜导演', badge: '5–45 秒导演级分镜', output_type: 'storyboard', tone: 'violet',
    description: '最新 45 秒版：内置完整 50 条人物表演库、景别镜头语言与多语言对白时长参考，输出逐场共享提示词与 1–18 个有效编号镜头的导演级表演分镜。',
    task_label: '场次范围与补充要求', task_placeholder: '例如：处理第一集全部场次；或：只处理场次 1-1 与 1-2，强化林晚与顾沉重逢时的克制情绪，保留原台词……',
    default_instruction: '请处理剧本中的全部场次，按最新 45 秒版技能规范逐场输出完整的导演级表演分镜提示词，不省略任何场次。',
    fields: [
      { key: 'scope', label: '场次范围', type: 'select', defaultValue: 'all', options: [{ value: 'all', label: '剧本全部场次' }, { value: 'first_episode', label: '仅第一集 / 第一场' }, { value: 'custom', label: '由上方补充要求指定' }] },
      { key: 'resolutionNote', label: '画幅与画质', type: 'select', defaultValue: 'project', options: [{ value: 'project', label: '跟随项目主画幅' }, { value: '9:16', label: '9:16 竖屏' }, { value: '16:9', label: '16:9 横屏' }] }
    ],
    content: loadFlovaContent
  }
];

export function seedBuiltinSkills() {
  if (getSetting('skills_seeded_v1', '') === '1') { syncFlovaBuiltin(); return; }
  const now = nowIso();
  let order = 1;
  for (const def of BUILTIN_DEFS) {
    if (!one('SELECT id FROM skills WHERE key = ?', def.key)) {
      let content = '';
      try { content = def.content(); } catch (error) { console.warn('[skills] load builtin failed:', def.key, error?.message); }
      run(
        `INSERT INTO skills (key, name, short_name, badge, output_type, tone, description, task_label, task_placeholder, default_instruction, fields_json, content, builtin, enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
        def.key, def.name, def.short_name, def.badge, def.output_type, def.tone, def.description, def.task_label, def.task_placeholder, def.default_instruction,
        JSON.stringify(def.fields), content, order, now, now
      );
    }
    order++;
  }
  setSetting('skills_seeded_v1', '1');
  setSetting('flova_45s_seeded_v1', '1');
  setSetting('flova_builtin_fingerprint', skillContentFingerprint(loadFlovaContent()));
}

export function syncFlovaBuiltin() {
  const existing = one("SELECT * FROM skills WHERE key = 'flova_emotion_director'");
  if (!existing) return false;
  let content;
  try { content = loadFlovaContent(); }
  catch (error) { console.warn('[skills] load Flova builtin failed:', error?.message); return false; }
  const fingerprint = skillContentFingerprint(content);
  const appliedFingerprint = getSetting('flova_builtin_fingerprint', '');
  if (appliedFingerprint === fingerprint) return false;
  const currentFingerprint = skillContentFingerprint(existing.content);
  if (appliedFingerprint && currentFingerprint !== appliedFingerprint) {
    setSetting('flova_builtin_fingerprint', fingerprint);
    console.log('[skills] Flova 内置技能存在管理员自定义内容，已保留当前版本');
    return false;
  }
  const def = BUILTIN_DEFS.find((d) => d.key === 'flova_emotion_director');
  const refreshMetadata = getSetting('flova_45s_seeded_v1', '') !== '1';
  if (refreshMetadata) {
    run(
      `UPDATE skills SET name = ?, short_name = ?, badge = ?, description = ?, task_label = ?, task_placeholder = ?, default_instruction = ?, fields_json = ?, content = ?, builtin = 1, updated_at = ? WHERE id = ?`,
      def.name, def.short_name, def.badge, def.description, def.task_label, def.task_placeholder, def.default_instruction, JSON.stringify(def.fields), content, nowIso(), existing.id
    );
  } else {
    run('UPDATE skills SET content = ?, updated_at = ? WHERE id = ?', content, nowIso(), existing.id);
  }
  setSetting('flova_45s_seeded_v1', '1');
  setSetting('flova_builtin_fingerprint', fingerprint);
  console.log(`[skills] Flova 情绪分镜导演已${refreshMetadata ? '升级' : '同步'}为最新内置规范（${content.length} 字符）`);
  return true;
}

export function listSkills(includeDisabled = false, includeContent = false) {
  const rows = all(`SELECT * FROM skills ${includeDisabled ? '' : 'WHERE enabled = 1'} ORDER BY sort_order ASC, id ASC`);
  return rows.map((row) => mapSkill(row, includeContent));
}

export function getSkill(key, includeDisabled = true) {
  const row = one('SELECT * FROM skills WHERE key = ?', String(key || ''));
  if (!row) return null;
  if (!includeDisabled && !row.enabled) return null;
  return mapSkill(row, true);
}

export function normalizeSkillFields(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const used = new Set();
  for (let i = 0; i < input.length && out.length < 10; i++) {
    const raw = input[i] || {};
    const label = String(raw.label || '').trim().slice(0, 40);
    if (!label) continue;
    let key = String(raw.key || `field_${i + 1}`).trim().replace(/[^a-zA-Z0-9_]/g, '_');
    if (!/^[a-zA-Z]/.test(key)) key = `f_${key}`;
    while (used.has(key)) key = `${key}_${i + 1}`;
    used.add(key);
    const type = raw.type === 'select' ? 'select' : 'text';
    const options = type === 'select' && Array.isArray(raw.options)
      ? raw.options.map((o) => ({ value: String(o?.value ?? o ?? '').trim(), label: String(o?.label ?? o?.value ?? o ?? '').trim() })).filter((o) => o.value).slice(0, 20)
      : [];
    out.push({
      key, label, type,
      defaultValue: String(raw.defaultValue ?? '').slice(0, 200),
      placeholder: String(raw.placeholder ?? '').slice(0, 200),
      options: options.length ? options : (type === 'select' ? [{ value: 'auto', label: '自动' }] : [])
    });
  }
  return out;
}

export function normalizeSkillInput(body, existing = null) {
  const name = String(body.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 50) throw Object.assign(new Error('技能名称需为 1–50 个字符'), { status: 400 });
  const shortName = String(body.shortName ?? existing?.short_name ?? name).trim().slice(0, 16) || name.slice(0, 16);
  const description = String(body.description ?? existing?.description ?? '').trim().slice(0, 300);
  const content = String(body.content ?? existing?.content ?? '').trim();
  if (content.length < 20) throw Object.assign(new Error('技能规范内容至少需要 20 个字符'), { status: 400 });
  if (content.length > 400000) throw Object.assign(new Error('技能规范内容不能超过 400,000 个字符'), { status: 400 });
  const outputs = ['image', 'costume', 'storyboard', 'text'];
  const outputType = outputs.includes(body.outputType ?? existing?.output_type) ? (body.outputType ?? existing.output_type) : 'image';
  const tones = ['cobalt', 'rose', 'violet', 'green', 'amber'];
  const tone = tones.includes(body.tone ?? existing?.tone) ? (body.tone ?? existing.tone) : 'cobalt';
  const fields = normalizeSkillFields(body.fields ?? existing?.fields ?? []);
  return {
    name, short_name: shortName,
    badge: String(body.badge ?? existing?.badge ?? '自定义技能').trim().slice(0, 30) || '自定义技能',
    output_type: outputType, tone, description,
    task_label: String(body.taskLabel ?? existing?.task_label ?? '本次任务').trim().slice(0, 40) || '本次任务',
    task_placeholder: String(body.taskPlaceholder ?? existing?.task_placeholder ?? '').trim().slice(0, 300),
    default_instruction: String(body.defaultInstruction ?? existing?.default_instruction ?? '').trim().slice(0, 1000),
    fields_json: JSON.stringify(fields), content,
    enabled: body.enabled !== undefined ? (body.enabled ? 1 : 0) : (existing?.enabled ?? 1)
  };
}

const TARGET_LABELS = { auto: '自动判断（角色 / 道具 / 场景）', character: '角色', prop: '道具', scene: '场景' };
const DESIGN_MODE_LABELS = {
  auto: '按技能规则自动判断', text: '文生图通用设定板（不套用固定参考图编辑模板）',
  'ref-five-view': '人物参考图编辑五格设定板（必须原样使用 character-five-view.md 固定模板）',
  'prop-three-view': '道具三视图固定模板（必须原样使用 prop-three-view.md，仅替换道具插槽）'
};

export function buildSkillPrompt({ skillKey, project, script, instruction, options = {} }) {
  const skill = getSkill(skillKey);
  if (!skill) { const e = new Error('所选技能不存在或已被停用'); e.status = 400; throw e; }
  const content = skill.content || '';
  const builtinKey = skill.builtin ? skill.key : '__custom__';
  const aspect = options.resolutionNote && options.resolutionNote !== 'project' ? options.resolutionNote : (project.aspectRatio || '9:16');
  const system = [
    `你是「幕光 AI · 短剧工坊」内置的「${skill.name}」技能执行器。`,
    '必须完整、严格地遵循下方的技能规范，将用户提供的剧本与任务转化为最终可用的交付物。',
    '只输出最终交付物本身：不要开场寒暄，不要解释你正在使用什么技能，不要输出设计过程以外的自检报告，也不要用 Markdown 代码围栏包裹整份输出。',
    '如果剧本与任务描述有冲突，以本次用户任务和选项为准；如果剧本信息不足，可在规范允许的范围内做最小合理补全，不要追问。',
    '', '===== 技能规范开始 =====', content, '===== 技能规范结束 ====='
  ].join('\n');

  const optionLines = [];
  for (const field of skill.fields || []) {
    const value = options[field.key];
    const chosen = Array.isArray(field.options) ? field.options.find((o) => String(o.value) === String(value)) : null;
    if (field.key === 'targetType') optionLines.push(`对象类型：${TARGET_LABELS[options.targetType] || TARGET_LABELS.auto}`);
    else if (field.key === 'designMode') optionLines.push(`版式 / 模式：${DESIGN_MODE_LABELS[options.designMode] || DESIGN_MODE_LABELS.auto}`);
    else if (field.key === 'promptOnly') optionLines.push(`输出形式：${options.promptOnly === 'prompt' ? '只要参考提示词，省略设计分析' : '完整设计方案 + 参考提示词'}`);
    else if (field.key === 'wardrobeScene') { if (options.wardrobeScene) optionLines.push(`适用场次 / 场景：${options.wardrobeScene}`); }
    else if (field.key === 'scope') {
      const map = { all: '处理剧本中出现的每一个场次编号，逐场输出，禁止合并场次、禁止省略靠后的场次。', first_episode: '仅处理第一集（或第一场，以剧本实际编号为准）的场次。', custom: '场次范围以用户任务的明确指定为准；未指定时处理全部场次。' };
      optionLines.push(`场次范围：${map[options.scope] || map.all}`);
    } else if (field.key === 'resolutionNote') optionLines.push(`画幅：${aspect}${options.resolutionNote && options.resolutionNote !== 'project' ? '（用户明确指定）' : '（跟随项目主画幅）'}`);
    else optionLines.push(`${field.label}：${chosen?.label || value || field.defaultValue || ''}`);
  }

  let outputRule = '';
  if (builtinKey === 'asset_designer') {
    if (options.designMode === 'ref-five-view') outputRule = '本次必须执行「人物参考图编辑五格设定板」固定模板：完整保留 character-five-view.md 的固定结构与全部约束，不得改回通用角色设定板，也不得新增面板。';
    else if (options.designMode === 'prop-three-view') outputRule = '本次必须执行「道具三视图通用模板」：读取并原样保留 prop-three-view.md 的固定提示词与左、正、背三格布局，只替换 [这里写道具。] 一个插槽，不新增细节特写面板。';
    else outputRule = '本次只输出一个对象的最终绘图提示词，不要把多个对象拼在一起。';
    outputRule += '\n输出格式必须严格为：\n对象判断：<角色/道具/场景及类型说明>\n完整绘图提示词：\n<可直接复制使用的完整中文正向提示词>';
  } else if (builtinKey === 'costume_designer') {
    outputRule = options.promptOnly === 'prompt'
      ? '用户只要提示词：直接输出 `参考提示词：`，下一行给出完整可复制的中文正向绘图提示词，不输出设计分析。'
      : '先按技能维度逐项输出完整服装设计方案（风格定位、服装款式、颜色搭配、材质选择、配饰系统、时代考据），最后单独空一行输出：\n参考提示词：\n<一段可直接复制到 AI 绘图工具的完整中文正向提示词>';
  } else if (builtinKey === 'flova_emotion_director') {
    outputRule = [
      '输出要求（必须全部遵守，且以技能规范中最新的《Flova 情绪表演导演与分镜》45 秒版为准）：',
      '1. 对范围覆盖的每个原始场次编号分别单独输出一段分镜，严禁把多个场次合并进同一段，严禁省略任何场次，也不跨场次借用角色、台词、道具或剧情。',
      '2. 每段标题严格写成 `## 场次编号 总时长`（例如 `## 4-2 32秒`），总时长只写在标题中。每个输出片段必须在 5–45 秒以内，所有有效镜头合计 1–18 镜，镜头行不额外标注秒数。单个场次预计超过 45 秒时，仅在本场内部按清楚的事件或行为转折拆成 `4-2a`、`4-2b` 等独立子段，每段写全全部字段并保持段间站位、视线、道具与表演余韵连续。场次短于 5 秒时只预留成立所必需的反应或收尾空间，不拖慢动作。',
      '3. 每段必须完整包含且按顺序输出：`前置提示词（参与生成视频）：` 及其后的照片级写实、电影级调色等共享提示词；`【设备】拍摄设备与参数：`；`【场景时段与光线】`；动态的 `【整体人物站位】`（写明视频开头与视频结束的可见站位）；`【拍摄设备】`；`【清晰度与比例】`；`【仿真人】`；`【解说剧形式】`；`【negative_prompt】`；`镜头1` … `镜头N`；`【角色资产映射】`；`【场景资产映射】`；`【道具资产映射】`；以及 `后置提示词（参与生成视频）：` 后的 `【角色外观一致性】`。',
      '4. 每个镜头严格是连续的 `【景别】`、`【运镜】`、`【画面内容】`、`【台词】` 四行，不得缺行、换序或增写字段。画面内容只写该镜头实际能拍到的动作、视线、表演、空间、光线或道具，写清重要人物相对摄影机的身体朝向、可见脸部范围与视线目标；特写只写入画主体及其可见动作，手部特写必须写明手的主人、左右手、所持物件与画框裁切边界，禁止描写未入画角色的表演。',
      `5. 画幅只能有一个权威值，并与「${aspect}」保持一致：前置提示词之后【设备】中的画幅、【清晰度与比例】中的画幅，以及任何涉及画幅的字段都必须一致，不得同时出现多个画幅。`,
      '6. 台词只取剧本原语言实际发声部分，逐字准确、不改写、不省略、不调换顺序，并按发生顺序归属说话角色；保留完整句义与原词序，只有为维持口型准确且能自然接续时才按规范转为画外余声；删除 `【字幕：...】`、中文字幕和翻译性括号，不写进台词行、不参与口型或时长计算，剧情要求的可见文字只写在画面内容并标明画面文字；OS 要标记为内心独白且不张嘴；无台词镜头写 `【台词】：无（此时无人说话——沉默比台词沉重）`。',
      '7. 按原语言实际发声时长估算每句台词的说话时间。短剧、竖屏短剧或用户要求快节奏时，必须执行技能规范中的短剧快节奏模式：只按实际发声计时，动作与反应余量从紧，对白优先并镜，只把改变选择、揭示证据或产生笑点的反应单独切镜，不靠放慢表演或添加无效停顿凑时长；生成前抽查最长三条对白和每镜的 hold。一般场景仍为可见动作、观察与停顿留足时间，不堆砌无信息反应镜头。情绪与表演从所附完整表演库中选取最贴近本场的少量条目取材，最终只写自然、可拍摄的可见行为，不出现情绪编号、肌肉名、强度档位或设计层术语。',
      '8. 镜头调度、景别与运镜参考所附《景别与镜头语言》；多语言对白时长参考所附《多语言对白时长参考》。固定机位不得同时写推拉摇移；复合运镜要写清起点、路径、跟随对象与落幅构图。',
      '9. 只交付最终成片提示词正文：不写剧情分析、设计过程、自检表、镜头理由、开场白或总结，不使用代码围栏包裹整份输出。'
    ].join('\n');
  } else {
    if (skill.outputType === 'image') outputRule = '请直接输出最终可用的完整绘图提示词。若技能规范未规定输出格式，请使用：\n完整绘图提示词：\n<可直接复制到 AI 绘图工具的中文提示词>';
    else if (skill.outputType === 'costume') outputRule = '请输出最终服装方案；若包含绘图提示词，请以一行 `参考提示词：` 引出可直接复制的中文正向提示词。';
    else if (skill.outputType === 'storyboard') outputRule = '请严格按技能规范逐场输出完整分镜提示词，不合并场次、不省略场次，不写开场白与总结。';
    else outputRule = '请严格按技能规范直接输出最终交付物，不写开场白与总结。';
  }
  const chosenAspect = builtinKey === 'flova_emotion_director' ? aspect : (project.aspectRatio || '9:16');
  const user = [
    `【项目】《${project.title}》`,
    `【题材】${project.genre || '未填写'}　【视觉风格】${project.style || '未填写'}　【主画幅】${chosenAspect}`,
    project.synopsis ? `【故事梗概】${project.synopsis}` : '',
    '', `【本次任务】${instruction && instruction.trim() ? instruction.trim() : (skill.defaultInstruction || '请按技能规范完成本次任务。')}`,
    optionLines.length ? `【本次选项】\n${optionLines.map((l) => `- ${l}`).join('\n')}` : '',
    '', '【剧本正文】', script && script.trim() ? script.trim() : '（本次尚未上传剧本，请仅根据项目信息与本次任务进行设计。）',
    '', outputRule ? `【交付格式要求】\n${outputRule}` : ''
  ].filter(Boolean).join('\n');
  return { system, user, skill };
}
