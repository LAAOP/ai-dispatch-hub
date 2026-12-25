import { WorkBuddyAcpAdapter } from './workbuddy-acp.js';
import { DshHeadlessAdapter } from './dsh-headless.js';
import { OpenAiApiAdapter } from './openai-api.js';
import { CodexCliAdapter } from './codex-cli.js';
import { OpenCodeCliAdapter } from './opencode-cli.js';

const ADAPTER_CLASSES = new Map([
  ['workbuddy-acp', WorkBuddyAcpAdapter],
  ['opencode-cli', OpenCodeCliAdapter],
  ['dsh-headless', DshHeadlessAdapter],
  ['openai-api', OpenAiApiAdapter],
  ['codex-cli', CodexCliAdapter],
]);

/**
 * 注册自定义适配器类（方便后续插件扩展任意新 AI 工具）
 */
export function registerAdapterType(typeName, AdapterClass) {
  ADAPTER_CLASSES.set(typeName, AdapterClass);
}

export function listAdapterTypes() {
  return [...ADAPTER_CLASSES.keys()];
}

export function createWorkerAdapter(config) {
  const Cls = ADAPTER_CLASSES.get(config.adapter);
  if (!Cls) {
    throw new Error(`未知适配器类型: ${config.adapter}（已支持: ${listAdapterTypes().join(', ')}）`);
  }
  return new Cls(config);
}
