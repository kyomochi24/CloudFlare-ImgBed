const MAX_BYTES = 25 * 1048576;
const VIDEO_BYTES = 50 * 1048576;
const ALPHA_THRESHOLD = 128;

function mediaEvent(video, name, signal, start, errorMessage) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(failed, 15000);
    function finish(error) {
      clearTimeout(timer);
      video.removeEventListener(name, ready);
      video.removeEventListener('error', failed);
      signal.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve();
    }
    function ready() { finish(); }
    function failed() { finish(new Error(errorMessage)); }
    function aborted() { finish(signal.reason); }
    video.addEventListener(name, ready, { once: true });
    video.addEventListener('error', failed, { once: true });
    signal.addEventListener('abort', aborted, { once: true });
    try { start?.(); } catch (error) { finish(error); }
  });
}

export function indexedFrame(data, transparent, quantize, applyPalette) {
  if (!transparent) {
    const palette = quantize(data, 256);
    return { palette, index: applyPalette(data, palette) };
  }
  const foreground = new Uint8Array(data.length);
  let length = 0;
  for (let offset = 0; offset < data.length; offset += 4) {
    if (data[offset + 3] < ALPHA_THRESHOLD) continue;
    foreground.set(data.subarray(offset, offset + 4), length);
    length += 4;
  }
  const colors = length ? quantize(foreground.subarray(0, length), 255) : [[0, 0, 0]];
  const index = applyPalette(data, colors);
  for (let pixel = 0; pixel < index.length; pixel++) {
    index[pixel] = data[pixel * 4 + 3] < ALPHA_THRESHOLD ? 0 : index[pixel] + 1;
  }
  return { palette: [[0, 0, 0], ...colors], index };
}

async function convert(file, options, signal, update, claimCutout) {
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  const url = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    await mediaEvent(video, 'loadedmetadata', signal, () => { video.src = url; }, '浏览器无法读取这个视频，请换用常见编码的 MP4 或 WebM。');
    if (!Number.isFinite(video.duration) || !video.videoWidth || !video.videoHeight) {
      throw new Error('无法读取视频的时长或尺寸。');
    }
    if (options.start >= video.duration) throw new Error('起始秒数超出了视频时长。');
    const length = Math.min(options.length, video.duration - options.start);
    const scale = Math.min(1, options.size / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('浏览器无法创建画布。');

    const { GIFEncoder, quantize, applyPalette } = await import('./video-gif-encoder.js');
    signal.throwIfAborted();
    if (video.readyState < 2) {
      await mediaEvent(video, 'loadeddata', signal, undefined, '浏览器无法解码视频帧，请换用 MP4 或 WebM。');
    }
    let cutoutCanvas;
    if (options.transparent) {
      update(0, '正在加载轻巧快抠模型…');
      const engine = await import('./cutout-engine.js?v=20261218gif');
      await engine.prepareModel();
      signal.throwIfAborted();
      await claimCutout();
      cutoutCanvas = engine.cutoutCanvas;
    }
    const gif = GIFEncoder();
    const frames = Math.max(1, Math.ceil(length * options.fps));
    for (let i = 0; i < frames; i++) {
      signal.throwIfAborted();
      const time = options.start + i / options.fps;
      if (Math.abs(video.currentTime - time) > 0.0001) {
        await mediaEvent(video, 'seeked', signal, () => { video.currentTime = time; }, '读取视频帧超时，请换一段较短的视频。');
      }
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      let frame = canvas;
      if (cutoutCanvas) frame = await cutoutCanvas(canvas, canvas.width, canvas.height);
      signal.throwIfAborted();
      const { data } = frame.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
      if (frame !== canvas) frame.width = frame.height = 0;
      const { palette, index } = indexedFrame(data, options.transparent, quantize, applyPalette);
      const frameSeconds = Math.min(1 / options.fps, length - i / options.fps);
      gif.writeFrame(index, canvas.width, canvas.height, {
        palette, delay: Math.max(20, Math.round(frameSeconds * 100) * 10),
        transparent: options.transparent, transparentIndex: 0, repeat: 0
      });
      if (gif.bytesView().length >= MAX_BYTES) throw new Error('GIF 超过 25 MB，请缩短片段、降低帧率或缩小尺寸。');
      update(Math.round(100 * (i + 1) / frames), `正在处理第 ${i + 1} / ${frames} 帧…`);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    signal.throwIfAborted();
    gif.finish();
    const title = file.name.replace(/\.[^.]+$/, '').slice(0, 80) || '视频';
    const suffix = options.transparent ? '-透明' : '';
    return new File([gif.bytesView()], `${title}${suffix}.gif`, { type: 'image/gif' });
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function initVideoGif({ root, upload, claimCutout }) {
  if (!root) return { reset() {} };
  const $ = id => root.querySelector(`#gif-${id}`);
  let selected, output, outputUrl, task, saving, saved;
  function status(message, error = false) {
    $('status').textContent = message;
    $('status').classList.toggle('music-error', error);
  }
  function clearOutput() {
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    output = outputUrl = undefined;
    saved = false;
    $('preview').removeAttribute('src');
    $('download').removeAttribute('href');
    $('result').hidden = true;
  }
  function controls() {
    const busy = !!(task || saving);
    $('options').disabled = busy;
    $('input').disabled = busy;
    $('convert').disabled = busy || !selected;
    $('save').disabled = busy || !output || saved;
    $('cancel').hidden = !task;
  }
  function updateLimits() {
    const transparent = $('transparent').checked;
    $('length').max = transparent ? 4 : 8;
    $('length').value = Math.min(Number($('length').value) || 4, Number($('length').max));
    $('fps').querySelector('[value="10"]').disabled = transparent;
    if (transparent && $('fps').value === '10') $('fps').value = '6';
    $('limit').textContent = transparent
      ? '逐帧去背景 · 最长 4 秒 · 每次算 1 次抠图'
      : '最长 8 秒 · GIF 单个最多 25 MB';
  }
  $('transparent').addEventListener('change', updateLimits);
  updateLimits();
  $('input').addEventListener('change', event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    clearOutput();
    selected = undefined;
    $('filename').textContent = '选择一个本地视频';
    if (!file.size || file.size > VIDEO_BYTES || !/\.(mp4|mov|m4v|webm)$/i.test(file.name)) {
      status('请选择 50 MB 以内的 MP4、MOV、M4V 或 WebM 视频。', true);
    } else {
      selected = file;
      $('filename').textContent = file.name;
      status('可以选择起始时间和片段长度，再开始转换。');
    }
    controls();
  });
  $('cancel').addEventListener('click', () => task?.abort());
  $('convert').addEventListener('click', async () => {
    if (!selected || task || saving) return;
    const options = {
      start: $('start').valueAsNumber, length: $('length').valueAsNumber,
      size: Number($('size').value), fps: Number($('fps').value),
      transparent: $('transparent').checked
    };
    if (!$('start').checkValidity() || !$('length').checkValidity() || !Number.isFinite(options.start) || !Number.isFinite(options.length)) {
      return status(`请输入有效的起始时间和 0.5–${$('length').max} 秒的片段长度。`, true);
    }
    clearOutput();
    const controller = new AbortController();
    task = controller;
    controls();
    $('progress').hidden = false;
    $('progress').value = 0;
    status('正在读取本地视频…');
    try {
      const file = await convert(selected, options, controller.signal, (value, message) => {
        if (task !== controller || controller.signal.aborted) return;
        $('progress').value = value;
        status(message);
      }, claimCutout);
      if (task !== controller) return;
      output = file;
      outputUrl = URL.createObjectURL(file);
      $('preview').src = outputUrl;
      $('download').href = outputUrl;
      $('download').download = file.name;
      $('result').hidden = false;
      status(`GIF 已生成 · ${(file.size / 1048576).toFixed(2)} MB`);
    } catch (error) {
      if (task === controller) {
        if (controller.signal.aborted) status('已取消转换。');
        else status(error?.message || 'GIF 转换失败，请重试。', true);
      }
    } finally {
      if (task === controller) {
        task = undefined;
        $('progress').hidden = true;
        controls();
      }
    }
  });
  $('save').addEventListener('click', async () => {
    if (!output || saving || task) return;
    const file = output;
    saving = true;
    controls();
    status('正在保存 GIF 到当前相册…');
    try {
      await upload(file);
      if (output === file) {
        saved = true;
        status('GIF 已保存到相册。');
      }
    } catch (error) {
      if (output === file) status(error.message || '保存失败，可以重试或下载 GIF。', true);
    } finally {
      saving = false;
      controls();
    }
  });
  return { reset() {
    task?.abort();
    task = selected = undefined;
    clearOutput();
    $('filename').textContent = '选择一个本地视频';
    $('progress').hidden = true;
    status('');
    controls();
  } };
}
