// test/bundle.test.mjs — DESIGN §3.7 打包产物卫生（v0.7.7 P1-10(D) 落地）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');

test('打包卫生：src/ 无 .bak 备份文件', () => {
  const files = readdirSync(join(root, 'src'));
  assert.equal(files.filter((f) => f.includes('.bak')).length, 0, 'src 不应包含备份文件（git 历史即备份）');
});

test('打包卫生：src 总行数 ≤5300（DESIGN §3.7 预算；v0.10.3 审核修复轮自 5000 上调）', () => {
  let total = 0;
  for (const f of readdirSync(join(root, 'src')).filter((x) => x.endsWith('.mjs'))) {
    total += readFileSync(join(root, 'src', f), 'utf8').split('\n').length;
  }
  assert.ok(total <= 5300, `src 总行数 ${total} 超预算`);
});

// v0.9.0-m5.9（复审 R7 独立 P2 + 第 1 轮 L1-12/D-2 根治）：测试数字防漂移——
// README 三处声明（正文/徽章/Quick Start）与实际用例数自动比对，新增用例忘记同步即红。
// 静态统计依据：第 1 轮复审 C 实证「静态正则与运行时数三法吻合，无动态生成用例」。
test('文档卫生：README 测试数三处与实际用例数一致', () => {
  let count = 0;
  for (const f of readdirSync(join(root, 'test')).filter((x) => x.endsWith('.test.mjs'))) {
    const src = readFileSync(join(root, 'test', f), 'utf8');
    count += (src.match(/^\s*test\(/gm) || []).length;
  }
  assert.ok(count > 0, '前置：应统计到用例');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const body = readme.match(/(\d+) 个自动化测试用例/);
  const badge = readme.match(/tests-(\d+)%20passing/);
  const quick = readme.match(/预期 (\d+) 个用例全绿/);
  assert.ok(body && badge && quick, 'README 三处声明应齐全（正文/徽章/Quick Start）');
  assert.equal(Number(body[1]), count, `README 正文测试数 ${body[1]} ≠ 实际 ${count}——请同步`);
  assert.equal(Number(badge[1]), count, `README 徽章测试数 ${badge[1]} ≠ 实际 ${count}——请同步`);
  assert.equal(Number(quick[1]), count, `README Quick Start 测试数 ${quick[1]} ≠ 实际 ${count}——请同步`);
});

test('bundle：compaction-basic 保留服务但关闭宿主自动引擎（万卷独家接管）', () => {
  const patch = readFileSync(join(root, 'dsh.bundle.patch.yml'), 'utf8');
  assert.match(patch, /id: compaction-basic, disabled: false, config: \{ auto: false \}/);
  assert.match(patch, /id: command-compact, disabled: false/);
});
