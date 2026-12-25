// 语音识别：OpenAI 兼容 /audio/transcriptions（Whisper、FunASR、SenseVoice 等）
import { joinUrl } from './llm.mjs';

export async function transcribe(cfg, buffer, { filename = 'speech.webm', mime = 'audio/webm' } = {}) {
  const asr = cfg.asr;
  if (!asr || asr.engine === 'off') throw new Error('语音识别已关闭');
  if (!asr.baseUrl || !/^https?:\/\//i.test(asr.baseUrl)) throw new Error('ASR 服务地址无效');
  if (!asr.apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(asr.baseUrl)) {
    throw new Error('未配置 ASR API Key');
  }
  if (!buffer || buffer.length < 500) throw new Error('录音太短或为空');
  if (buffer.length > 25 * 1024 * 1024) throw new Error('录音文件过大（超过 25MB）');

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime || 'audio/webm' }), filename || 'speech.webm');
  form.append('model', asr.model || 'whisper-1');
  if (asr.language) form.append('language', asr.language);
  form.append('response_format', 'json');

  const url = joinUrl(asr.baseUrl, '/audio/transcriptions');
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: asr.apiKey ? { Authorization: `Bearer ${asr.apiKey}` } : {},
      body: form,
      signal: AbortSignal.timeout(90000),
    });
  } catch (e) {
    throw new Error(`无法连接 ASR 服务：${e?.cause?.message || e?.message || e}`);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`ASR 请求失败（HTTP ${res.status}）：${t.slice(0, 300)}`);
  }
  const json = await res.json().catch(() => ({}));
  const text = (json.text ?? json.result ?? json.transcription ?? '').trim();
  if (!text) throw new Error('没有识别到语音内容');
  return { text };
}