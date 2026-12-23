import { cssUrls, cssDeclarations } from './css-utils.js?v=20261015a';
import { imageLinks, replaceLinks } from './theme-utils.js?v=20261015a';

const extensions = {
  image: /\.(?:png|jpe?g|webp|gif|avif|bmp|svg|ico)$/i,
  font: /\.(?:woff2?|ttf|otf|eot)$/i,
  audio: /\.(?:mp3|wav|ogg|oga|opus|m4a|aac|flac)$/i
};
const labels = { image: '图片', font: '字体', audio: '音频', other: '其他' };

function resourceType(url, path, property, knownImages) {
  for (const [type, pattern] of Object.entries(extensions)) if (pattern.test(url.pathname)) return type;
  if (knownImages.has(url.href)) return 'image';
  if (property === 'src' || /font/i.test(path.at(-1) || '')) return 'font';
  if (/audio|music|bgm/i.test(path.at(-1) || '')) return 'audio';
  return 'other';
}

export function inspectResources(raw) {
  const theme = JSON.parse(raw);
  const knownImages = new Set(imageLinks(raw).map(link => new URL(link).href));
  const entries = new Map();
  function add(rawLink, path, property = '') {
    let url;
    try { url = new URL(rawLink); } catch { return; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    const type = resourceType(url, path, property, knownImages);
    if (type === 'other' && !property && !/^\.(?:css|mp4|webm)$/i.test(url.pathname.match(/\.[^./]+$/)?.[0] || '')) return;
    const position = path.map(part => String(part)).join(' › ') + (property ? ` · ${property}` : '');
    if (!entries.has(rawLink)) entries.set(rawLink, { url: rawLink, type, count: 0, positions: [] });
    const entry = entries.get(rawLink);
    if (entry.type === 'other' && type !== 'other') entry.type = type;
    entry.count++;
    if (entry.positions.length < 12 && !entry.positions.includes(position)) entry.positions.push(position);
  }
  function walk(value, path) {
    if (typeof value === 'string') {
      const tokens = cssUrls(value);
      const declarations = tokens.length ? cssDeclarations(value) : [];
      let start = 0;
      function plain(segment) {
        for (const match of segment.matchAll(/https?:\/\/[^\s"'\\<>]+/gi)) add(match[0].replace(/[;,}]+$/, ''), path);
      }
      for (const token of tokens) {
        plain(value.slice(start, token.start));
        const declaration = declarations.find(item => token.start >= item.start && token.end <= item.end);
        add(token.url, path, declaration?.property || 'url()');
        start = token.end;
      }
      plain(value.slice(start));
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) walk(child, [...path, key]);
    }
  }
  walk(theme, []);
  return [...entries.values()];
}

export function initThemeHealth(root) {
  const $ = id => root.querySelector(`#health-${id}`);
  let raw = '', filename = '', entries = [], task;
  const replacements = new Map();
  const status = (entry, message) => { entry.badge.textContent = message; };
  function reset(next = '', name = '') {
    task?.abort();
    task = undefined;
    raw = next;
    filename = name;
    replacements.clear();
    $('download').disabled = true;
    $('check').disabled = false;
    $('cancel').hidden = true;
    $('rows').replaceChildren();
    entries = next ? inspectResources(next) : [];
    root.hidden = !next;
    $('summary').textContent = entries.length
      ? `发现 ${entries.length} 个资源链接，其中 ${entries.filter(entry => entry.count > 1).length} 个重复使用。`
      : '没有找到可检查的外链资源。';
    $('check').disabled = !entries.length;
    const fragment = document.createDocumentFragment();
    for (const entry of entries.slice(0, 300)) {
      const row = document.createElement('div');
      row.className = 'health-resource';
      const title = document.createElement('strong');
      title.textContent = `${labels[entry.type]} · 引用 ${entry.count} 次`;
      entry.badge = document.createElement('span');
      status(entry, '待检查');
      const url = document.createElement('code');
      url.textContent = entry.url;
      const location = document.createElement('small');
      location.textContent = entry.positions.join(' / ');
      const input = document.createElement('input');
      input.type = 'url';
      input.placeholder = '填入新的 HTTPS 链接以替换';
      input.setAttribute('aria-label', `替换 ${entry.url}`);
      const feedback = document.createElement('small');
      input.addEventListener('input', () => {
        const value = input.value.trim();
        replacements.delete(entry.url);
        feedback.textContent = '';
        if (value && value !== entry.url) {
          try {
            const candidate = new URL(value);
            if (candidate.protocol !== 'https:' || candidate.username || candidate.password) throw Error();
            replacements.set(entry.url, candidate.href);
            feedback.textContent = '将在导出时替换全部引用';
          } catch { feedback.textContent = '请输入有效的 HTTPS 直链'; }
        }
        $('download').disabled = !replacements.size;
      });
      row.append(title, entry.badge, url, location, input, feedback);
      fragment.append(row);
    }
    $('rows').append(fragment);
    if (entries.length > 300) $('summary').textContent += ' 当前列出前 300 个。';
  }

  $('check').addEventListener('click', async () => {
    const controller = new AbortController();
    task = controller;
    $('check').disabled = true;
    $('cancel').hidden = false;
    const queue = entries.slice(0, 300);
    const total = queue.length;
    let checked = 0;
    const counts = { ok: 0, failed: 0, unknown: 0 };
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (queue.length && !controller.signal.aborted) {
        const entry = queue.shift();
        const result = await checkResource(entry, controller.signal);
        if (controller.signal.aborted) return;
        counts[result.category]++;
        status(entry, result.message);
        $('summary').textContent = `已检查 ${++checked}/${total} · 可读取 ${counts.ok} · 异常 ${counts.failed} · 未确认 ${counts.unknown}`;
      }
    }));
    if (task !== controller) return;
    if (controller.signal.aborted) $('summary').textContent += ' · 已停止';
    task = undefined;
    $('check').disabled = false;
    $('cancel').hidden = true;
  });
  $('cancel').addEventListener('click', () => task?.abort());
  $('download').addEventListener('click', () => {
    if (!replacements.size) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([replaceLinks(raw, replacements)], { type: 'application/json' }));
    link.download = `${filename.replace(/\.json$/i, '').slice(0, 90)}-体检修复.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  return { reset };
}

async function checkResource(entry, signal) {
  if (!entry.url.startsWith('https:')) return { category: 'failed', message: 'HTTP 链接，建议替换为 HTTPS' };
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
  try {
    const response = await fetch(entry.url, { method: 'HEAD', credentials: 'omit', referrerPolicy: 'no-referrer', signal: bounded });
    if (response.status === 404 || response.status === 410) return { category: 'failed', message: `资源不存在（${response.status}）` };
    if (response.ok) {
      const mime = response.headers.get('Content-Type') || '';
      if (/^text\/html\b/i.test(mime)) return { category: 'failed', message: '链接返回了网页' };
      return { category: 'ok', message: '可读取 · 已核对响应' };
    }
  } catch { /* Some public hosts do not expose their responses across origins. */ }
  if (entry.type === 'image' && !bounded.aborted && await imageLoads(entry.url, bounded)) {
    return { category: 'ok', message: '可读取 · 图片加载成功' };
  }
  return { category: 'unknown', message: '未确认 · 跨域限制、防盗链或连接失败' };
}

function imageLoads(url, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(false);
    const image = new Image();
    const done = success => {
      signal.removeEventListener('abort', cancel);
      image.onload = image.onerror = null;
      image.removeAttribute('src');
      resolve(success);
    };
    const cancel = () => done(false);
    image.referrerPolicy = 'no-referrer';
    image.crossOrigin = 'anonymous';
    image.onload = () => done(true);
    image.onerror = cancel;
    signal.addEventListener('abort', cancel, { once: true });
    image.src = url;
  });
}
