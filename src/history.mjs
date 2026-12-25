// 本地演练历史：直接读取 output 中已有存档，不额外复制患者对话
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {err} from './llm.mjs';

const DEFAULT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'output');
const FILE_RE = /^[a-z0-9][a-z0-9_.-]*\.json$/i;

function historyDir(dir) {
  return dir || process.env.HISTORY_DIR || DEFAULT_DIR;
}

function validId(id) {
  const name = String(id || '');
  if (!FILE_RE.test(name) || name.includes('..') || name.length > 160) throw err('无效的存档编号。', 400);
  return name;
}

export function listHistory(dir, {limit = 500, ownerId = ''} = {}) {
  const root = historyDir(dir);
  let files;
  try { files = fs.readdirSync(root); } catch { return []; }
  return files.filter(name => FILE_RE.test(name) && !name.startsWith('.')).map(name => {
    try {
      const file = path.join(root, name);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!record?.settings || !Array.isArray(record.log)) return null;
      if (!ownerId || record.ownerId !== ownerId) return null;
      return {
        id: name,
        saved: name,
        finishedAt: fs.statSync(file).mtime.toISOString(),
        scenario: record.settings.scenario || '',
        mode: record.settings.mode || record.kind || '',
        patientName: record.patientInfo?.name || '未知患者',
        disease: record.patientInfo?.disease_info?.disease_type || record.settings.params?.disease || '',
        department: record.doctor?.specialization || '',
        rounds: record.rounds ?? record.log.length,
        overall: record.report?.overall ?? null,
        hasMedicalRecord: !!record.medicalRecord,
      };
    } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.finishedAt.localeCompare(a.finishedAt)).slice(0, limit);
}

export function listHistoryPage(dir, {page = 1, pageSize = 10, ownerId = ''} = {}) {
  const all = listHistory(dir, {limit: 500, ownerId});
  const total = all.length;
  const size = Math.max(1, Math.min(100, Number(pageSize) || 10));
  const totalPages = Math.max(1, Math.ceil(total / size));
  const curPage = Math.max(1, Math.min(totalPages, Number(page) || 1));
  const start = (curPage - 1) * size;
  return {
    items: all.slice(start, start + size),
    total,
    page: curPage,
    pageSize: size,
    totalPages,
  };
}

export async function readHistory(id, dir, ownerId = '') {
  const name = validId(id);
  const root = path.resolve(historyDir(dir));
  const file = path.resolve(root, name);
  if (path.dirname(file) !== root) throw err('无效的存档编号。', 400);
  let record;
  try { record = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch { throw err('历史存档不存在或无法读取。', 404); }
  if (!record?.settings || !Array.isArray(record.log)) throw err('历史存档格式无效。', 404);
  if (!ownerId || record.ownerId !== ownerId) throw err('历史存档不存在或无法读取。', 404);
  return record;
}
