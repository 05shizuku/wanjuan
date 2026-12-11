// src/tokenizer.mjs
// 万卷统一 Token 估算口径（M5.4 抽离）。
// CJK 1.2 / 其他 0.25——入账、sumTok、nudge 消息 tok 的唯一口径。
//
// 背景：v0.6.16 起 dsh.mjs 已用 1.2，但 nudge.mjs 仍是 1.0（系统性低估约 17%）。
// 本模块统一为 1.2，消除口径分裂（DESIGN §3.2「一个口径原则」）。
//
// 迭代方式选 charCodeAt 而非 for...of：
//   宿主 CJK 都在 BMP 内，两种迭代对 CJK 计数一致；
//   但代理对（emoji 等）charCodeAt 拆成两个 other（0.5），for...of 只算一个（0.25）。
//   charCodeAt 更保守（偏大），对水位预测是"偏早折叠"的安全方向。

// v0.7.5 P1-2：递归提取文本——宿主块词汇 text/reasoning/image/tool-call/tool-result，
// tool-result 载荷在嵌套 content 数组、reasoning 载荷在 thinking 字段（此前漏算，
// 工具输出整条按 ~1 tok 入账——代理会话中最大的 token 类）
function _stringifyToolArguments(value) {
  // 宿主消息对象通常是 JSON 值，但插件边界不能假设 arguments 一定可 JSON.stringify。
  // BigInt / 循环引用等异常对象不应让 turn/end 处理链直接抛错并带崩宿主。
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value ?? '') ?? String(value ?? ''); }
  catch {
    try { return String(value ?? '[unserializable]'); }
    catch { return '[unserializable tool arguments]'; }
  }
}

function extractText(blocks, depth = 0) {
  // 复审 R11（片C ⑦）：循环引用 content 会让递归栈溢出（RangeError 带崩事件链）——
  // 深度封顶 8（与 _stringifyToolArguments 的 try/catch 同防御族，标准统一）
  if (depth > 8) return '';
  let out = '';
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    // R15-P3-4：text 与 thinking 并存的块两者都要计——旧 else-if 链让带 text 字段的
    // reasoning 块整体漏算 thinking（偏晚折叠的危险方向）；两者是不同内容各占各的 token
    if (typeof b.text === 'string') out += b.text;
    if (typeof b.thinking === 'string') out += b.thinking;
    // 这些字段在部分宿主块中可以并存，必须独立累计；不能用 else-if，
    // 否则只要存在 thinking，就会漏掉同块的 tool-call arguments/content。
    if (b.type === 'tool-call') out += (typeof b.name === 'string' ? b.name : '') + _stringifyToolArguments(b.arguments); // 非 JSON 参数降级为安全字符串，不能让宿主事件链崩溃
    if (typeof b.content === 'string') out += b.content; // v0.7.6 P2(C1)：string 型 content——巨大工具载荷按 1 tok 入账的漏洞
    else if (Array.isArray(b.content)) out += extractText(b.content, depth + 1);
  }
  return out;
}

// v0.7.7 E1-P2-2：image 块计数（递归含嵌套 content）——纯图消息原按 1 tok 计
function countImages(blocks, depth = 0) {
  if (depth > 8) return 0; // 复审 R11（片C ⑦）：同 extractText 环检测
  let n = 0;
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'image') n++;
    else if (Array.isArray(b.content)) n += countImages(b.content, depth + 1);
  }
  return n;
}

// M6：可选的模型专用 tokenizer 适配器。默认不引入重量级依赖；
// 宿主可注入同步计数函数（例如对应模型的官方 tokenizer 封装）。
// 适配器失败、返回非法值或异步结果时，安全回退到既有启发式估算。
const _modelTokenizers = new Map();
const _tokenizerStats = { exact: 0, fallback: 0, errors: 0 };

function _tokenizerKey(provider, model) {
  // 复审 R11（片M6-T P3）：JSON 编码消除 '/' 裸拼接碰撞——('openrouter','anthropic/claude')
  // 与 ('openrouter/anthropic','claude') 曾生成相同 key（误命中致精确计数假象）
  return JSON.stringify([String(provider ?? '').trim(), String(model ?? '').trim()]);
}

export function registerModelTokenizer(provider, model, countTokens) {
  if (typeof countTokens !== 'function') throw new TypeError('countTokens 必须是同步函数');
  const key = _tokenizerKey(provider, model);
  const [p, m] = JSON.parse(key);
  // 复审 R11（片M6-T P3）：双非空校验——空 model 死注册曾让 registered 虚高
  //（诊断显示已生效，实际查询守卫 provider && model 永不命中、恒走 fallback）
  if (!p || !m) throw new TypeError('provider/model 不能为空（trim 后须为非空字符串）');
  _modelTokenizers.set(key, countTokens);
  // 复审 R24（外部审核 P2-6）：dispose 闭包校验所有权——同 key 先注册 A 再覆盖 B 后，
  // 调用 A 的 dispose 曾把 B 一并删除（静默回退启发式）
  return () => {
    if (_modelTokenizers.get(key) === countTokens) _modelTokenizers.delete(key);
  };
}

export function unregisterModelTokenizer(provider, model) {
  return _modelTokenizers.delete(_tokenizerKey(provider, model));
}

export function getTokenizerDiagnostics() {
  return { registered: _modelTokenizers.size, ..._tokenizerStats };
}

function _estimateString(s) {
  // v0.7.7 P1-6(D)：区间表扩展——韩文/假名/CJK 扩展A/全角标点原按 0.25 计，
  // 系统性低估 → 水位偏晚折叠（危险方向：偏早才安全）。
  let weighted = 0, other = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    // 复审 R9（片C P3）：代理对优先判定——CJK 扩展B+（U+20000-U+3FFFF，生僻汉字）
    // 拆成两个 other（0.5）系统性低估（偏晚折叠危险方向），升权 1.2；
    // 其余 astral（emoji 等）维持双 other 保守计数（偏大方向安全）
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xDC00 && lo <= 0xDFFF) {
        const cp = 0x10000 + ((code - 0xD800) << 10) + (lo - 0xDC00);
        if (cp >= 0x20000 && cp <= 0x3FFFF) { weighted += 1.2; i++; continue; }
        other += 2; i++; continue;
      }
    }
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) weighted += 1.2; // 汉字/扩展A/CJK标点/全角
    else if (code >= 0x3040 && code <= 0x30ff) weighted += 1.2; // 假名
    else if (code >= 0xac00 && code <= 0xd7af) weighted += 2.0; // 谚文
    else if (code >= 0xf900 && code <= 0xfaff) weighted += 1.2; // 复审 R9：兼容表意文字（原按 0.25 低估）
    else other++;
  }
  return Math.max(1, Math.ceil(weighted + other * 0.25));
}

/**
 * 估算 content 的 token 数。支持三种形态：
 *   1. string：按字符估算
 *   2. ContentBlock[]：拼接 text 与 tool-call 的 name+arguments 后估算
 *   3. 其他（null/undefined/空串）：返回 1（最小非零值）
 */
export function estimateTok(content, opts) {
  // 复审 R11（片M6-X P3）：块属性 getter 抛错（Proxy 陷阱/抛错 getter）穿透事件链——
  // 提取段整体包 try 回退已提取部分（环检测不抛错已确认，此处防的是属性访问器）。
  // 复审 R12（片A P3）：公开签名对 null/标量 opts 设防（解构 null 曾抛 TypeError）；
  // catch 回退 fallback 保留已提取部分（旧写法 return 1 丢弃多图消息的 N*1100，低估）。
  // 复审 R24（外部审核 8）：opts 解构本身也入防御区——带抛错 getter 的 Proxy opts
  // 曾在解构处直接抛（防御族一致性）
  let provider;
  let model;
  let text = '';
  let images = 0;
  let extracted = false;
  try {
    ({ provider, model } = opts ?? {});
  } catch {
    _tokenizerStats.errors++;
  }
  try {
    text = typeof content === 'string' ? content : Array.isArray(content) ? extractText(content) : '';
    images = Array.isArray(content) ? countImages(content) : 0;
    extracted = true;
  } catch {
    _tokenizerStats.errors++;
  }
  const fallback = () => {
    _tokenizerStats.fallback++;
    if (!extracted) return 1;
    return Math.max(1, _estimateString(text) + images * 1100);
  };
  if (text.length > 0 && provider && model) {
    // 复审 R12（收敛轮 V1 P3）：_tokenizerKey（内部 String(provider)）同样纳入 try——
    // provider 为带抛错 toString 的异常对象时不再穿透事件链（同防御族收口）
    try {
      const tokenizer = _modelTokenizers.get(_tokenizerKey(provider, model));
      if (tokenizer) {
        const n = tokenizer(text);
        // 复审 R11（片M6-T P2）：异步返回（async 函数通过 typeof function 校验）被丢弃
        // 的 Promise 无 catch 兜底——reject 时 unhandledRejection 带崩宿主（Node ≥15
        // 默认 throw）。同步契约：Promise 结果放弃（防未处理拒绝）+ errors 计数
        if (n && typeof n.then === 'function') { Promise.resolve(n).catch(() => {}); _tokenizerStats.errors++; } // R12（片A P3）：Promise.resolve 包裹覆盖无 catch 方法的自定义 thenable
        else if (Number.isSafeInteger(n) && n >= 0) {
          _tokenizerStats.exact++;
          // 图片 token 取决于模型、分辨率和宿主预处理，不能伪装成精确文本 tokenizer 结果。
          // 复审 R11（片M6-X P2）：精确路径同受 1e9 上限钳制（Number.isSafeInteger 放行
          // 1e15 级返回值直通入账，与 estimate.mjs 的 tok 防线不一致）
          const capped = Math.min(n, 1e9);
          return Math.max(1, capped + images * 1100);
        } else {
          _tokenizerStats.errors++;
        }
      }
    } catch {
      _tokenizerStats.errors++;
    }
  }
  return fallback();
}

