const PIXEL_LIMIT = 12_000_000;
const UPLOAD_LIMIT = 25 * 1048576;
const png = canvas => new Promise((resolve, reject) => canvas.toBlob(
  blob => blob ? resolve(blob) : reject(new Error('无法生成 PNG')), 'image/png'
));
const canvasFor = (width, height) => Object.assign(document.createElement('canvas'), { width, height });
function stem(name) {
  return name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 60) || '素材';
}

// The most common opaque color near the sheet's edges is the paper color.
export function paperColor({ data, width, height }) {
  const bins = new Map();
  function sample(x, y) {
    const i = (y * width + x) * 4;
    if (data[i + 3] < 220) return;
    const [r, g, b] = data.subarray(i, i + 3);
    const key = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4);
    const bin = bins.get(key) || [0, 0, 0, 0];
    bin[0]++; bin[1] += r; bin[2] += g; bin[3] += b;
    bins.set(key, bin);
  }
  const step = Math.max(1, Math.floor(Math.max(width, height) / 220));
  for (let x = 0; x < width; x += step) { sample(x, 0); sample(x, height - 1); }
  for (let y = 0; y < height; y += step) { sample(0, y); sample(width - 1, y); }
  const best = [...bins.values()].reduce((a, b) => b[0] > a[0] ? b : a, [0]);
  return best[0] ? best.slice(1).map(channel => channel / best[0]) : null;
}

function isPaper(bytes, index, paper, tolerance) {
  if (bytes[index + 3] < 24) return true;
  return paper && Math.max(
    Math.abs(bytes[index] - paper[0]), Math.abs(bytes[index + 1] - paper[1]), Math.abs(bytes[index + 2] - paper[2])
  ) <= tolerance;
}

function visitRegion(width, height, seen, queue, start, accepts) {
  let end = 0;
  function push(index) {
    if (seen[index] || !accepts(index)) return;
    seen[index] = 1;
    queue[end++] = index;
  }
  push(start);
  for (let cursor = 0; cursor < end; cursor++) {
    const index = queue[cursor], x = index % width;
    if (x > 0) push(index - 1);
    if (x + 1 < width) push(index + 1);
    if (index >= width) push(index - width);
    if (index + width < seen.length) push(index + width);
  }
  return end;
}

export function detectRegions(image, sensitivity, paper = paperColor(image)) {
  const { data, width, height } = image;
  const seen = new Uint8Array(width * height);
  const labels = new Uint32Array(seen.length);
  const queue = new Uint32Array(seen.length);
  const regions = [];
  const foreground = index => !isPaper(data, index * 4, paper, sensitivity);
  const minimumArea = Math.max(9, width * height * .00025);
  for (let i = 0; i < seen.length; i++) {
    if (seen[i] || !foreground(i)) continue;
    const count = visitRegion(width, height, seen, queue, i, foreground);
    if (count < minimumArea) continue;
    let left = width, top = height, right = 0, bottom = 0;
    for (let j = 0; j < count; j++) {
      const x = queue[j] % width, y = Math.floor(queue[j] / width);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    if (right - left < 4 || bottom - top < 4) continue;
    const id = i + 1;
    for (let j = 0; j < count; j++) labels[queue[j]] = id;
    const x = Math.max(0, left - 3), y = Math.max(0, top - 3);
    regions.push({ id, x, y, width: Math.min(width, right + 4) - x, height: Math.min(height, bottom + 4) - y, count });
  }
  const candidates = regions.sort((a, b) => b.count - a.count).slice(0, 100);
  const boxes = candidates.filter((box, i) => !candidates.slice(0, i).some(other =>
    box.x >= other.x && box.y >= other.y &&
    box.x + box.width <= other.x + other.width && box.y + box.height <= other.y + other.height
  )).slice(0, 48).sort((a, b) => a.y - b.y || a.x - b.x);
  return { boxes, labels };
}

// A crop rectangle may include pixels from another detected object. Use the
// sheet-wide labels so we can remove only neighbors, leaving unlabelled details.
export function removeNeighborPixels(pixels, box, scan, sourceWidth, sourceHeight) {
  if (!scan || !box.id) return;
  const { labels, detected, width, height } = scan;
  for (let y = 0; y < pixels.height; y++) {
    const row = Math.min(height - 1, Math.floor((box.y + y + .5) * height / sourceHeight)) * width;
    for (let x = 0; x < pixels.width; x++) {
      const color = (y * pixels.width + x) * 4;
      if (!pixels.data[color + 3]) continue;
      const col = Math.min(width - 1, Math.floor((box.x + x + .5) * width / sourceWidth));
      const id = labels[row + col];
      if (id !== box.id && detected.has(id)) pixels.data[color + 3] = 0;
    }
  }
}

export function erasePaper(image, paper, sensitivity) {
  if (!paper) return;
  const { data, width, height } = image;
  const seen = new Uint8Array(width * height);
  const queue = new Uint32Array(seen.length);
  const accepts = index => isPaper(data, index * 4, paper, sensitivity);
  function erase(start) {
    const count = visitRegion(width, height, seen, queue, start, accepts);
    for (let i = 0; i < count; i++) data[queue[i] * 4 + 3] = 0;
  }
  for (let x = 0; x < width; x++) { erase(x); erase((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { erase(y * width); erase(y * width + width - 1); }
}

export function sharpen(image) {
  const { data, width, height } = image;
  const source = data.slice();
  const stride = width * 4;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * stride + x * 4;
      if (source[i + 3] !== 255 ||
          [i - 4, i + 4, i - stride, i + stride].some(offset => source[offset + 3] !== 255)) continue;
      for (let c = 0; c < 3; c++) {
        const j = i + c;
        const average = (source[j - 4] + source[j + 4] + source[j - stride] + source[j + stride]) / 4;
        data[j] = source[j] + .45 * (source[j] - average);
      }
    }
  }
}

function picker(root, change) {
  const input = root.querySelector('input[type="file"]');
  input.addEventListener('change', () => {
    const file = input.files[0];
    input.value = '';
    if (file) change(file);
  });
  for (const event of ['dragover', 'drop']) root.addEventListener(event, e => e.preventDefault());
  root.addEventListener('drop', e => { const file = e.dataTransfer.files[0]; if (file) change(file); });
}

async function readImage(file) {
  if (!file.size || file.size > UPLOAD_LIMIT || !file.type.startsWith('image/')) throw new Error('请选择 25 MB 以内的图片');
  const bitmap = await createImageBitmap(file);
  if (bitmap.width * bitmap.height > PIXEL_LIMIT) {
    bitmap.close();
    throw new Error('图片最多支持 1200 万像素，请缩小后重试');
  }
  return bitmap;
}

function initRetouch(dialog, apply) {
  const canvas = dialog.querySelector('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const brush = dialog.querySelector('[data-brush]');
  const undo = dialog.querySelector('[data-undo]');
  const save = dialog.querySelector('[data-apply]');
  const status = dialog.querySelector('[role="status"]');
  let result, previous, pointer, last, revision = 0, encoding = false;
  function position(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: (event.clientX - rect.left) * canvas.width / rect.width,
      y: (event.clientY - rect.top) * canvas.height / rect.height };
  }
  function stroke(from, to) {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.lineCap = 'round';
    ctx.lineWidth = Number(brush.value);
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x + .01, to.y);
    ctx.stroke();
    ctx.globalCompositeOperation = 'source-over';
    save.disabled = false;
  }
  canvas.addEventListener('pointerdown', event => {
    if (!result || encoding || pointer !== undefined || event.button !== 0) return;
    previous = ctx.getImageData(0, 0, canvas.width, canvas.height);
    undo.disabled = false;
    pointer = event.pointerId;
    canvas.setPointerCapture(pointer);
    last = position(event);
    stroke(last, last);
  });
  canvas.addEventListener('pointermove', event => {
    if (event.pointerId !== pointer) return;
    const next = position(event);
    stroke(last, next);
    last = next;
  });
  canvas.addEventListener('lostpointercapture', () => { pointer = undefined; });
  undo.addEventListener('click', () => {
    if (!previous || encoding || pointer !== undefined) return;
    ctx.putImageData(previous, 0, 0);
    previous = undefined;
    undo.disabled = true;
  });
  dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    revision++;
    encoding = false;
    canvas.width = 0;
    result = previous = pointer = undefined;
  });
  save.addEventListener('click', async () => {
    if (!result || pointer !== undefined || save.disabled) return;
    const current = revision;
    encoding = true;
    save.disabled = true;
    try {
      const blob = await png(canvas);
      if (current !== revision || !dialog.open) return;
      apply(result, blob);
      dialog.close();
    } catch (error) {
      if (current !== revision) return;
      status.textContent = error.message;
      encoding = false;
      save.disabled = false;
    }
  });
  return {
    async open(next) {
      if (dialog.open) return;
      const current = ++revision;
      status.textContent = '正在加载素材…';
      undo.disabled = save.disabled = true;
      dialog.showModal();
      try {
        const image = await createImageBitmap(next.blob);
        try {
          if (current !== revision || !dialog.open) return;
          canvas.width = image.width;
          canvas.height = image.height;
          ctx.drawImage(image, 0, 0);
          result = next;
          status.textContent = '用手指或鼠标擦掉多余部分。可以撤销上一笔。';
        } finally { image.close(); }
      } catch (error) {
        if (current === revision) status.textContent = error.message;
      }
    }
  };
}

export function initSheetCutout({ root, upload, claim, albumId, refreshed }) {
  const $ = id => root.querySelector(`#sheet-${id}`);
  let bitmap, sourceUrl, name, analysis, paper, regions, boxes = [], results = [], busy = false, charged = false, revision = 0;
  const say = text => { $('status').textContent = text; };
  function clearResults() {
    for (const result of results) URL.revokeObjectURL(result.url);
    results = [];
    $('results').replaceChildren();
    $('actions').hidden = true;
  }
  function renderBoxes() {
    const layer = $('boxes');
    layer.replaceChildren();
    for (const box of boxes) {
      const mark = document.createElement('span');
      mark.style.left = `${box.x / bitmap.width * 100}%`;
      mark.style.top = `${box.y / bitmap.height * 100}%`;
      mark.style.width = `${box.width / bitmap.width * 100}%`;
      mark.style.height = `${box.height / bitmap.height * 100}%`;
      layer.append(mark);
    }
    $('generate').disabled = !boxes.length;
  }
  function reset() {
    revision++;
    bitmap?.close();
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    bitmap = sourceUrl = analysis = regions = undefined;
    if ($('retouch').open) $('retouch').close();
    boxes = []; busy = charged = false;
    root.disabled = false;
    $('photo').removeAttribute('src');
    $('editor').hidden = true;
    $('filename').textContent = '选一张排好版的素材图';
    clearResults();
    say('');
  }
  function scan() {
    if (!bitmap || busy) return;
    clearResults();
    regions = undefined;
    if ($('mode').value === 'grid') {
      const rows = $('rows').valueAsNumber, cols = $('cols').valueAsNumber;
      if (![rows, cols].every(n => Number.isInteger(n) && n >= 1 && n <= 12) ||
        rows * cols > 48 || rows > bitmap.height || cols > bitmap.width) {
        boxes = [];
        renderBoxes();
        return say('行数和列数须为 1–12，总计最多 48 张，格子不能小于 1 像素。');
      }
      boxes = Array.from({ length: rows * cols }, (_, i) => {
        const x = i % cols, y = Math.floor(i / cols);
        const left = Math.round(x * bitmap.width / cols), top = Math.round(y * bitmap.height / rows);
        return { x: left, y: top, width: Math.round((x + 1) * bitmap.width / cols) - left, height: Math.round((y + 1) * bitmap.height / rows) - top };
      });
    } else {
      const threshold = $('sensitivity').valueAsNumber;
      if (!$('sensitivity').checkValidity() || !Number.isFinite(threshold)) {
        boxes = [];
        renderBoxes();
        return say('请填写 1–100 的识别阈值。');
      }
      const detected = detectRegions(analysis, threshold, paper);
      regions = { labels: detected.labels, detected: new Set(detected.boxes.map(box => box.id)), width: analysis.width, height: analysis.height };
      boxes = detected.boxes.map(box => {
        const x = Math.floor(box.x * bitmap.width / analysis.width);
        const y = Math.floor(box.y * bitmap.height / analysis.height);
        return { id: box.id, x, y, width: Math.ceil((box.x + box.width) * bitmap.width / analysis.width) - x,
          height: Math.ceil((box.y + box.height) * bitmap.height / analysis.height) - y };
      });
    }
    renderBoxes();
    say(boxes.length ? `找到 ${boxes.length} 个区域。检查框选范围后生成素材。` : '没有找到素材，试着降低识别阈值，或者切换到网格拆分。');
  }
  picker($('picker'), async file => {
    if (busy) return;
    reset();
    const current = revision;
    say('正在读取图片…');
    try {
      const image = await readImage(file);
      if (current !== revision) { image.close(); return; }
      bitmap = image;
      name = stem(file.name);
      $('prefix').value = name;
      const scale = Math.min(1, 960 / Math.max(image.width, image.height));
      const canvas = canvasFor(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      analysis = ctx.getImageData(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      paper = paperColor(analysis);
      sourceUrl = URL.createObjectURL(file);
      $('photo').src = sourceUrl;
      $('filename').textContent = `${file.name} · ${image.width} × ${image.height}`;
      $('editor').hidden = false;
      scan();
    } catch (error) { if (current === revision) say(error.message); }
  });
  $('scan').addEventListener('click', scan);
  $('mode').addEventListener('change', () => {
    $('grid').hidden = $('mode').value !== 'grid';
    $('auto').hidden = !$('grid').hidden;
    $('isolate-option').hidden = !$('grid').hidden;
    scan();
  });
  for (const id of ['rows', 'cols', 'sensitivity']) $(id).addEventListener('input', () => {
    if (!bitmap || busy) return;
    clearResults();
    boxes = [];
    renderBoxes();
    say('参数已更改，请重新扫描。');
  });
  function syncSelection() {
    const selected = results.filter(result => result.select.checked);
    $('count').textContent = `已选 ${selected.length} / ${results.length} 张`;
    $('save').disabled = !selected.some(result => !result.saved);
  }
  const editor = initRetouch($('retouch'), (result, blob) => {
    URL.revokeObjectURL(result.url);
    result.blob = blob;
    result.url = URL.createObjectURL(blob);
    result.photo.src = result.link.href = result.url;
    result.saved = false;
    syncSelection();
  });
  $('generate').addEventListener('click', async () => {
    if (busy || !bitmap || !boxes.length) return;
    if ($('remove').checked && (!$('tolerance').checkValidity() || !Number.isFinite($('tolerance').valueAsNumber))) {
      return say('请填写 1–100 的去背阈值。');
    }
    const current = revision;
    busy = root.disabled = true;
    clearResults();
    try {
      if (!charged) { await claim(); if (current !== revision) return; charged = true; }
      const prefix = stem($('prefix').value.trim() || name);
      const targets = [...boxes];
      for (const [index, box] of targets.entries()) {
        say(`正在生成 ${index + 1} / ${targets.length} 张…`);
        const canvas = canvasFor(box.width, box.height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
        const removePaper = $('remove').checked && paper;
        const isolate = $('isolate').checked && regions && box.id;
        if (removePaper || isolate) {
          const pixels = ctx.getImageData(0, 0, box.width, box.height);
          if (removePaper) erasePaper(pixels, paper, $('tolerance').valueAsNumber);
          if (isolate) removeNeighborPixels(pixels, box, regions, bitmap.width, bitmap.height);
          ctx.putImageData(pixels, 0, 0);
        }
        const blob = await png(canvas);
        canvas.width = 0;
        if (current !== revision) return;
        const filename = `${prefix}-${index + 1}.png`;
        const url = URL.createObjectURL(blob);
        const card = document.createElement('article');
        const photo = Object.assign(new Image(), { src: url, alt: `素材 ${index + 1}`, loading: 'lazy' });
        const label = document.createElement('label');
        const select = Object.assign(document.createElement('input'), { type: 'checkbox', checked: true });
        const link = Object.assign(document.createElement('a'), { href: url, download: filename, textContent: '下载 PNG' });
        label.append(select, ` ${box.width} × ${box.height}`);
        select.addEventListener('change', syncSelection);
        const edit = Object.assign(document.createElement('button'), { type: 'button', className: 'drawer-button', textContent: '手动擦边' });
        const result = { blob, url, filename, select, photo, link };
        edit.addEventListener('click', () => { if (!busy) editor.open(result); });
        card.append(photo, label, edit, link);
        $('results').append(card);
        results.push(result);
      }
      say('素材已生成。可以单张下载，或把勾选的素材存到当前相册。');
    } catch (error) { if (current === revision) say(error.message); }
    finally {
      if (current === revision) {
        root.disabled = busy = false;
        $('actions').hidden = !results.length;
        syncSelection();
      }
    }
  });
  for (const [id, keep] of [['all', true], ['none', false]]) $(id).addEventListener('click', () => {
    for (const result of results) result.select.checked = keep;
    syncSelection();
  });
  $('save').addEventListener('click', async () => {
    if (busy) return;
    const targetAlbum = albumId();
    if (!targetAlbum) return say('请先选择一个相册。');
    const current = revision;
    busy = root.disabled = true;
    let saved = 0;
    try {
      for (const result of results.filter(item => item.select.checked && !item.saved)) {
        if (current !== revision) return;
        await upload(result.blob, result.filename, targetAlbum);
        result.saved = true;
        saved++;
      }
      if (current === revision) say(`已保存 ${saved} 张到当前相册。`);
    } catch (error) { if (current === revision) say(`本次已保存 ${saved} 张。 ${error.message}`); }
    finally {
      if (current === revision && saved) await refreshed();
      if (current === revision) { busy = root.disabled = false; syncSelection(); }
    }
  });
  return { reset };
}

export function initUpscale({ root, upload }) {
  const $ = id => root.querySelector(`#upscale-${id}`);
  let file, sourceUrl, outputUrl, output, busy = false, revision = 0;
  const say = message => { $('status').textContent = message; };
  function clearOutput() {
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    output = outputUrl = undefined;
    $('result').hidden = true;
    $('after').removeAttribute('src');
    $('download').removeAttribute('href');
  }
  function reset() {
    revision++;
    file = undefined;
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl = undefined;
    $('before').removeAttribute('src');
    $('run').disabled = true;
    $('name').textContent = '选择本地图片';
    busy = root.disabled = false;
    clearOutput();
    say('');
  }
  picker($('picker'), image => {
    if (busy) return;
    reset();
    if (!image.size || image.size > UPLOAD_LIMIT || !/^image\/(png|jpeg|webp|bmp|avif)$/.test(image.type)) {
      return say('请选择 25 MB 以内的 PNG、JPEG、WebP、BMP 或 AVIF 图片。');
    }
    file = image;
    sourceUrl = URL.createObjectURL(file);
    $('before').src = sourceUrl;
    $('name').textContent = file.name;
    $('run').disabled = false;
    say('选择倍率后开始放大。');
  });
  $('run').addEventListener('click', async () => {
    if (!file || busy) return;
    const current = revision;
    busy = root.disabled = true;
    clearOutput();
    say('正在放大图片…');
    let image, canvas;
    try {
      image = await readImage(file);
      if (current !== revision) return;
      const scale = Number($('scale').value);
      const width = image.width * scale, height = image.height * scale;
      if (width > 8192 || height > 8192 || width * height > PIXEL_LIMIT) throw new Error('放大后的图片超过 1200 万像素或单边 8192 像素，请降低倍率。');
      canvas = canvasFor(width, height);
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = $('style').value !== 'pixel';
      if (ctx.imageSmoothingEnabled) ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, width, height);
      if ($('style').value === 'sharp') {
        const pixels = ctx.getImageData(0, 0, width, height);
        sharpen(pixels);
        ctx.putImageData(pixels, 0, 0);
      }
      const blob = await png(canvas);
      if (current !== revision) return;
      output = { blob, name: `${stem(file.name)}-${scale}x.png` };
      outputUrl = URL.createObjectURL(blob);
      $('after').src = outputUrl;
      $('download').href = outputUrl;
      $('download').download = output.name;
      $('result').hidden = false;
      $('save').disabled = false;
      say(`${image.width} × ${image.height} → ${width} × ${height}`);
    } catch (error) { if (current === revision) say(error.message); }
    finally {
      image?.close();
      if (canvas) canvas.width = 0;
      if (current === revision) root.disabled = busy = false;
    }
  });
  $('save').addEventListener('click', async () => {
    if (!output || busy) return;
    const current = revision;
    busy = root.disabled = true;
    try {
      await upload(output.blob, output.name);
      if (current === revision) { say('已保存到当前相册。'); $('save').disabled = true; }
    } catch (error) { if (current === revision) say(error.message); }
    finally { if (current === revision) root.disabled = busy = false; }
  });
  return { reset };
}
