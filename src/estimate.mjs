import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { WINDOW_MAX } from './model-windows.mjs';
// src/estimate.mjs
const BIAS = 1.05;
const PRIOR_WEIGHT_M = 5;
const PRIOR_ALPHA = 0.2;
const MIN_SAMPLES = 5;
const UNKNOWN_WINDOW = 128_000;
const UNKNOWN_OUTPUT = 8_192;

const CLS_KEYS = ['text', 'tool', 'sys', 'dev', 'history_sys', 'history_dev'];

// 复审 R24（外部审核 P1-1）：进程级共享校准状态——多会话各自 createWanjuan 建独立
// Estimator，同路径 models-calib.json 曾各持内存 Map：A 记录 n=1 后 B 落盘时以自己
// 的 n=1 覆盖同键（「内存更新鲜」假设在多会话下不成立），样本互相丢失、k̂ 反复回退。
// 同路径的 Estimator 现在共享同一 Map（写入方可见，观测不丢），落盘合并语义随之成立。
const _sharedCalibs = new Map(); // calibFile path → Map(provider/model → { khatObserved, n })

export class Estimator {
  constructor({ models = {}, onWarn } = {}) {
    this.models = models ?? {}; // 复审 R11（片C P2-1）：显式 null 穿透默认参数（装配侧已同修）
    this.onWarn = onWarn ?? (() => {});
    this.calib = new Map();
    this.degraded = [];
    this.readOnly = false; // v0.9.0-m5.6 复审 R-P3-4：由宿主侧（dsh.mjs）注入，只读实例不落盘校准
  }

  getDegraded() { return [...this.degraded]; }
  clearDegraded() { this.degraded = []; }

  _degrade(kind) {
    if (!this.degraded.includes(kind)) this.degraded.push(kind);
  }

  _warn(msg) {
    // 复审 R11（片E1a P3）：与 store.mjs onWarn 契约对称——自定义 onWarn 抛错不再让
    // estimate()/fits() 抛（水位检查链中断 = fail-open）
    try { this.onWarn(msg); } catch {}
  }

  _lookupModel(provider, model) {
    // v0.10.3 复审 W15（第 4 轮，P3-6）：models 表求值防御——get/ownKeys 双抛 Proxy 的表
    // 会裸抛穿 estimate()（打断水位链）；与全库宿主边界威胁模型对齐
    //（store.mjs _sanitize 同类已防御）。抛错回退 unknown-model 兜底口径。
    try {
      return this._lookupModelInner(provider, model);
    } catch {
      // v0.10.3 复审 W25（第 6 轮，审核采纳）：独立键区分「表本身敌意（双抛 Proxy trap
      // 抛）」与内层的「单条目形状非法」（bad-model-entry）——混用会让归因失真
      this._degrade('bad-model-table');
      return { window: UNKNOWN_WINDOW, output: UNKNOWN_OUTPUT, khatPrior: 1.0 };
    }
  }

  _lookupModelInner(provider, model) {
    // 复审 R29（Y2 P2）：原型链防御——provider='__proto__'/'constructor' 时 this.models[p]
    // 取到继承访问器/Object 构造器（truthy），幽灵条目零 degrade 直达水位分母 fail-open；
    // hasOwnProperty 限定 own 属性
    const p = Object.prototype.hasOwnProperty.call(this.models, provider) ? this.models[provider] : undefined;
    if (!p || !p[model] || !Object.prototype.hasOwnProperty.call(p, model)) {
      // 复审 R11（片C2 ①）：unknown-model warn 同款节流（DEFAULT_MODELS={} 降级时
      // estimate 双查 + fits 复调每轮最多 4 条重复 warn 刷屏）；degrade 本身有去重
      this._unknownModelWarned = this._unknownModelWarned ?? new Set();
      const wkey = `${provider}/${model ?? ''}`;
      if (!this._unknownModelWarned.has(wkey)) {
        this._unknownModelWarned.add(wkey);
        this._warn(`模型窗口未知: ${provider}/${model}，按 128K 保守预算`);
      }
      this._degrade('unknown-model');
      return { window: UNKNOWN_WINDOW, output: UNKNOWN_OUTPUT, khatPrior: 1.0 };
    }
    const info = p[model];
    // 复审 R7（片3a P2）：models 表条目形状/域校验——与 calib 条目的 R-P2-1 双查对称。
    // khatPrior 非有限/≤0（手编 models.json/外部污染）时 getKhat 兜底直返未校验先验 →
    // estFinal 非正/NaN → gate NaN 落 'silent'（fail-open）水位永不触发且零 degrade；
    // 各字段独立兜底，保留合法部分
    // 复审 R11（片E1a P3）：okWin 加实用下界 1024——病态小 window（0<w≤2）让交叉复检
    // 兜底 outFinal=1 → fits 预算 ≤0 恒折
    // v0.10.4 复审 W33（第 10 批，深审 #11）：上界钳 2^21——1e15 级手编窗口放行让 usable
    // 天文数字 → 水位永不触发（fail-open）；真实模型上限约 2M，域外按垃圾走 128K 兜底
    // W39（第 11 批，复审 #2）：常量从 model-windows 导入共享，防三处字面漂移
    const okWin = Number.isFinite(info.window) && info.window >= 1024 && info.window <= WINDOW_MAX;
    // v0.10.4 P1-B：缺 output 字段合法 → output=0（可用=window，回退旧口径，不猜 8192 不
    // degrade）——官方 resolve_max_tokens 语义下 output 预算未知时按全额窗口计 prompt 线；
    // 有值但非法（非有限/≤0）才走兜底 8192（保守方向不变）
    const hasOut = info.output !== undefined;
    const okOut = hasOut ? (Number.isFinite(info.output) && info.output > 0) : true;
    // 复审 R11（片E1a P2）：khatPrior 与 calib 侧 [0.5,5.0] 域校验对称——(0,0.5) 让
    // estFinal 系统性低估 fail-open（冷启动前 5 样本零信号）、>5/天文数字让加权溢出
    // Infinity 恒折；此前只堵 ≤0/NaN 是同危害族漏网变体
    const okPrior = info.khatPrior === undefined || (Number.isFinite(info.khatPrior) && info.khatPrior >= 0.5 && info.khatPrior <= 5.0);
    // 复审 R11（片E1a P3）：关系式 output<window——手编 output≥window 时 fits 预算恒负
    // → 恒 false 水位失效；output 兜底回 8192（缺字段时 output=0 < window 恒成立，不查关系式）
    const okRel = !okWin || !okOut || !hasOut ? true : info.output < info.window;
    if (!okWin || !okOut || !okPrior || !okRel) {
      // 复审 R10（片A P3-4）：warn 按 key 节流——estimate 双查 + fits 复调每轮最多
      // 4 次同 warn 刷屏；degrade 本身有去重，warn 只首次发声
      this._badModelWarned = this._badModelWarned ?? new Set();
      const wkey = `${provider}/${model}`;
      if (!this._badModelWarned.has(wkey)) {
        this._badModelWarned.add(wkey);
        this._warn(`模型条目非法（${provider}/${model}）: window=${info.window} output=${info.output} khatPrior=${info.khatPrior}——非法字段按兜底值降级`);
      }
      this._degrade('bad-model-entry');
      // 复审 R11（片C P3-2）：兜底后交叉复检——(a) window 兜底 128K 而合法 output>128K；
      // (b) window 合法 <8192 而 output 兜底 8192——交叉组合 fits 预算恒负（fail-open）
      let winFinal = okWin ? info.window : UNKNOWN_WINDOW;
      let outFinal = hasOut ? ((okOut && okRel) ? info.output : UNKNOWN_OUTPUT) : 0;
      if (outFinal >= winFinal) outFinal = Math.max(1, Math.floor(winFinal * 0.1));
      return {
        window: winFinal,
        output: outFinal,
        khatPrior: okPrior ? info.khatPrior : 1.0,
      };
    }
    // v0.10.4 P1-B：缺 output 字段的合法条目补 0 返回——fits 的 window−output 预算与
    // estimate() 返回值 output 字段都不吃 undefined（undefined 参减法产 NaN → fits 恒 false）
    return hasOut ? info : { ...info, output: 0 };
  }

  _key(provider, model) {
    return JSON.stringify([provider, model]);
  }

  getKhat(provider, model) {
    const info = this._lookupModel(provider, model);
    const prior = info.khatPrior ?? 1.0;
    const rec = this.calib.get(this._key(provider, model));
    let khat;
    if (!rec || rec.n === 0) khat = prior;
    else if (rec.n < MIN_SAMPLES) khat = (rec.n * rec.khatObserved + PRIOR_WEIGHT_M * prior) / (rec.n + PRIOR_WEIGHT_M);
    else khat = rec.khatObserved;
    // v0.9.0-m5.6（复审 B-P1-1）：出口兜底——任何路径产出非有限值一律回先验，杜绝 NaN 传播
    return Number.isFinite(khat) && khat > 0 ? khat : prior;
  }

  // v0.7.9 P1-2：挂载 k̂ 校准持久化文件——EMA 状态跨重启回灌，重启不再冷启动
  // （README「已知局限」冷启动两条的根）。30s 节流落盘，崩溃最多丢 30s 样本。
  attachCalibFile(path) {
    if (this.calibFile) return;
    this.calibFile = path;
    // 复审 R24（外部审核 P1-1）：同路径已有共享校准——直接引用（内存即全进程最新，
    // 不重复读盘回灌）
    if (_sharedCalibs.has(path)) {
      this.calib = _sharedCalibs.get(path);
      return;
    }
    const shared = new Map();
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      // v0.9.0-m5.11（B-P1-1 收尾）：双格式兼容——wrapped {version, records}（m5.11 起写入，
      // version 为未来迁移入口）与 legacy 裸 map（旧版写入）都可读
      const entries = (raw && typeof raw === 'object' && raw.version !== undefined && raw.records && typeof raw.records === 'object')
        ? Object.entries(raw.records)
        : Object.entries(raw ?? {});
      // v0.9.0-m5.6（复审 B-P1-1，P1）：逐条形状校验——坏条目（khatObserved 非有限数 /
      // n 非非负整数）曾直接入表 → getKhat 返回 undefined → estFinal=NaN → fits 恒 false
      // 水位永久失效，且 NaN 会被 observeUsage 回写持久化、重启不自愈。
      for (const [k, rec] of entries) {
        // v0.9.0-m5.6 复审 R-P2-1：范围校验——持久化值必来自写入侧 [0.5, 5.0] 钳制域，
        // 域外（手编/外部污染）= 垃圾：k̂=1e-300 会让 estFinal≈1 → 水位永不触发（溢出风险方向）
        // 且零 degraded 信号。形状+范围双查，域外一律丢弃回先验。
        if (rec && typeof rec === 'object' && Number.isFinite(rec.khatObserved) && rec.khatObserved >= 0.5 && rec.khatObserved <= 5.0
            && Number.isInteger(rec.n) && rec.n >= 0) {
          shared.set(k, rec);
        } else {
          this._degrade('calib-corrupt');
          this._warn(`k̂ 校准条目非法已跳过（先验兜底）: ${k}`);
        }
      }
    } catch (e) {
      // 复审 R11（片C ③）：首次启动无 calib.json 是正常态（ENOENT 静默跳过），
      // 半截/损坏仍 loud（与 report.mjs C-P2-3 区分口径对齐）
      if (e && e.code === 'ENOENT') {
        _sharedCalibs.set(path, shared);
        this.calib = shared;
        return;
      }
      // 复审 R24（外部审核 S1 P2）：瞬时读失败（EBUSY/EPERM——杀软/索引器独占锁）
      // 不再把空 Map 注册进 _sharedCalibs——曾传染全进程（后续实例 117 行短路引用
      // 空 Map 零信号）且落盘时以空内存覆盖盘上完好校准（n=20→n=1 持久化损毁）。
      // 不注册：本实例先用临时 Map（先验兜底），后续实例重试读盘可自愈
      this._degrade('calib-unreadable');
      this._warn(`k̂ 校准文件不可读（先验兜底）: ${e?.message ?? e}`); // v0.9.0-m5.6：静默吞改为 loud
      this.calib = shared;
      return;
    }
    _sharedCalibs.set(path, shared);
    this.calib = shared;
  }

  getCalibrationState(provider, model) {
    const rec = this.calib.get(this._key(provider, model));
    const n = rec?.n ?? 0;
    // M6：明确暴露校准成熟度，不能把先验/少量样本伪装成已收敛结果。
    const confidence = n === 0 ? 'prior' : n < MIN_SAMPLES ? 'low' : n < 15 ? 'medium' : 'established';
    return { n, calibrating: n < MIN_SAMPLES, confidence };
  }

  getDiagnostics(provider, model) {
    const state = this.getCalibrationState(provider, model);
    return {
      provider, model,
      ...state,
      khat: this.getKhat(provider, model),
      degraded: [...this.degraded],
      estimator: 'character-heuristic-plus-khat',
      baselineMode: 'host-supplied-residual',
    };
  }

  observeUsage({ provider, model, usageInputTokens, estRaw, baseline = 0 }) {
    // 只读会话也可能绑定写入者的共享 Map，须在更新 EMA 前拦截。
    if (this.readOnly) return false;
    if (!Number.isFinite(baseline) || baseline < 0) {
      this._degrade('bad-baseline');
      return false;
    }
    if (!Number.isFinite(estRaw) || estRaw <= 0) {
      // 复审 R11（片C2 ②）：warn 按种类节流（数值拒绝的 key 无限，逐条会刷屏）
      if (!this._estRawRejWarned) { this._estRawRejWarned = true; this._warn(`khat 更新被拒: estRaw=${estRaw}`); }
      this._degrade('bad-est-raw');
      return false;
    }
    if (!Number.isFinite(usageInputTokens) || usageInputTokens <= 0) {
      if (!this._usageRejWarned) { this._usageRejWarned = true; this._warn(`khat 更新被拒: usage=${usageInputTokens}`); }
      this._degrade('bad-usage');
      return false;
    }
    // v0.7 baseline 附加量模型：k̂ 只吸收「估算误差」（残差 = input − baseline，应 ≈ estRaw），
    // 结构性开销（system/tools/挂载前历史）由 baseline 加法吸收——两者解耦，EMA 快速收敛。
    // v0.9.0-m5.6（复审 B-P1-3，P1）：残差≤0 = 无信息样本（宿主压缩了账本不知道的内容），
    // 必须跳过而非记 k̂=0.5 强证据——旧语义连续 10 次即把 k̂ 从 ~1.0 拉到 ~0.7，estFinal
    // 系统性偏低 → 水位偏晚折叠（危险方向）。[0.5, 5.0] 钳制仍保留为其余样本的安全网。
    if (usageInputTokens - baseline <= 0) {
      this._degrade('nonpositive-residual');
      return false;
    }
    const residual = usageInputTokens - baseline;
    const rawObserved = residual / estRaw; // KAHAT-SAMPLE-DIVISION（CI：本文件唯一除法）
    const observed = Math.max(0.5, Math.min(5.0, rawObserved));
    if (rawObserved !== observed) this._degrade('khat-observed-clipped');
    const key = this._key(provider, model);
    const rec = this.calib.get(key) ?? { khatObserved: observed, n: 0 };
    rec.khatObserved = rec.n === 0 ? observed : (1 - PRIOR_ALPHA) * rec.khatObserved + PRIOR_ALPHA * observed;
    rec.n += 1;
    this.calib.set(key, rec);
    // v0.7.9 P1-2：节流落盘（30s）；v0.9.0-m5.6 复审 R-P3-4：readOnly 标志落实——
    // 只读实例不落 k̂ 校准（此前 dsh 设了标志但此处不读，直用 API 会绕过只读契约）
    // v0.10.4 复审 W35（第 10 批，深审 #4）：连续失败退避——「失败后下一条立即补写」
    // 是 v0.10.4 的有意语义（瞬时失败不丢样本，context-consistency 钉），保留；
    // 连续失败 ≥2 次判定为持续故障（磁盘满/EPERM）→ 退避 5 分钟，防每条样本
    // 全量读盘+写 tmp+warn 刷屏。成功即清零计数。
    if (this.calibFile && !this.readOnly && Date.now() - (this._calibLastSave ?? 0) > 30 * 1000
      && ((this._calibFailCount ?? 0) < 2 || Date.now() - (this._calibFailAt ?? 0) > 5 * 60 * 1000)) {
      try {
        const obj = { version: 1, records: {} }; // v0.9.0-m5.11（B-P1-1）：wrapped 格式落盘（version 为迁移入口）
        // R13-P3-6：跨会话并发落盘合并——先并入盘上他会话的新样本（本会话内存不含的键），
        // 再以本会话内存覆盖同键（内存更新鲜），消除「最后写者视图」丢样本。
        // 复审 R24（外部审核 S1 P2）修正：同键合并改按 n 优胜——「内存更新鲜」假设在
        // attach 瞬时读失败（本实例空 Map）或跨进程时钟差下不成立，曾把盘上 n=20 覆盖
        // 回 n=1（持久化损毁）；n 大者保留（EMA 状态不可算术合并，样本多者信息量大）
        let calibCorrupt = false; // v0.10.4 复审 W34：盘上损坏标记（写回前备份原文）
        try {
          const disk = JSON.parse(readFileSync(this.calibFile, 'utf8'));
          // v0.10.4 复审 W39（第 11 批，复审 #4b）：形状错（合法 JSON 但非对象——数组/标量）
          // 与截断 SyntaxError 同策略备份——裸 legacy map（旧格式）是合法兼容形态不触发
          if (!disk || typeof disk !== 'object' || Array.isArray(disk)) calibCorrupt = true;
          const src = (disk && typeof disk === 'object' && disk.records && typeof disk.records === 'object') ? disk.records : disk;
          if (src) for (const [k, v] of Object.entries(src)) {
            // 复审 R11（片C2 ②）：并入前套用 attach 同款形状/域校验——坏条目不再原样
            // 抄回永不清除（读侧 attach 校验自愈仍保留，双保险）
            if (v && typeof v === 'object' && Number.isFinite(v.khatObserved) && v.khatObserved >= 0.5 && v.khatObserved <= 5.0
              && Number.isInteger(v.n) && v.n >= 0) {
              const mine = this.calib.get(k);
              obj.records[k] = (mine && Number.isInteger(mine.n) && mine.n >= v.n) ? mine : v;
            }
          }
        } catch (e) {
          // 临时读失败时禁止以不完整的内存视图覆盖整个文件。
          // v0.10.4 复审 W34（第 10 批，深审 #5）：SyntaxError（盘上截断/损坏）此前放行
          // 空表写回 = 可人工恢复的前段校准永久丢失，与 attach 侧「loud+不注册等自愈」矛盾
          // ——改为先备份原文（.corrupt-<ts>）再写回，损坏现场可人工抢救。
          if (e instanceof SyntaxError) {
            calibCorrupt = true;
          } else if (e?.code !== 'ENOENT') {
            this._degrade('calib-unreadable');
            this._warn('校准文件暂不可读，跳过本次写入：' + e.message);
            return true;
          }
        }
        // 复审 R24（外部审核 S1 P2）：内存条目同样按 n 优胜——仅 n ≥ 盘上时覆盖
        for (const [k, v] of this.calib) {
          const diskRec = obj.records[k];
          obj.records[k] = (diskRec && Number.isInteger(diskRec.n) && diskRec.n >= v.n) ? diskRec : v;
        }
        // v0.10.4 复审 W34：写回前备份损坏原文（.corrupt-<ts>）——截断 JSON 中可人工
        // 恢复的前段校准不再被空表静默覆盖；备份失败不阻断写回（自愈优先）
        if (calibCorrupt) {
          try { renameSync(this.calibFile, `${this.calibFile}.corrupt-${Date.now()}`); } catch {}
        }
        // 复审 R9（片A P2-1）：tmp 名唯一化——对齐 store.writeBlock 范式
        //（Date.now-pid-rand）。固定名在多写者（防御纵深：根锁理论上挡住跨进程，
        // 同进程同步串行无竞态）下互相截断同一名，撕裂落盘整表回先验
        const tpath = `${this.calibFile}.tmp-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          writeFileSync(tpath, JSON.stringify(obj), 'utf8');
          renameSync(tpath, this.calibFile);
          this._calibLastSave = Date.now(); // 仅成功后节流，失败时下一条允许重试
          this._calibFailCount = 0; // W35：写成功即清失败计数
        } catch (e) {
          // 复审 R10（片C P3-2）：唯一名 tmp 写失败即时清理（防磁盘垃圾累积；
          // Store 构造期 >1h 清扫兜底，此处不留到下次）。
          // 复审 R16（H2 P3）：写失败 loud——磁盘满/EPERM（Windows 占用）静默中断会让
          // 重启回先验且零信号
          try { unlinkSync(tpath); } catch {}
          this._calibFailAt = Date.now(); // W35：连续 ≥2 次失败后退避 5 分钟
          this._calibFailCount = (this._calibFailCount ?? 0) + 1;
          try { this._warn(`k̂ 校准落盘失败：${e?.message ?? e}`); } catch {}
        }
      } catch {}
    }
    return true;
  }

  estimate(request, opts = {}) {
    // v0.10.3 复审 W14（第 4 轮，P3-5）：opts null 防御（解构 null 曾抛 TypeError，
    // 对齐 tokenizer.mjs R12 片A P3 范式）
    const { provider, model } = opts ?? {};
    const info = this._lookupModel(provider, model);
    const counts = {
      text: 0, tool: 0, sys: 0, dev: 0, history_sys: 0, history_dev: 0,
    };
    // W14：请求形状防御——request null / messages 非数组曾裸 TypeError；messages 为
    // 字符串时 for...of 迭代字符 → estRaw=0 → fits 恒真（水位失效）且零 degrade。
    // 非数组按 0 消息计 + degrade 可见化（生产 dsh 恒传 getActiveMessages 数组，不触发）
    if (!request || !Array.isArray(request.messages)) {
      this._degrade('bad-request-shape');
      const calibration0 = this.getCalibrationState(provider, model);
      return {
        counts, estRaw: 0, khat: this.getKhat(provider, model), estCal: 0, estFinal: 0,
        calibrating: calibration0.calibrating, calibrationConfidence: calibration0.confidence,
        calibrationSamples: calibration0.n, window: info.window, output: info.output,
      };
    }
    // P1 修复：countedHistory 移入函数内，每次调用独立
    const countedHistory = new Set();

    for (const m of request.messages) {
      // v0.7.6 P2(C1)：负 tok（宿主直传任意值）会使 estFinal 为负 → fits 恒真 → 水位失效。钳 0 + 记 degrade。
      // v0.9.0-m5.6（复审 B-P2-8）：非有限 tok（NaN 等）同样钳 0 + degrade——旧代码 NaN 穿透
      // → estRaw=NaN → estFinal=NaN → fits 恒 false，无任何告警。
      const rawTok = m.tok ?? 0;
      if (!Number.isFinite(rawTok)) this._degrade('bad-tok');
      else if (rawTok < 0) this._degrade('negative-tok');
      // 复审 R11（片E1a P3）：天文数字 tok（isFinite 放行 1e308）累加溢出 estRaw=Infinity
      // → 恒折；上限钳 1e9（真实消息不会超过）+ degrade 可见化
      const tok = Number.isFinite(rawTok) && rawTok > 0 ? Math.min(rawTok, 1e9) : 0;
      if (Number.isFinite(rawTok) && rawTok > 1e9) this._degrade('tok-overflow');
      const cls = m.cls;
      const isHistory = m.history === true;

      if (cls === 'sys' && isHistory) {
        // 复审 R7（片3a P3）：零值条目不消耗唯一槽位——旧写法先 add 后计数，首条 tok=0
        // 的 history sys 会把后续真实条目全部 continue 掉（系统性低估，偏晚折叠危险方向）；
        // 当前 src/ 无 history:true 生产者（休眠路径），逻辑缺陷闭环
        if (countedHistory.has('history_sys') || tok === 0) continue;
        countedHistory.add('history_sys');
        counts.history_sys += tok;
      } else if (cls === 'dev' && isHistory) {
        if (countedHistory.has('history_dev') || tok === 0) continue;
        countedHistory.add('history_dev');
        counts.history_dev += tok;
      } else if (CLS_KEYS.includes(cls)) {
        counts[cls] += tok;
      } else {
        // 复审 R11（片C2 ②）：warn 节流对齐 unknown-model/bad-model 范式（cls 有限集合）
        this._unknownClsWarned = this._unknownClsWarned ?? new Set();
        if (!this._unknownClsWarned.has(String(cls))) {
          this._unknownClsWarned.add(String(cls));
          this._warn(`未知消息分类: ${cls}，按 text 计`);
        }
        this._degrade('unknown-cls');
        counts.text += tok;
      }
    }

    const estRaw = CLS_KEYS.reduce((s, k) => s + counts[k], 0);
    const khat = this.getKhat(provider, model);
    const estCal = estRaw * khat;
    const estFinal = Math.ceil(estCal * BIAS);
    const calibration = this.getCalibrationState(provider, model);
    const { calibrating } = calibration;

    return {
      counts, estRaw, khat, estCal, estFinal, calibrating,
      calibrationConfidence: calibration.confidence, calibrationSamples: calibration.n,
      window: info.window, output: info.output,
    };
  }

  fits(request, { provider, model, nudgeReserve = 0 }) {
    const r = this.estimate(request, { provider, model });
    // 复审 R11（片C2 ④）：NaN 与负值同款防护（NaN<0 为 false 曾穿透 → fits 恒 false 零 degrade）
    if (!Number.isFinite(nudgeReserve) || nudgeReserve < 0) {
      // 复审 R11（片C P3-3）：warn 节流对齐同文件范式（fits 每轮复调防刷屏）
      if (!this._badReserveWarned) { this._badReserveWarned = true; this._warn(`nudgeReserve 非法: ${nudgeReserve}`); }
      this._degrade('bad-nudge-reserve');
      nudgeReserve = 0;
    }
    return r.estFinal <= r.window - r.output - nudgeReserve;
  }
}