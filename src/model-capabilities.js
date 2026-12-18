import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MODALITIES = new Set(['text', 'image']);

function normalizeModalities(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return undefined;
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || !MODALITIES.has(item)) return undefined;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

export async function readCliModelCapabilities(options) {
  const file = join(options.cliHome, 'cli', 'models_cache.json');
  let info;
  try { info = await stat(file); } catch { return new Map(); }
  if (!info.isFile() || info.size <= 0 || info.size > MAX_CACHE_BYTES) return new Map();
  let parsed;
  try { parsed = JSON.parse(await readFile(file, 'utf8')); } catch { return new Map(); }
  const models = Array.isArray(parsed?.models) ? parsed.models.slice(0, 1024) : [];
  const capabilities = new Map();
  for (const model of models) {
    if (!model || typeof model !== 'object' || Array.isArray(model)) continue;
    const modalities = normalizeModalities(model.input_modalities ?? model.inputModalities);
    const supportsImages = modalities ? modalities.includes('image')
      : typeof model.multimodal === 'boolean' ? model.multimodal : undefined;
    if (supportsImages === undefined) continue;
    for (const key of [model.slug, model.config_name, model.model_name, model.prompt_model_id]) {
      if (typeof key === 'string' && key && key.length <= 256) capabilities.set(key, supportsImages);
    }
  }
  return capabilities;
}

export function findModelImageSupport(capabilities, id) {
  if (!capabilities || !id) return undefined;
  if (capabilities.has(id)) return capabilities.get(id);
  const lower = String(id).toLowerCase();
  for (const [key, value] of capabilities) if (key.toLowerCase() === lower) return value;
  return undefined;
}
