export interface Repo {
  path: string;
  description: string;
  language: string;
  stars: number;
  gain: number | null;
}

export interface Snapshot {
  time: number;
  repos: Repo[];
}

export const periods = { daily: '今日', weekly: '本周', monthly: '本月' };
export type Period = keyof typeof periods;

export function validSnapshot(value: Snapshot) {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  return count(value?.time) && value.time <= Date.now() && Array.isArray(value.repos) &&
    value.repos.length > 0 && value.repos.every(r =>
      typeof r?.path === 'string' && /^[\w.-]+\/[\w.-]+$/.test(r.path) &&
      r.path.split('/').every(part => part !== '.' && part !== '..') &&
      typeof r.description === 'string' && typeof r.language === 'string' &&
      count(r.stars) && (r.gain === null || count(r.gain)));
}

export function needsRefresh(time: number, failedAt: number, now = Date.now()) {
  if (failedAt) return now - failedAt >= 15 * 60_000;
  return !time || now - time >= 6 * 3600_000;
}

export function previewRepos(period: Period): Repo[] {
  const rows: [string,string,string,number,number][] = [
    ['astral-sh/uv','快速的 Python 包与项目管理器','Rust',58231,1520],
    ['vercel/ai-chatbot','开源 AI 聊天应用模板','TypeScript',20364,986],
    ['ollama/ollama','在本地运行大语言模型','Go',136212,754],
    ['zed-industries/zed','多人协作的高性能代码编辑器','Rust',61234,612],
    ['pytorch/pytorch','支持 GPU 加速的深度学习框架','Python',88112,507],
    ['vitejs/vite','前端开发与构建工具','TypeScript',72310,412],
    ['rust-lang/rust','高性能且注重可靠性的编程语言','Rust',101800,350],
  ];
  const factor = { daily: 1, weekly: 5, monthly: 12 }[period];
  return rows.map(([path, description, language, stars, gain]) =>
    ({ path, description, language, stars, gain: gain * factor }));
}
