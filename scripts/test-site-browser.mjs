import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, closeBrowser } from './browser.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const web = join(root, 'site/web');
const outDir = join(root, 'site/eval/browser-repair');
await mkdir(outDir, { recursive: true });
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const file = resolve(web, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!file.startsWith(`${web}${sep}`) && file !== web) throw new Error('invalid path');
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end('not found');
  }
});
await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser();
const browserVersion = await browser.version();
const results = { pages: [], interactions: {}, data_states: {} };
const errors = [];
let failure = null;

async function withDataScript(page, suffix, body, run) {
  const handler = (request) => {
    if (request.url().endsWith(suffix)) request.respond({ status: 200, contentType: 'text/javascript; charset=utf-8', body });
    else request.continue();
  };
  await page.setRequestInterception(true);
  page.on('request', handler);
  try { return await run(); } finally {
    await page.setRequestInterception(false);
    page.off('request', handler);
  }
}

async function inspectLabels(page) {
  return page.evaluate(() => {
    const visible = (element) => !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const text = (element) => String(element.textContent || '').replace(/\s+/g, ' ').trim();
    const missing = [];
    for (const element of document.querySelectorAll('a, button, input, select, textarea, [role="button"]')) {
      if (!visible(element)) continue;
      const labelledBy = element.getAttribute('aria-labelledby');
      const labels = labelledBy ? labelledBy.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(text).join(' ') : '';
      const associated = element.labels ? [...element.labels].map(text).join(' ') : '';
      const name = element.getAttribute('aria-label') || labels || associated || text(element) || element.getAttribute('alt') || '';
      if (!name) missing.push(`${element.tagName.toLowerCase()}#${element.id || ''}.${element.className || ''}`);
    }
    for (const image of document.querySelectorAll('img')) if (visible(image) && !image.hasAttribute('alt')) missing.push(`img#${image.id || ''}`);
    return { checked: document.querySelectorAll('a, button, input, select, textarea, [role="button"], img').length, missing };
  });
}

async function inspectContrast(page) {
  return page.evaluate(() => {
    const parse = (value) => {
      const numbers = String(value).match(/[\d.]+/g)?.map(Number) || [];
      return { r: numbers[0] ?? 0, g: numbers[1] ?? 0, b: numbers[2] ?? 0, a: numbers[3] ?? 1 };
    };
    const luminance = ({ r, g, b }) => {
      const channel = (value) => { const v = value / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const background = (element) => {
      let current = element;
      while (current) {
        const color = parse(getComputedStyle(current).backgroundColor);
        if (color.a > 0.95) return color;
        current = current.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const selectors = ['body', '.card-meta', '.tag', '.status', '.source-link', '.detail-meta', '.evidence-box', '.relation-item', '.hint', '.topnav a', '.text-link', '.filter-field label', '.structure-picker label', '.primary-link', '.dl-btn'];
    const checks = [];
    for (const selector of selectors) for (const element of document.querySelectorAll(selector)) {
      if (!(element.offsetWidth || element.offsetHeight || element.getClientRects().length)) continue;
      const style = getComputedStyle(element);
      const foreground = parse(style.color);
      const back = background(element);
      const light = luminance(foreground), dark = luminance(back);
      const ratio = (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const weight = Number(style.fontWeight) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      const threshold = large ? 3 : 4.5;
      checks.push({ selector, ratio: Number(ratio.toFixed(2)), threshold, pass: ratio + 0.001 >= threshold });
    }
    return { checked: checks.length, minimum_ratio: checks.length ? Math.min(...checks.map((item) => item.ratio)) : null, failures: checks.filter((item) => !item.pass) };
  });
}

try {
  const page = await browser.newPage();
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  page.on('response', (response) => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
  for (const width of [375, 1080]) {
    await page.setViewport({ width, height: 900, deviceScaleFactor: 1 });
    for (const name of ['index', 'demo', 'published', 'library', 'structure', 'profile', 'ambient', 'import']) {
      await page.goto(`${base}/${name}.html`, { waitUntil: 'networkidle0' });
      const metrics = await page.evaluate(() => ({
        title: document.title,
        width: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        main: !!document.querySelector('main'),
        h1: document.querySelectorAll('h1').length,
        cards: document.querySelectorAll('.card, .timeline-item, .published-card').length,
      }));
      assert.ok(metrics.main, `${name} 缺少 main：${JSON.stringify(metrics)}`);
      assert.ok(metrics.title, `${name} 缺少标题`);
      assert.equal(metrics.h1, 1, `${name} 应有且仅有一个 h1`);
      assert.ok(metrics.scrollWidth <= width + 1, `${name}/${width} 横向溢出 ${metrics.scrollWidth}`);
      const labels = await inspectLabels(page);
      const contrast = await inspectContrast(page);
      assert.deepEqual(labels.missing, [], `${name}/${width} 缺少可见名称：${labels.missing.join('；')}`);
      assert.deepEqual(contrast.failures, [], `${name}/${width} 基础对比度不足：${JSON.stringify(contrast.failures)}`);
      if (name === 'import') {
        await page.click('#sample');
        assert.match(await page.$eval('#status', (element) => element.textContent), /已解析 2 轮/);
        assert.equal(await page.$$eval('#turns .turn', (nodes) => nodes.length), 2);
      }
      if (name === 'index') {
        await page.click('.shot');
        assert.equal(await page.$eval('#lb', (element) => element.hidden), false);
        await page.keyboard.press('Escape');
        assert.equal(await page.$eval('#lb', (element) => element.hidden), true);
      }
      if (name === 'published') {
        assert.ok(metrics.cards >= 1, '公开作品列表不能为空');
        const link = await page.$('a[href^="structure.html?id="]');
        assert.ok(link, '公开列表缺少查询参数详情路由');
        const href = await link.evaluate((element) => element.getAttribute('href'));
        await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), link.click()]);
        assert.ok(page.url().includes('structure.html?id='));
        const selected = await page.$eval('#structure-select', (element) => element.value);
        assert.equal(selected, new URL(href, base).searchParams.get('id'));
        const node = await page.$('#graph [data-node-id]');
        assert.ok(node, '查询参数详情没有结构节点');
        const lastTab = await page.$('#tabs button:last-child');
        await lastTab.focus();
        await page.keyboard.press('Tab');
        const keyboardFocus = await page.evaluate(() => ({
          on_node: document.activeElement?.matches('#graph [data-node-id]') || false,
          visible: document.activeElement?.matches(':focus-visible') || false,
          outline: document.activeElement ? getComputedStyle(document.activeElement).outlineStyle : 'none',
        }));
        assert.equal(keyboardFocus.on_node, true, 'Tab 键应进入结构节点');
        assert.equal(keyboardFocus.visible, true, '结构节点键盘焦点应可见');
        assert.notEqual(keyboardFocus.outline, 'none');
        await page.keyboard.press('Enter');
        assert.match(await page.$eval('#detail', (element) => element.textContent), /不包含原句证据/);
        const source = await page.$eval('.source-button', (element) => ({ href: element.getAttribute('href'), text: element.textContent }));
        assert.ok(source.href.startsWith('published/'), `来源链接仍硬编码：${source.href}`);
        assert.notEqual(source.href, 'sources/ioed.html');
        const back = await page.$('#back-published');
        assert.equal(await back.evaluate((element) => element.hidden), false);
        await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), back.click()]);
        assert.ok(page.url().endsWith('/published.html'));
        results.interactions[`list_detail_return_${width}`] = { route: href, selected, keyboard_enter: true, keyboard_focus: keyboardFocus, source, returned: true };
      }
      await page.screenshot({ path: join(outDir, `${name}-${width}.png`), fullPage: true });
      results.pages.push({ page: name, width, ...metrics, labels, contrast });
    }
  }

  await withDataScript(page, '/data/library.js', "window.LIBRARY={schema_version:'site-library.v1',items:[]};", async () => {
    await page.goto(`${base}/library.html`, { waitUntil: 'networkidle0' });
    assert.match(await page.$eval('#grid', (element) => element.textContent), /没有找到卡片/);
    assert.match(await page.$eval('#count', (element) => element.textContent), /^0 张卡片/);
  });
  results.data_states.empty_library = true;

  await withDataScript(page, '/data/library.js', "window.LIBRARY={schema_version:'site-library.v1',items:[null]};", async () => {
    await page.goto(`${base}/library.html`, { waitUntil: 'networkidle0' });
    assert.match(await page.$eval('#grid', (element) => element.textContent), /格式不合法/);
  });
  results.data_states.bad_library = true;

  await withDataScript(page, '/data/structures.js', "window.STRUCTURES={schema_version:'site-structures.v1',items:[]};", async () => {
    await page.goto(`${base}/structure.html`, { waitUntil: 'networkidle0' });
    assert.equal(await page.$eval('#title', (element) => element.textContent), '暂无知识结构');
  });
  results.data_states.empty_structure = true;

  await withDataScript(page, '/data/structures.js', "window.STRUCTURES={schema_version:'site-structures.v1',items:'bad'};", async () => {
    await page.goto(`${base}/structure.html`, { waitUntil: 'networkidle0' });
    assert.match(await page.$eval('#title', (element) => element.textContent), /不可用/);
  });
  results.data_states.bad_structure = true;

  await page.goto(`${base}/structure.html?id=s_aaaaaaaaaaaaaaaa`, { waitUntil: 'networkidle0' });
  assert.match(await page.$eval('#subtitle', (element) => element.textContent), /未找到指定的知识结构/);
  results.data_states.unknown_structure_id = true;
  assert.deepEqual(errors, [], `浏览器错误：${errors.join('；')}`);
} catch (error) {
  failure = error;
  throw error;
} finally {
  await closeBrowser(browser);
  await new Promise((resolvePromise) => server.close(resolvePromise));
  await writeFile(join(outDir, 'results.json'), `${JSON.stringify({
    schema_version: 'site-browser-acceptance.v2',
    at: new Date().toISOString(),
    pass: !failure,
    error: failure?.message || null,
    browser: browserVersion,
    widths: [375, 1080],
    scope: { desktop_viewport_emulation: true, real_mobile_device: false, screen_reader: false, contrast: 'basic_computed_pair_check' },
    console_errors: errors,
    ...results,
  }, null, 2)}\n`, 'utf8');
}
console.log(JSON.stringify({ pass: true, page_checks: results.pages.length, widths: [375, 1080], interactions: Object.keys(results.interactions).length, data_states: Object.keys(results.data_states).length }, null, 2));
console.log('SITE BROWSER OK');
