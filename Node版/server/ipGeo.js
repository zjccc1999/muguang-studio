import net from 'node:net';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { getSetting } from './db.js';

const cache = new Map();
const CACHE_TTL = 24 * 3600 * 1000;
const agents = new Map();
let ipipDisabledUntil = 0;

function proxyDispatcher() {
  const proxy = String(getSetting('outbound_proxy', '') || process.env.OUTBOUND_PROXY || '').trim();
  if (!proxy) return undefined;
  if (!agents.has(proxy)) agents.set(proxy, new ProxyAgent(proxy));
  return agents.get(proxy);
}

export function normalizeIp(ip) {
  let out = String(ip || '').trim();
  if (out.startsWith('::ffff:')) out = out.slice(7);
  if (out === '::1') out = '127.0.0.1';
  return out;
}

export function isPrivateIp(ip) {
  const clean = normalizeIp(ip);
  if (!net.isIP(clean)) return true;
  if (clean === '127.0.0.1' || clean === '0.0.0.0' || clean.startsWith('10.') || clean.startsWith('192.168.') || clean.startsWith('169.254.') || clean.startsWith('100.64.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(clean)) return true;
  if (/^(fc|fd|fe80)/i.test(clean)) return true;
  return false;
}

async function fetchJson(url, { headers = {}, timeoutMs = 6500 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await undiciFetch(url, {
      headers: { 'User-Agent': 'MuguangStudio/1.0 (+local-admin-ip-lookup)', Accept: 'application/json', ...headers },
      signal: controller.signal,
      dispatcher: proxyDispatcher()
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? 'timeout' : (error?.message || 'network error') };
  } finally { clearTimeout(timer); }
}

function uniqJoin(parts) {
  const list = parts.map((s) => String(s || '').trim()).filter(Boolean);
  return [...new Set(list)].join(' ');
}

async function lookupIpSb(ip) {
  const res = await fetchJson(`https://api.ip.sb/geoip/${encodeURIComponent(ip)}`);
  if (!res.ok || !res.data) return { ok: false, source: 'ip.sb', error: res.error || 'empty response' };
  const d = res.data;
  if (d.error) return { ok: false, source: 'ip.sb', error: d.reason || d.error || 'lookup failed' };
  const location = uniqJoin([d.country, d.region, d.city]);
  return {
    ok: true, source: 'ip.sb', country: d.country || '', region: d.region || '', city: d.city || '',
    isp: d.isp || d.organization || '', org: d.asn_organization || d.organization || '', asn: d.asn || null,
    location: location || '未知位置'
  };
}

async function lookupIpip(ip) {
  if (!net.isIPv4(ip)) return { ok: false, source: 'ipip.net', error: '免费接口仅支持 IPv4' };
  if (Date.now() < ipipDisabledUntil) return { ok: false, source: 'ipip.net', error: '免费接口暂时不可用，冷却中' };
  const token = String(process.env.IPIP_TOKEN || '').trim();
  if (token) {
    const res = await fetchJson(`https://ipapi.ipip.net/query/${encodeURIComponent(ip)}`, { headers: { Token: token } });
    if (res.ok && res.data?.ret === 'ok' && res.data?.data?.location) {
      const l = res.data.data.location;
      const location = uniqJoin([l.country_name, l.region_name, l.city_name]);
      return { ok: true, source: 'ipip.net', country: l.country_name || '', region: l.region_name || '', city: l.city_name || '', isp: l.isp_domain || l.line || '', org: l.owner_domain || '', location: location || '未知位置' };
    }
  }
  // ipip.net 官方免费接口：http://freeapi.ipip.net/{ip}，返回 [国家, 省, 市, 区/单位, 运营商]
  let lastError = 'unavailable';
  for (const url of [`http://freeapi.ipip.net/${encodeURIComponent(ip)}`, `https://freeapi.ipip.net/${encodeURIComponent(ip)}`]) {
    const res = await fetchJson(url, { timeoutMs: 4500 });
    if (res.ok && Array.isArray(res.data)) {
      const [country, region, city, district, isp] = res.data;
      const location = uniqJoin([country, region, city, district && district !== city ? district : '']);
      if (location) return { ok: true, source: 'ipip.net', country: country || '', region: region || '', city: city || '', isp: isp || '', org: '', location };
      lastError = 'empty response';
    } else {
      lastError = res.error || (res.data?.msg ? String(res.data.msg) : 'unavailable');
    }
  }
  ipipDisabledUntil = Date.now() + 10 * 60 * 1000;
  return { ok: false, source: 'ipip.net', error: lastError };
}

export async function lookupIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip) return { ip: '', private: true, location: '未知', isp: '', sources: {} };
  if (isPrivateIp(ip)) {
    const local = ip === '127.0.0.1' || ip === '::1';
    return { ip, private: true, location: local ? '本机回环地址' : '局域网内网地址', country: '', region: '', city: '', isp: local ? '本机' : '局域网', sources: {} };
  }
  const cached = cache.get(ip);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.value;
  const [ipSb, ipip] = await Promise.all([lookupIpSb(ip), lookupIpip(ip)]);
  const primary = ipip.ok ? ipip : ipSb.ok ? ipSb : null;
  const value = {
    ip, private: false,
    location: primary?.location || '归属地查询暂不可用',
    country: primary?.country || '', region: primary?.region || '', city: primary?.city || '',
    isp: primary?.isp || ipSb.isp || '', org: primary?.org || ipSb.org || '', asn: ipSb.asn || null,
    sources: { ipSb: { ok: ipSb.ok, location: ipSb.ok ? ipSb.location : '', error: ipSb.error || '' }, ipip: { ok: ipip.ok, location: ipip.ok ? ipip.location : '', error: ipip.error || '' } }
  };
  if (ipSb.ok || ipip.ok) cache.set(ip, { at: Date.now(), value });
  return value;
}

export async function lookupIps(ips = []) {
  const unique = [...new Set(ips.map(normalizeIp).filter(Boolean))].slice(0, 60);
  const values = await Promise.all(unique.map((ip) => lookupIp(ip).catch((error) => ({ ip, location: '查询失败', error: error?.message || '', sources: {} }))));
  const map = {};
  for (const value of values) map[value.ip] = value;
  return map;
}

export async function geoTest() {
  return lookupIp('8.8.8.8');
}
