#!/usr/bin/env node
/**
 * embed_worker.mjs — 同步桥接本地 embedding 模型。
 * 从 stdin 读 JSON: { "model": "Xenova/bge-small-zh-v1.5", "dtype": "q8", "texts": ["..."] }
 * 向 stdout 写 JSON: { "ok": true, "dim": 512, "vectors": ["<base64 float32>", ...] }
 * 失败时写 { "ok": false, "error": "..." } 并以 0 退出（调用方按降级处理）。
 *
 * 为什么用子进程：transformers.js 的推理是异步 API，而 kb 的 recall() 是同步的；
 * 用 spawnSync 调本脚本可以在不改动同步调用链的前提下拿到向量。
 */
import { pathToFileURL } from 'node:url';

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  let req;
  try {
    req = JSON.parse(input || '{}');
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: `bad input: ${e.message}` }));
    return;
  }
  const model = String(req.model || 'Xenova/bge-small-zh-v1.5');
  const dtype = String(req.dtype || 'q8');
  const texts = Array.isArray(req.texts) ? req.texts.map(String) : [];
  if (texts.length === 0) {
    process.stdout.write(JSON.stringify({ ok: true, dim: 0, vectors: [] }));
    return;
  }
  try {
    const mod = await import('@huggingface/transformers');
    const { pipeline, env } = mod;
    if (req.cacheDir && env) env.cacheDir = String(req.cacheDir);
    if (req.localOnly && env) env.allowRemoteModels = false;
    const extractor = await pipeline('feature-extraction', model, { dtype });
    // bge 系列用 CLS pooling + 归一化。
    const out = await extractor(texts, { pooling: 'cls', normalize: true });
    const dim = out.dims[out.dims.length - 1];
    const data = out.data;
    const vectors = [];
    for (let i = 0; i < texts.length; i++) {
      const slice = data.slice(i * dim, (i + 1) * dim);
      vectors.push(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64'));
    }
    process.stdout.write(JSON.stringify({ ok: true, dim, vectors }));
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e).slice(0, 500) }));
  }
}

main().catch((e) => {
  process.stdout.write(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
});
