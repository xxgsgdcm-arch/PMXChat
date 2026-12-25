// 音频：TTS 播放队列（WebAudio + 实时音量分析驱动口型）与语音输入（浏览器识别 / 录音上传 ASR）

export class AudioPlayer {
  constructor(callbacks = {}) {
    this.onLevel = callbacks.onLevel || (() => {});
    this.onSentenceStart = callbacks.onSentenceStart || (() => {});
    this.onProgress = callbacks.onProgress || (() => {});
    this.onQueueEmpty = callbacks.onQueueEmpty || (() => {});
    this.onError = callbacks.onError || (() => {});
    this.ctx = null;
    this.gain = null;
    this.analyser = null;
    this.queue = [];
    this.playing = false;
    this.current = null;
    this.source = null;
    this._raf = 0;
    this._levelData = null;
    this._ended = null;
    this.volume = 1.0;
    this.playbackRate = 1.0;
  }

  _ensureCtx() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('当前浏览器不支持 WebAudio');
      this.ctx = new AC();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.4;
      this.gain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
      this._levelData = new Float32Array(this.analyser.fftSize);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  /** 在用户手势中调用，解锁音频播放 */
  unlock() {
    try { this._ensureCtx(); } catch {}
  }

  setVolume(v) {
    this.volume = Math.min(1.5, Math.max(0, Number(v) || 0));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  get busy() {
    return this.playing || this.queue.length > 0;
  }

  /** 入队一句话：{ id, seq, url, text, emotion } */
  enqueue(item) {
    this.queue.push(item);
    this._pump();
  }

  async _loadBuffer(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`音频加载失败：HTTP ${res.status}`);
    const arr = await res.arrayBuffer();
    return this.ctx.decodeAudioData(arr);
  }

  async _pump() {
    if (this.playing) return;
    this.playing = true;
    try {
      while (this.queue.length) {
        const item = this.queue.shift();
        this.current = item;
        // 同一轮对话如果已经有更新的句子在队列里，按入队顺序播放（后端按 seq 保序发送）
        let buf;
        try {
          this._ensureCtx();
          buf = item.buffer || await this._loadBuffer(item.url);
        } catch (e) {
          this.onError(e, item);
          continue;
        }
        if (this.current !== item) continue; // 加载期间被打断
        await this._playBuffer(buf, item);
      }
    } finally {
      this.playing = false;
      this.current = null;
      this.onLevel(0);
      this.onQueueEmpty();
    }
  }

  _playBuffer(buf, item) {
    return new Promise((resolve) => {
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = this.playbackRate;
      src.connect(this.gain);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        cancelAnimationFrame(this._raf);
        if (this.source === src) this.source = null;
        this.onLevel(0);
        resolve();
      };
      this.source = src;
      this._ended = finish;
      src.onended = finish;

      const dur = Number(buf.duration) || 0;
      this.onSentenceStart(item, { duration: dur, position: 0 });
      let startedAt = 0;
      try { src.start(); startedAt = this.ctx.currentTime; } catch { finish(); return; }

      const tick = () => {
        if (done) return;
        this.analyser.getFloatTimeDomainData(this._levelData);
        let sum = 0;
        for (let i = 0; i < this._levelData.length; i++) {
          const v = this._levelData[i];
          sum += v * v;
        }
        const rms = Math.sqrt(sum / this._levelData.length);
        this.onLevel(Math.min(1, rms * 5.4));
        // 上报音频播放进度（秒），供「字对口型」逐字同步
        const pos = Math.min(dur, Math.max(0, (this.ctx.currentTime - startedAt) * this.playbackRate));
        this.onProgress(pos, dur, item);
        this._raf = requestAnimationFrame(tick);
      };
      this._raf = requestAnimationFrame(tick);
    });
  }

  /** 立即停止当前朗读（可选清空队列） */
  stopAll({ clearQueue = true } = {}) {
    if (clearQueue) this.queue = [];
    this.current = null;
    const src = this.source;
    this.source = null;
    if (src) {
      try { src.onended = null; } catch {}
      try { src.stop(); } catch {}
    }
    cancelAnimationFrame(this._raf);
    const ended = this._ended;
    this._ended = null;
    this.onLevel(0);
    if (ended) ended();
  }
}

// ------------------------------------------------------------ 语音输入
export class SpeechListener {
  constructor({ onPartial, onFinal, onError, onState } = {}) {
    this.onPartial = onPartial || (() => {});
    this.onFinal = onFinal || (() => {});
    this.onError = onError || (() => {});
    this.onState = onState || (() => {});
    this.recognition = null;
    this.recorder = null;
    this.stream = null;
    this.chunks = [];
    this.active = false;
  }

  get browserSupported() {
    return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  /** 浏览器内置语音识别（Chrome / Edge，通常需要联网） */
  startBrowser() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) throw new Error('当前浏览器不支持内置语音识别，请在设置里改用 Whisper 兼容 API');
    if (this.recognition) { try { this.recognition.abort(); } catch {} }
    const rec = new SR();
    rec.lang = 'zh-CN';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    let finalText = '';
    rec.onresult = (ev) => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        if (r.isFinal) finalText += r[0].transcript;
        else interim += r[0].transcript;
      }
      if (interim) this.onPartial((finalText + interim).trim());
    };
    rec.onerror = (ev) => {
      const map = {
        'not-allowed': '麦克风权限被拒绝，请在浏览器地址栏允许使用麦克风',
        'service-not-allowed': '浏览器语音识别服务不可用（需要 HTTPS 或 localhost）',
        network: '浏览器语音识别网络错误，可在设置里改用 Whisper 兼容 API',
        'no-speech': '没有听到声音，再试一次吧',
        aborted: '',
      };
      const msg = map[ev.error] ?? `语音识别出错：${ev.error}`;
      if (msg) this.onError(new Error(msg));
    };
    rec.onend = () => {
      this.active = false;
      this.recognition = null;
      this.onState(false);
      const text = finalText.trim();
      if (text) this.onFinal(text);
    };
    this.recognition = rec;
    this.active = true;
    this.onState(true);
    rec.start();
  }

  stopBrowser() {
    if (this.recognition) { try { this.recognition.stop(); } catch {} }
  }

  /**
   * MediaRecorder 录音（配合后端 Whisper 兼容接口）
   * @param {string} [deviceId] 可选麦克风设备 ID（localStorage 里记住的声源）；设备不存在时自动回退系统默认
   */
  async startRecorder(deviceId) {
    if (this.active) this.stopBrowser();
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('当前浏览器不支持麦克风录音');
    const base = { echoCancellation: true, noiseSuppression: true };
    let stream;
    if (deviceId) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: deviceId } } });
      } catch (e) {
        if (e?.name === 'OverconstrainedError' || e?.name === 'NotFoundError' || e?.name === 'DevicesNotFoundError') {
          stream = await navigator.mediaDevices.getUserMedia({ audio: base });
        } else throw e;
      }
    } else {
      stream = await navigator.mediaDevices.getUserMedia({ audio: base });
    }
    this.stream = stream;
    this.chunks = [];
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    const mimeType = candidates.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
    const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    rec.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    this.recorder = rec;
    this.active = true;
    this.onState(true);
    rec.start(250);
  }

  /** 停止录音，返回 { blob, mime, ext } */
  stopRecorder() {
    return new Promise((resolve, reject) => {
      const rec = this.recorder;
      if (!rec) { reject(new Error('当前没有在录音')); return; }
      const mime = rec.mimeType || 'audio/webm';
      rec.onstop = () => {
        const blob = new Blob(this.chunks, { type: mime });
        this._release();
        const ext = mime.includes('mp4') ? 'mp4' : mime.includes('ogg') ? 'ogg' : 'webm';
        resolve({ blob, mime, ext });
      };
      rec.onerror = (e) => { this._release(); reject(new Error('录音出错：' + (e?.error?.message || e?.message || '未知'))); };
      try { rec.stop(); } catch (e) { this._release(); reject(e); }
    });
  }

  _release() {
    this.active = false;
    this.recorder = null;
    try { this.stream?.getTracks().forEach((t) => t.stop()); } catch {}
    this.stream = null;
    this.onState(false);
  }

  cancel() {
    if (this.recognition) { try { this.recognition.abort(); } catch {} }
    if (this.recorder && this.recorder.state !== 'inactive') { try { this.recorder.onstop = null; this.recorder.stop(); } catch {} }
    this._release();
  }
}