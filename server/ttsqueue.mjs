// TTS 低延迟管线：
//  - 句子级并发合成（默认 2 路），但 tts:ready 严格按句子顺序广播 —— 第一句一合成完立刻下发，
//    后面的句子在播放第一句的同时就已合成好，消除逐句等待；
//  - 被取消（打断）的句子直接跳过，不占用后续句子；
//  - splitSentencesForTts：把 AstrBot 的整段回复切成适合朗读的短句，首句过长时在逗号等软停顿处切短，
//    尽快产出第一段可播放语音。
import { createSentenceSplitter, isSpeakable } from './tags.mjs';

export function createTtsQueue({ synthesize, broadcast, concurrency = 2 } = {}) {
  // concurrency 可以是数字，也可以是函数（每次 pump 时实时读取）：
  // OpenAI 兼容 TTS（如 BreezeBlue）很多限制「单 Key 并发 1」，并发 2 会 429；Edge 等仍然并发 2 句预合成
  const maxConcurrent = () => Math.max(1, Number(typeof concurrency === 'function' ? concurrency() : concurrency) || 1);
  let orderSeq = 1;   // 下一句要分配的序号
  let emitSeq = 1;    // 下一句要下发的序号
  let running = 0;    // 正在合成的句数
  let totalJobs = 0;
  const jobs = new Map(); // order -> { task, status: 'queued'|'running'|'done', skipped?, result?, error? }

  function flush() {
    for (;;) {
      const job = jobs.get(emitSeq);
      if (!job || job.status !== 'done') return;
      const task = job.task;
      jobs.delete(emitSeq);
      emitSeq += 1;
      totalJobs += 1;
      if (job.skipped || task.isCancelled?.()) continue;
      if (job.error) {
        broadcast?.('tts:error', { id: task.id, seq: task.seq, text: task.text, message: job.error?.message || String(job.error) });
        continue;
      }
      const r = job.result;
      broadcast?.('tts:ready', {
        id: task.id, seq: task.seq, url: r.url, text: task.text,
        emotion: task.emotion || '', engine: r.engine,
        ...(r.fallbackFrom ? { fallbackFrom: r.fallbackFrom, fallbackReason: r.fallbackReason || '' } : {}),
      });
    }
  }

  async function runJob(job) {
    const task = job.task;
    try {
      if (task.isCancelled?.()) { job.skipped = true; return; }
      const r = await synthesize(task.text);
      if (!r || task.isCancelled?.()) { job.skipped = true; return; }
      job.result = r;
    } catch (e) {
      job.error = e;
      job.skipped = Boolean(task.isCancelled?.());
    }
  }

  function pump() {
    const limit = maxConcurrent();
    while (running < limit) {
      let pick = 0;
      for (const [order, job] of jobs) {
        if (job.status === 'queued' && (!pick || order < pick)) pick = order;
      }
      if (!pick) break;
      const job = jobs.get(pick);
      if (job.task.isCancelled?.()) {
        job.status = 'done'; job.skipped = true;
        flush();
        continue;
      }
      job.status = 'running';
      running += 1;
      runJob(job).finally(() => {
        running -= 1;
        job.status = 'done';
        flush();
        pump();
      });
    }
  }

  return {
    enqueue(task) {
      const order = orderSeq++;
      jobs.set(order, { task, status: 'queued' });
      pump();
      return order;
    },
    /** 仅用于测试 / 诊断：当前排队与在处理的句数 */
    get pending() { return jobs.size; },
    get running() { return running; },
    get emitted() { return totalJobs; },
  };
}

/** 把整段回复切成 TTS 短句；首句偏长时在逗号等软停顿处再切一小段，让第一段语音尽快出声 */
export function splitSentencesForTts(text, { maxLen = 58, firstSoftLen = 14 } = {}) {
  const sentences = [];
  const sp = createSentenceSplitter((s) => sentences.push(s.replace(/\s+/g, ' ').trim()), { maxLen });
  sp.push(String(text || ''));
  sp.flush();
  const first = sentences[0];
  if (first && first.length > firstSoftLen) {
    const limit = Math.min(first.length - 2, firstSoftLen + 4);
    for (let i = 2; i < limit; i++) {
      if ('，,、：:；;'.includes(first[i])) {
        const a = first.slice(0, i + 1).trim();
        const b = first.slice(i + 1).trim();
        sentences.splice(0, 1, ...(b ? [a, b] : [a]));
        break;
      }
    }
  }
  return sentences.filter((s) => s && isSpeakable(s));
}