import sharp from 'sharp';

export const THEMES = {
  midnight: { a: '#071126', b: '#153f58', c: '#54c6d6', d: '#ffbd73', ink: '#f6f1e7' },
  ember: { a: '#210b0b', b: '#6f231e', c: '#f17a4f', d: '#ffd18c', ink: '#fff4e8' },
  jade: { a: '#081c1b', b: '#1c5147', c: '#69c4a2', d: '#eed38a', ink: '#f4f7ee' },
  plum: { a: '#160a25', b: '#522366', c: '#db73a7', d: '#ffca8f', ink: '#fff1f6' },
  cobalt: { a: '#07153f', b: '#2448b3', c: '#7da9ff', d: '#ffd173', ink: '#f4f6ff' },
  sand: { a: '#2a1b11', b: '#8b5d36', c: '#e6b77a', d: '#ffebbd', ink: '#fff8ec' }
};

function esc(value) {
  return String(value ?? '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
}

function grain(id = 'grain') {
  return `<filter id="${id}" x="-10%" y="-10%" width="120%" height="120%">
    <feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="3" seed="17" result="n"/>
    <feColorMatrix in="n" type="saturate" values="0"/>
    <feComponentTransfer><feFuncA type="table" tableValues="0 0.16"/></feComponentTransfer>
    <feBlend in="SourceGraphic" mode="soft-light"/>
  </filter>`;
}

function wrapLines(text, maxChars) {
  const chars = Array.from(String(text || ''));
  const lines = [];
  for (let i = 0; i < chars.length; i += maxChars) lines.push(chars.slice(i, i + maxChars).join(''));
  return lines.slice(0, 3);
}

export function posterSvg({
  title = '未命名短剧',
  kicker = 'MUGUANG ORIGINAL',
  subtitle = '',
  theme = 'midnight',
  index = 0,
  badge = '',
  width = 720,
  height = 1040
}) {
  const p = THEMES[theme] || THEMES.midnight;
  const w = width;
  const h = height;
  const titleLines = wrapLines(title, title.length > 7 ? 5 : 6);
  const titleSize = Math.min(Math.round(w * 0.135), Math.round(h * 0.1));
  const art = (() => {
    switch (index % 4) {
      case 0:
        return `<circle cx="${w * 0.72}" cy="${h * 0.34}" r="${w * 0.28}" fill="url(#sun)" opacity=".95"/>
          <circle cx="${w * 0.72}" cy="${h * 0.34}" r="${w * 0.19}" fill="${p.a}" opacity=".76"/>
          <path d="M0 ${h * 0.56} C ${w * 0.25} ${h * 0.48}, ${w * 0.4} ${h * 0.65}, ${w} ${h * 0.5} L ${w} ${h} L 0 ${h} Z" fill="${p.a}" opacity=".78"/>
          <path d="M0 ${h * 0.65} C ${w * 0.3} ${h * 0.57}, ${w * 0.48} ${h * 0.73}, ${w} ${h * 0.59}" fill="none" stroke="${p.c}" stroke-opacity=".4" stroke-width="2"/>`;
      case 1:
        return `<rect x="${w * 0.24}" y="${h * 0.17}" width="${w * 0.52}" height="${h * 0.44}" fill="url(#glass)" stroke="${p.ink}" stroke-opacity=".24" stroke-width="2"/>
          <rect x="${w * 0.3}" y="${h * 0.22}" width="${w * 0.4}" height="${h * 0.34}" fill="${p.a}" opacity=".46"/>
          <path d="M${w * 0.5} ${h * 0.17} L ${w * 0.5} ${h * 0.61} M${w * 0.24} ${h * 0.39} L ${w * 0.76} ${h * 0.39}" stroke="${p.ink}" stroke-opacity=".25" stroke-width="2"/>
          <circle cx="${w * 0.62}" cy="${h * 0.48}" r="${w * 0.1}" fill="${p.d}" opacity=".74"/>`;
      case 2:
        return `<path d="M0 ${h * 0.26} L ${w} ${h * 0.05} M0 ${h * 0.34} L ${w} ${h * 0.13} M0 ${h * 0.42} L ${w} ${h * 0.21}" stroke="${p.ink}" stroke-opacity=".13" stroke-width="1.5"/>
          <ellipse cx="${w * 0.5}" cy="${h * 0.42}" rx="${w * 0.26}" ry="${h * 0.17}" fill="url(#glass)" opacity=".86"/>
          <ellipse cx="${w * 0.5}" cy="${h * 0.42}" rx="${w * 0.14}" ry="${h * 0.1}" fill="${p.a}" opacity=".6"/>
          <circle cx="${w * 0.5}" cy="${h * 0.42}" r="${w * 0.028}" fill="${p.d}"/>`;
      default:
        return `<path d="M${w * 0.12} ${h * 0.6} L ${w * 0.48} ${h * 0.2} L ${w * 0.68} ${h * 0.36} L ${w * 0.92} ${h * 0.16} L ${w * 0.92} ${h * 0.62} L ${w * 0.12} ${h * 0.62} Z" fill="url(#glass)" opacity=".72"/>
          <path d="M${w * 0.12} ${h * 0.62} H ${w * 0.92}" stroke="${p.d}" stroke-opacity=".6" stroke-width="2"/>
          <circle cx="${w * 0.24}" cy="${h * 0.25}" r="${w * 0.07}" fill="${p.d}" opacity=".86"/>`;
    }
  })();
  const titleTspans = titleLines
    .map((line, i) => `<tspan x="${Math.round(w * 0.09)}" dy="${i === 0 ? 0 : titleSize * 1.15}">${esc(line)}</tspan>`)
    .join('');
  const titleY = h - 150 - (titleLines.length - 1) * titleSize * 0.52;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${p.a}"/><stop offset=".55" stop-color="${p.b}"/><stop offset="1" stop-color="${p.a}"/></linearGradient>
      <radialGradient id="glow" cx="72%" cy="30%" r="70%"><stop stop-color="${p.c}" stop-opacity=".72"/><stop offset="1" stop-color="${p.c}" stop-opacity="0"/></radialGradient>
      <radialGradient id="sun"><stop stop-color="${p.d}"/><stop offset="1" stop-color="${p.c}"/></radialGradient>
      <linearGradient id="glass" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${p.ink}" stop-opacity=".28"/><stop offset="1" stop-color="${p.c}" stop-opacity=".08"/></linearGradient>
      <linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${p.a}" stop-opacity="0"/><stop offset=".55" stop-color="${p.a}" stop-opacity=".52"/><stop offset="1" stop-color="${p.a}" stop-opacity=".97"/></linearGradient>
      ${grain()}
    </defs>
    <rect width="${w}" height="${h}" fill="url(#bg)"/>
    <rect width="${w}" height="${h}" fill="url(#glow)"/>
    <g opacity=".22" stroke="${p.ink}" stroke-width="1">
      ${Array.from({ length: 8 }, (_, i) => `<line x1="${w * 0.09 + i * w * 0.115}" y1="0" x2="${w * 0.09 + i * w * 0.115}" y2="${h}"/>`).join('')}
      <line x1="0" y1="${h * 0.16}" x2="${w}" y2="${h * 0.16}"/><line x1="0" y1="${h * 0.84}" x2="${w}" y2="${h * 0.84}"/>
    </g>
    <g filter="url(#grain)">${art}</g>
    <rect width="${w}" height="${h}" fill="url(#shade)"/>
    <g font-family="'Noto Sans SC','Microsoft YaHei',sans-serif">
      <text x="${w * 0.09}" y="${h * 0.105}" fill="${p.ink}" font-size="${Math.round(w * 0.026)}" letter-spacing="${Math.round(w * 0.008)}" opacity=".86">${esc(kicker)}</text>
      <line x1="${w * 0.09}" y1="${h * 0.125}" x2="${w * 0.34}" y2="${h * 0.125}" stroke="${p.d}" stroke-width="2"/>
      ${badge ? `<g><rect x="${w - 150}" y="${h * 0.064}" rx="17" width="108" height="34" fill="${p.ink}" fill-opacity=".13" stroke="${p.ink}" stroke-opacity=".26"/><text x="${w - 96}" y="${h * 0.088}" text-anchor="middle" fill="${p.ink}" font-size="${Math.round(w * 0.026)}">${esc(badge)}</text></g>` : ''}
      <text font-family="'Noto Serif SC','SimSun',serif" font-weight="800" font-size="${titleSize}" fill="${p.ink}" letter-spacing="${Math.round(titleSize * 0.02)}" y="${titleY}">${titleTspans}</text>
      <text x="${w * 0.09}" y="${h - 82}" font-size="${Math.round(w * 0.032)}" fill="${p.ink}" opacity=".72">${esc(subtitle || '一幕入戏 · 万帧成光')}</text>
      <text x="${w * 0.09}" y="${h - 46}" font-size="${Math.round(w * 0.022)}" fill="${p.d}" opacity=".9" letter-spacing="${Math.round(w * 0.006)}">MUGUANG AI SHORT DRAMA</text>
      <text x="${w - 54}" y="${h * 0.52}" transform="rotate(-90 ${w - 54} ${h * 0.52})" text-anchor="middle" font-size="${Math.round(w * 0.02)}" letter-spacing="5" fill="${p.ink}" opacity=".46">SHOT · STORY · SOUL</text>
    </g>
  </svg>`;
}

export function characterSvg({ name = '角色', role = '角色设定', theme = 'midnight', variant = 0, width = 800, height = 1000 }) {
  const p = THEMES[theme] || THEMES.midnight;
  const female = variant % 2 === 0;
  const hair = female
    ? `<path d="M275 402 C250 230 312 150 405 148 C510 148 560 228 522 420 C510 476 486 500 468 512 L470 388 C438 330 342 316 312 384 L306 512 C292 486 282 450 275 402Z" fill="#0a0c12"/>
       <path d="M286 430 C272 500 292 552 328 590 L348 388 C332 340 306 352 286 430Z" fill="#0d1018"/>`
    : `<path d="M290 360 C278 242 336 178 406 176 C470 174 526 228 514 344 C504 310 480 286 456 286 C412 314 336 318 308 366 L302 430Z" fill="#0b0d13"/>`;
  const body = female
    ? `<path d="M218 1000 C214 760 264 622 344 584 L366 516 C388 544 430 544 452 516 L474 584 C552 622 602 764 596 1000Z" fill="#111722"/>
       <path d="M366 516 L409 626 L452 516 L476 626 L410 742 L344 626Z" fill="#e9e2d5"/>
       <path d="M218 1000 C226 790 266 650 338 600 L356 1000Z" fill="${p.c}" opacity=".34"/>`
    : `<path d="M180 1000 C188 742 252 620 346 584 L368 512 C390 540 432 540 454 512 L476 584 C570 622 624 752 626 1000Z" fill="#10151d"/>
       <path d="M348 590 L410 710 L472 590 L486 1000 L336 1000Z" fill="#1c2635"/>
       <path d="M180 1000 C188 760 248 630 332 596 L338 1000Z" fill="${p.d}" opacity=".3"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 820 1000">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${p.a}"/><stop offset=".65" stop-color="${p.b}"/><stop offset="1" stop-color="${p.a}"/></linearGradient>
      <radialGradient id="rim" cx="68%" cy="33%" r="52%"><stop stop-color="${p.d}" stop-opacity=".8"/><stop offset=".55" stop-color="${p.c}" stop-opacity=".25"/><stop offset="1" stop-color="${p.c}" stop-opacity="0"/></radialGradient>
      <linearGradient id="skin" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#f2cdb2"/><stop offset=".58" stop-color="#c18e78"/><stop offset="1" stop-color="#6a4250"/></linearGradient>
      <linearGradient id="skinShade" x1="0" y1="0" x2="1" y2="0"><stop stop-color="${p.a}" stop-opacity=".1"/><stop offset="1" stop-color="${p.a}" stop-opacity=".72"/></linearGradient>
      <linearGradient id="bottom" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${p.a}" stop-opacity="0"/><stop offset="1" stop-color="${p.a}" stop-opacity=".94"/></linearGradient>
      ${grain()}
    </defs>
    <rect width="820" height="1000" fill="url(#bg)"/>
    <rect width="820" height="1000" fill="url(#rim)"/>
    <circle cx="625" cy="260" r="226" fill="none" stroke="${p.ink}" stroke-opacity=".15"/>
    <circle cx="625" cy="260" r="182" fill="none" stroke="${p.ink}" stroke-opacity=".1"/>
    <g filter="url(#grain)">
      ${body}
      <path d="M372 410 L450 410 L448 536 C430 562 390 562 372 536Z" fill="url(#skin)"/>
      ${hair}
      <ellipse cx="410" cy="388" rx="98" ry="130" fill="url(#skin)"/>
      <ellipse cx="410" cy="388" rx="98" ry="130" fill="url(#skinShade)"/>
      <path d="M318 360 C348 300 460 286 503 356 C462 326 374 330 326 386Z" fill="#0c0d12"/>
      <path d="M360 398 Q380 388 398 398 M432 398 Q450 388 470 398" fill="none" stroke="#30242a" stroke-width="5" stroke-linecap="round"/>
      <ellipse cx="380" cy="408" rx="8" ry="5" fill="#181317"/><ellipse cx="450" cy="408" rx="8" ry="5" fill="#181317"/>
      <path d="M409 410 L402 454 Q412 462 422 454" fill="none" stroke="#8e5f59" stroke-width="4" stroke-linecap="round" opacity=".75"/>
      <path d="M382 478 Q410 492 440 476 Q412 500 382 478Z" fill="#9a535b"/>
      <path d="M312 368 C352 300 460 290 508 360" fill="none" stroke="${p.d}" stroke-opacity=".6" stroke-width="5" stroke-linecap="round"/>
    </g>
    <rect y="650" width="820" height="350" fill="url(#bottom)"/>
    <g font-family="'Noto Sans SC','Microsoft YaHei',sans-serif">
      <text x="48" y="80" fill="${p.ink}" opacity=".74" font-size="20" letter-spacing="4">CHARACTER · ${String(variant + 1).padStart(2, '0')}</text>
      <text x="48" y="866" fill="${p.ink}" font-family="'Noto Serif SC','SimSun',serif" font-size="78" font-weight="800">${esc(name)}</text>
      <line x1="50" y1="892" x2="168" y2="892" stroke="${p.d}" stroke-width="3"/>
      <text x="48" y="936" fill="${p.ink}" opacity=".76" font-size="25">${esc(role)}</text>
      <text x="754" y="930" fill="${p.d}" opacity=".8" font-size="18" text-anchor="end" letter-spacing="3">REFERENCE SHEET</text>
    </g>
  </svg>`;
}

export function sceneSvg({ name = '场景', kind = 'harbor', theme = 'midnight', width = 1200, height = 820 }) {
  const p = THEMES[theme] || THEMES.midnight;
  const scenes = {
    harbor: `
      <ellipse cx="870" cy="230" rx="260" ry="260" fill="${p.c}" opacity=".19"/>
      <polygon points="786,176 1180,-60 1180,120" fill="${p.d}" opacity=".19"/>
      <rect x="0" y="490" width="1200" height="330" fill="#06101d"/>
      <path d="M0 505 C180 490 310 526 480 506 C680 486 860 522 1200 494 L1200 560 L0 560Z" fill="${p.c}" opacity=".18"/>
      ${Array.from({ length: 14 }, (_, i) => `<path d="M${70 + i * 82} ${535 + (i % 3) * 24} H${150 + i * 82}" stroke="${i % 2 ? p.d : p.c}" stroke-opacity="${0.2 + (i % 4) * 0.08}" stroke-width="${2 + (i % 3)}"/>`).join('')}
      <path d="M905 512 L930 246 L982 246 L1012 512Z" fill="#0a1522"/>
      <rect x="922" y="214" width="68" height="42" rx="4" fill="#102235"/>
      <rect x="936" y="226" width="40" height="18" fill="${p.d}" opacity=".92"/>
      <path d="M926 214 L960 178 L994 214Z" fill="#0c1827"/>
      <path d="M450 520 L520 520 L548 640 L426 640Z" fill="#0c1724"/>
      <path d="M500 420 C510 410 528 410 538 420 L532 520 L502 520Z" fill="#060a11"/>
      <circle cx="520" cy="394" r="18" fill="#060a11"/>
      <path d="M422 470 Q500 390 580 470" fill="none" stroke="#0a0f18" stroke-width="5"/>
      <g stroke="${p.c}" stroke-opacity=".22" stroke-width="1.5">${Array.from({ length: 28 }, (_, i) => `<line x1="${(i * 173) % 1200}" y1="${(i * 97) % 480}" x2="${((i * 173) % 1200) - 24}" y2="${((i * 97) % 480) + 54}"/>`).join('')}</g>`,
    studio: `
      <rect x="0" y="0" width="1200" height="820" fill="${p.a}"/>
      <rect x="720" y="86" width="386" height="440" fill="#173650" opacity=".85"/>
      <rect x="746" y="110" width="334" height="392" fill="${p.b}" opacity=".9"/>
      <path d="M746 502 L1080 110" stroke="${p.c}" stroke-opacity=".22" stroke-width="2"/>
      <ellipse cx="275" cy="278" rx="310" ry="230" fill="${p.d}" opacity=".19"/>
      <path d="M198 266 L252 148 L344 148 L398 266Z" fill="${p.d}" opacity=".9"/>
      <rect x="294" y="266" width="8" height="156" fill="#17110d"/>
      <ellipse cx="298" cy="426" rx="74" ry="18" fill="${p.a}"/>
      <rect x="0" y="562" width="1200" height="258" fill="#1b130f"/>
      <rect x="0" y="562" width="1200" height="18" fill="${p.d}" opacity=".23"/>
      <rect x="98" y="456" width="418" height="106" rx="6" fill="#3e291c"/>
      <rect x="128" y="310" width="16" height="250" fill="#2b1c14"/><rect x="334" y="334" width="14" height="226" fill="#2b1c14"/>
      ${[0, 1, 2, 3, 4, 5].map((i) => `<rect x="${158 + i * 111}" y="${350 + (i % 2) * 24}" width="80" height="86" rx="4" fill="${i % 2 ? '#102131' : '#513424'}" opacity=".9"/>`).join('')}
      <g transform="translate(714 500)"><rect width="150" height="94" rx="12" fill="#0d1016"/><circle cx="62" cy="50" r="33" fill="#1b2430" stroke="${p.d}" stroke-width="4"/><circle cx="62" cy="50" r="18" fill="#070b10"/><rect x="102" y="18" width="34" height="20" rx="4" fill="#26313d"/></g>`,
    darkroom: `
      <rect width="1200" height="820" fill="#100609"/>
      <radialGradient id="red" cx="50%" cy="38%" r="65%"><stop stop-color="#ff5a48" stop-opacity=".65"/><stop offset="1" stop-color="#ff3b2f" stop-opacity="0"/></radialGradient>
      <rect width="1200" height="820" fill="url(#red)"/>
      <circle cx="600" cy="142" r="44" fill="#ffb08f" opacity=".88"/>
      <line x1="600" y1="0" x2="600" y2="98" stroke="#301012" stroke-width="5"/>
      <g stroke="#1a090b" stroke-width="7"><line x1="0" y1="232" x2="1200" y2="232"/><line x1="0" y1="292" x2="1200" y2="292"/></g>
      ${[110, 250, 390, 530, 670, 810, 950].map((x, i) => `<g transform="translate(${x} ${250 + (i % 2) * 18}${i % 2 ? '' : ''}) rotate(${i % 2 ? 3 : -2})"><rect width="94" height="272" fill="#2b1014" stroke="#15070a" stroke-width="3"/>${[0, 1, 2, 3].map((j) => `<rect x="9" y="${12 + j * 63}" width="76" height="46" fill="${j === 1 && i === 3 ? '#ffc3a1' : '#0a0507'}" opacity=".86"/><circle cx="21" cy="${22 + j * 63}" r="2.5" fill="#ff7e65"/><circle cx="21" cy="${46 + j * 63}" r="2.5" fill="#ff7e65"/>`).join('')}</g>`).join('')}
      <rect x="0" y="650" width="1200" height="170" fill="#090506"/>
      <ellipse cx="278" cy="674" rx="190" ry="22" fill="#dd5e4f" opacity=".25"/>`,
    shop: `
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${p.c}"/><stop offset="1" stop-color="${p.d}"/></linearGradient>
      <rect width="1200" height="820" fill="url(#sky)"/>
      <circle cx="994" cy="145" r="76" fill="#fff4ce" opacity=".8"/>
      <rect x="118" y="226" width="674" height="470" fill="#f1d8b4"/>
      <path d="M88 300 L164 214 H750 L822 300Z" fill="#7c3e2b"/>
      <path d="M100 302 H810 V360 H100Z" fill="#cf6f54"/>
      ${Array.from({ length: 9 }, (_, i) => `<path d="M${100 + i * 78} 302 h78 v62 q-39 30 -78 0 Z" fill="${i % 2 ? '#f7e4c6' : '#a9503d'}"/>`).join('')}
      <rect x="164" y="410" width="560" height="286" fill="#34251d"/>
      <rect x="190" y="436" width="248" height="218" fill="#7ca7a3" opacity=".8"/>
      <rect x="470" y="436" width="226" height="286" fill="#4a2e20"/>
      <g fill="#f5c469">${[0, 1, 2, 3, 4].map((i) => `<circle cx="${222 + i * 46}" cy="${470 + (i % 2) * 18}" r="15"/>`).join('')}</g>
      <rect x="0" y="686" width="1200" height="134" fill="#3c2a21"/>
      <rect x="860" y="460" width="228" height="230" rx="8" fill="#2b1e18"/>
      <rect x="878" y="482" width="192" height="148" fill="#61422e"/>
      <text x="974" y="572" text-anchor="middle" font-family="'Noto Serif SC','SimSun',serif" font-size="42" fill="#ffe7b6">杂货铺</text>`,
    rooftop: `
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#16264e"/><stop offset=".52" stop-color="#ae5d62"/><stop offset="1" stop-color="#f3b36f"/></linearGradient>
      <rect width="1200" height="820" fill="url(#sky)"/>
      <circle cx="880" cy="398" r="118" fill="#ffd795" opacity=".88"/>
      <path d="M0 472 L100 430 L158 454 L248 384 L310 452 L420 422 L490 478 L600 436 L704 464 L790 406 L866 460 L962 420 L1040 448 L1112 388 L1200 432 L1200 820 L0 820Z" fill="#171c2d"/>
      ${Array.from({ length: 36 }, (_, i) => `<rect x="${18 + (i * 71) % 1160}" y="${498 + (i * 43) % 150}" width="6" height="8" fill="#ffd38a" opacity="${0.35 + (i % 4) * 0.15}"/>`).join('')}
      <rect x="0" y="670" width="1200" height="150" fill="#0d1320"/>
      <rect x="330" y="706" width="368" height="14" fill="#2d3447"/><rect x="352" y="720" width="12" height="84" fill="#22293b"/><rect x="664" y="720" width="12" height="84" fill="#22293b"/>
      <g transform="translate(480 614)"><circle cx="0" cy="34" r="21" fill="#0c111d"/><path d="M-24 180 L-16 68 Q0 48 16 68 L26 180Z" fill="#0c111d"/><rect x="18" y="54" width="42" height="68" rx="5" fill="#0c111d"/><circle cx="43" cy="62" r="9" fill="#52617a"/></g>`
  };
  const body = scenes[kind] || scenes.harbor;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 1200 820">
    <defs>
      <linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${p.a}" stop-opacity="0"/><stop offset=".62" stop-color="${p.a}" stop-opacity=".12"/><stop offset="1" stop-color="${p.a}" stop-opacity=".94"/></linearGradient>
      ${grain()}
    </defs>
    <g filter="url(#grain)">${body}</g>
    <rect width="1200" height="820" fill="url(#shade)"/>
    <g font-family="'Noto Sans SC','Microsoft YaHei',sans-serif">
      <text x="52" y="72" fill="${p.ink}" opacity=".8" font-size="19" letter-spacing="4">SCENE · LOCATION REFERENCE</text>
      <text x="52" y="738" fill="${p.ink}" font-family="'Noto Serif SC','SimSun',serif" font-weight="800" font-size="62">${esc(name)}</text>
      <text x="54" y="780" fill="${p.ink}" opacity=".68" font-size="21">电影感光影设定 · 16:9 参考画面</text>
    </g>
  </svg>`;
}

export function propSvg({ name = '道具', subtitle = 'KEY PROP', theme = 'plum', shape = 'camera', width = 900, height = 900 }) {
  const p = THEMES[theme] || THEMES.plum;
  let art = '';
  if (shape === 'camera') {
    art = `<rect x="220" y="284" width="460" height="322" rx="34" fill="#13161e" stroke="${p.d}" stroke-opacity=".35" stroke-width="3"/>
      <rect x="280" y="222" width="132" height="74" rx="14" fill="#1b202b"/>
      <rect x="564" y="244" width="76" height="44" rx="10" fill="${p.d}"/>
      <circle cx="448" cy="446" r="138" fill="#0a0c11" stroke="#38414f" stroke-width="16"/>
      <circle cx="448" cy="446" r="98" fill="#14233b" stroke="${p.c}" stroke-width="8"/>
      <circle cx="448" cy="446" r="64" fill="#09111e"/><circle cx="420" cy="415" r="20" fill="${p.c}" opacity=".55"/>
      <rect x="248" y="328" width="54" height="18" rx="7" fill="${p.d}" opacity=".7"/>`;
  } else if (shape === 'film') {
    art = `<g transform="rotate(-11 450 450)"><rect x="146" y="276" width="608" height="326" rx="18" fill="#111018" stroke="${p.d}" stroke-opacity=".3" stroke-width="3"/>
      ${Array.from({ length: 8 }, (_, i) => `<rect x="${178 + i * 24}" y="296" width="12" height="16" rx="3" fill="${p.d}" opacity=".7"/><rect x="${178 + i * 24}" y="566" width="12" height="16" rx="3" fill="${p.d}" opacity=".7"/>`).join('')}
      ${[0, 1, 2, 3].map((i) => `<rect x="${266 + i * 112}" y="326" width="92" height="220" rx="5" fill="${i === 1 ? p.b : '#203142'}"/><circle cx="${312 + i * 112}" cy="${414 + (i % 2) * 26}" r="25" fill="${i === 1 ? p.d : p.c}" opacity=".72"/>`).join('')}</g>`;
  } else {
    art = `<circle cx="450" cy="420" r="224" fill="none" stroke="${p.d}" stroke-width="24"/>
      <circle cx="450" cy="420" r="178" fill="#15101e" stroke="${p.c}" stroke-opacity=".5" stroke-width="5"/>
      <rect x="428" y="128" width="44" height="62" rx="12" fill="${p.d}"/>
      <circle cx="450" cy="420" r="18" fill="${p.d}"/>
      <line x1="450" y1="420" x2="532" y2="338" stroke="${p.ink}" stroke-width="12" stroke-linecap="round"/>
      <line x1="450" y1="420" x2="366" y2="468" stroke="${p.ink}" stroke-width="8" stroke-linecap="round"/>
      ${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => `<line x1="${450 + Math.cos(i * Math.PI / 6) * 148}" y1="${420 + Math.sin(i * Math.PI / 6) * 148}" x2="${450 + Math.cos(i * Math.PI / 6) * 168}" y2="${420 + Math.sin(i * Math.PI / 6) * 168}" stroke="${p.ink}" stroke-width="5" opacity=".7"/>`).join('')}`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 900 900">
    <defs>
      <radialGradient id="bg" cx="50%" cy="44%" r="72%"><stop stop-color="${p.b}"/><stop offset=".62" stop-color="${p.a}"/><stop offset="1" stop-color="#08070d"/></radialGradient>
      <radialGradient id="spot" cx="50%" cy="42%" r="40%"><stop stop-color="${p.c}" stop-opacity=".55"/><stop offset="1" stop-color="${p.c}" stop-opacity="0"/></radialGradient>
      ${grain()}
    </defs>
    <rect width="900" height="900" fill="url(#bg)"/><rect width="900" height="900" fill="url(#spot)"/>
    <g filter="url(#grain)">${art}</g>
    <rect y="670" width="900" height="230" fill="${p.a}" opacity=".6"/>
    <g font-family="'Noto Sans SC','Microsoft YaHei',sans-serif">
      <text x="56" y="78" fill="${p.ink}" opacity=".78" font-size="20" letter-spacing="4">PROP · ${esc(subtitle)}</text>
      <text x="56" y="806" fill="${p.ink}" font-family="'Noto Serif SC','SimSun',serif" font-weight="800" font-size="70">${esc(name)}</text>
      <text x="842" y="800" text-anchor="end" fill="${p.d}" font-size="18" letter-spacing="3">KEY OBJECT</text>
    </g>
  </svg>`;
}

export async function svgToPng(svg, outPath, quality = 88) {
  const buffer = Buffer.from(svg);
  if (outPath.toLowerCase().endsWith('.png')) {
    await sharp(buffer, { density: 144 }).png({ compressionLevel: 9 }).toFile(outPath);
  } else {
    await sharp(buffer, { density: 144 }).jpeg({ quality, mozjpeg: true }).toFile(outPath);
  }
  return outPath;
}

export function posterAspect(ratio = '9:16') {
  if (ratio === '16:9') return [1280, 720];
  if (ratio === '21:9') return [1344, 576];
  if (ratio === '4:3') return [960, 720];
  if (ratio === '3:4') return [720, 960];
  if (ratio === '1:1') return [900, 900];
  return [720, 1280];
}
