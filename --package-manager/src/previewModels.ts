import type { Settings } from './chat.ts';

export const PREVIEW_AI_MODELS: Settings[] = [
  { id: 'preview-deepseek', name: 'DeepSeek Chat（预览）', baseUrl: 'https://example.org', model: 'deepseek-chat', protocol: 'chatCompletions' },
  { id: 'preview-gpt', name: 'GPT-4.1（预览）', baseUrl: 'https://example.org', model: 'gpt-4.1', protocol: 'responses' },
];
