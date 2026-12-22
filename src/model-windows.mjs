import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const reserved = new Set(['__proto__', 'constructor', 'prototype']);
const validKey = k => typeof k === 'string' && !reserved.has(k);
const table = v => v && typeof v === 'object' && !Array.isArray(v);
// v0.10.4 复审 W33（第 10 批，深审 #11）：上界钳——1e15 级手编窗口放行会让 usable 天文
// 数字 → 水位永不触发（fail-open）；真实模型上限约 2M（2^21），域外按垃圾走兜底。
// v0.10.4 复审 W39（第 11 批，复审 #2）：导出共享——三处字面重复有漂移风险
export const WINDOW_MAX = 2 ** 21;
const validWindow = w => Number.isSafeInteger(w) && w >= 1024 && w <= WINDOW_MAX;

export const modelKey = (provider, model) => JSON.stringify([provider ?? '', model ?? '']);

// 只合并窗口和输出预算。宿主未给出的字段（例如内置 k̂ 先验）不能在重启时丢失。
function merge(models, provider, model, entry) {
  if (!validKey(provider) || !validKey(model) || !table(entry)) return;
  const group = Object.hasOwn(models, provider) && table(models[provider])
    ? models[provider] : (models[provider] = {});
  const prev = Object.hasOwn(group, model) && table(group[model]) ? group[model] : {};
  const window = validWindow(entry.window) ? entry.window : prev.window;
  if (!validWindow(window)) return;
  const next = { ...prev, window };
  if (Number.isSafeInteger(entry.output) && entry.output > 0 && entry.output < window) {
    next.output = entry.output;
  }
  group[model] = next;
}

// 同一插件的所有会话共享一个模型表。不同数据目录和导出的 DEFAULT_MODELS 互相隔离。
export class ModelWindows {
  constructor(dir, defaults, ttl, log) {
    this.path = join(dir, 'models.learned.json');
    this.models = structuredClone(defaults);
    this.cache = new Map();
    this.ttl = Number.isFinite(ttl) && ttl >= 1000 ? ttl : 1_800_000;
    this.log = log;
    try {
      for (const [provider, group] of Object.entries(this.read())) {
        if (!table(group)) continue;
        for (const [model, entry] of Object.entries(group)) merge(this.models, provider, model, entry);
      }
    } catch (e) {
      this.log('warn', '学习窗口读取失败，沿用内置模型表：' + e.message);
    }
  }

  read() {
    try {
      const disk = JSON.parse(readFileSync(this.path, 'utf8'));
      if (!table(disk)) throw new TypeError('窗口记录必须为对象');
      return disk;
    } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw e;
    }
  }

  save(provider, model, entry) {
    let tmp;
    try {
      const disk = this.read();
      merge(disk, provider, model, entry);
      tmp = this.path + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      writeFileSync(tmp, JSON.stringify(disk, null, 2), 'utf8');
      renameSync(tmp, this.path);
    } catch (e) {
      if (tmp) try { unlinkSync(tmp); } catch {}
      // v0.10.4 复审 W34（第 10 批，深审 #8）：盘上 JSON 损坏此前令所有 save 永久失败、
      // 学习表停更且无自愈——备份原文（.corrupt-<ts>）后以内存视图（defaults+本次 merge）
      // 重建；learned 表可从宿主重解析，备份留人工恢复。重建失败仍 loud。
      // 注意：本次 entry 只 merge 进了 disk 视图（read 已抛），重建前须并入 this.models
      // v0.10.4 复审 W39（第 11 批，复审 #4）：TypeError（合法 JSON 但形状错，read:52 抛出）
      // 与 SyntaxError 同策略纳入备份重建——此前形状错文件令学习表永久停更且无备份
      if (e instanceof SyntaxError || e instanceof TypeError) {
        // W39（复审 #3）：备份名加 rand 防同毫秒碰撞静默丢备份
        try { renameSync(this.path, `${this.path}.corrupt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`); } catch {}
        try {
          merge(this.models, provider, model, entry);
          const t2 = this.path + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2);
          writeFileSync(t2, JSON.stringify(this.models, null, 2), 'utf8');
          renameSync(t2, this.path);
          return;
        } catch (e2) {
          this.log('warn', 'M3.6：损坏学习表重建失败：' + (e2?.message ?? e2));
          return;
        }
      }
      this.log('warn', 'M3.6：学习窗口落盘失败：' + e.message);
    }
  }

  warmup(ctx, provider, model = '') {
    if (!provider || !validKey(provider) || !validKey(model)) return;
    const key = modelKey(provider, model);
    const prev = this.cache.get(key);
    const now = Date.now();
    if (prev && now >= prev.at && now - prev.at < this.ttl) return;
    if (!prev && this.cache.size >= 50) this.cache.delete(this.cache.keys().next().value);
    // 以占位对象标识本次查询，过期后重试、乱序响应、淘汰均不能污染新结果。
    const pending = { w: prev?.w, at: now };
    this.cache.set(key, pending);
    Promise.resolve().then(() => ctx.llm?.resolveModelInfo?.(provider, model)).then(info => {
      if (this.cache.get(key) !== pending) return;
      const w = info?.context?.contextWindow;
      if (!validWindow(w)) {
        this.cache.delete(key);
        if (w != null) this.log('warn', 'M3.6：忽略非法模型窗口 ' + key);
        return;
      }
      const entry = { window: w, output: info.defaultMaxTokens };
      merge(this.models, provider, model, entry);
      this.cache.set(key, { w, at: Date.now() });
      this.save(provider, model, entry);
      this.log('log', 'M3.6：模型窗口已解析 ' + key + ' = ' + w);
    }).catch(err => {
      if (this.cache.get(key) !== pending) return;
      this.cache.delete(key);
      this.log('warn', 'M3.6：模型窗口解析失败 ' + key + '：' + (err?.message ?? err));
    });
  }
}
