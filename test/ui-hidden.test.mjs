import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {root} from './helpers.mjs';

test('全局 [hidden] 规则存在，避免组件 display 覆盖 hidden 属性', () => {
  const css = fs.readFileSync(path.join(root, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
});

test('参考建议弹窗支持拖拽边框调大小、单模块折叠与一键切换“仅看参考译文/展开完整参考建议”', () => {
  const css = fs.readFileSync(path.join(root, 'public', 'styles.css'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  assert.ok(css.includes('.refResizeHandle[data-edge="n"]'));
  assert.ok(css.includes('.refResizeHandle[data-edge="s"]'));
  assert.ok(css.includes('.refResizeHandle[data-edge="e"]'));
  assert.ok(css.includes('.refResizeHandle[data-edge="se"]'));
  assert.ok(css.includes('.refAngleDetails'));
  assert.ok(js.includes('仅看参考译文'));
  assert.ok(js.includes('展开完整参考建议'));
  assert.ok(js.includes('bindHintBoxResize'));
  assert.ok(js.includes('data-act="toggle-mode"'));
  assert.ok(js.includes('data-act="reset-size"'));
  assert.ok(js.includes('class="refAngleDetails"'));
});
