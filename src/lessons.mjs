// 基于量规低分反馈的闭环自学习（Reflexion 式经验记忆）
// 模式1 演练收尾 → 提取低分归因 → 关键词归类去噪 → 持久化 .lessons.json
// → 下一场模式1 开始时把高频教训注入译员系统提示词，避免同类错误重复出现。
// 注意：模式3 的低分是用户（学生）水平问题，不进系统教训库。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const LOW_SCORE_PERCENT = 70;   // 低于此百分制分值的句子计入归因
const MIN_COUNT = 2;            // 同类问题累计 ≥2 次才生成教训（去噪：过滤评分噪声）
const MAX_LESSONS = 10;         // 存储上限（按频次保留）
const MAX_INJECT = 6;           // 注入提示词的教训条数上限（防上下文膨胀）
const MAX_EXAMPLES = 3;

function lessonsFile(env) {
  return (env && env.AMI_LESSONS_FILE) || process.env.AMI_LESSONS_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '.lessons.json');
}

// 低分归因关键词归类：具体优先于笼统
export function classifyLesson(comment, revision) {
  const t = `${comment || ''} ${revision || ''}`;
  if (/代替|越界|代医(生|护)|擅自(回答|给|补|下)|医疗建议|角色/.test(t)) return 'overreach';
  if (/增译|添加了|擅自(增|加)|无中生有|不属于原话/.test(t)) return 'addition';
  if (/语言|方言|普通话|粤|混杂|未翻译|复制原文|原样/.test(t)) return 'direction';
  if (/漏译|遗漏|未(传达|提及|译出)|缺少|丢/.test(t)) return 'omission';
  if (/术语|通俗|专业词|生僻/.test(t)) return 'terminology';
  if (/人称|第三人称|the doctor says/i.test(t)) return 'person';
  if (/语气|生硬|安抚|共情|焦虑|情感/.test(t)) return 'tone';
  if (/过长|冗长|重复|啰嗦/.test(t)) return 'length';
  return 'generic';
}

// 每类教训对应的生成约束措辞（带平衡语，防止过度补偿：如防漏译时强调不增译）
const LESSON_ADVICE = {
  omission: '逐句对照原话核对信息点，在不增译的前提下确保症状、部位、剂量、时间等关键信息完整传达，不遗漏关键内容。',
  addition: '严禁添加原话没有的信息、解释或评论，译文信息量与原话保持一致。',
  overreach: '严守译员角色边界：不代替医生作答、不添加医疗建议或判断，医疗决定由医生本人做出。',
  terminology: '术语处理随对象调整：译给患者时用通俗说法（可附简短说明），译给医生时保留专业精确。',
  person: '始终以第一人称翻译，不出现"医生说/患者说"式转述。',
  tone: '如实传递说话者的语气与情感强度：安抚不夸大，警告不弱化。',
  direction: '严格按翻译方向输出目标语言，语言混杂或未翻译的内容会被判低分。',
  length: '控制话轮长度：一次只传达一件事，不重复已经说过的内容。',
  generic: '对照原话逐点核对信息保真度与表达自然度，拿不准时优先忠实原文。',
};

function readStore(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw.lessons === 'object' && raw.lessons ? raw.lessons : {};
  } catch {
    return {};
  }
}

function writeStore(file, lessons) {
  try {
    fs.writeFileSync(file, JSON.stringify({lessons, updatedAt: new Date().toISOString()}, null, 2), 'utf8');
  } catch { /* 存储失败不影响演练主流程 */ }
}

// 演练收尾：提取本场低分归因并累计入库
export function recordLessons(env, state) {
  if (env.LESSONS_LEARN === '0') return {recorded: 0};
  const scores = (state && state.scores) || [];
  const file = lessonsFile(env);
  const lessons = readStore(file);
  let recorded = 0;
  for (const s of scores) {
    const percent = s.percent ?? (s.perfect ? Math.round(s.total / s.perfect * 100) : 100);
    if (percent >= LOW_SCORE_PERCENT) continue;
    const text = `${s.comment || ''} ${s.revision || ''}`.trim();
    if (!text) continue;
    const key = classifyLesson(s.comment, s.revision);
    const entry = lessons[key] || {count: 0, lastAt: '', examples: []};
    entry.count += 1;
    entry.lastAt = new Date().toISOString();
    entry.examples = [text.slice(0, 120), ...entry.examples].slice(0, MAX_EXAMPLES);
    lessons[key] = entry;
    recorded += 1;
  }
  // 上限：按频次保留最突出的 MAX_LESSONS 类
  const kept = Object.entries(lessons)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, MAX_LESSONS);
  writeStore(file, Object.fromEntries(kept));
  return {recorded};
}

// 下一场演练开始前：构建注入译员提示词的教训块（空/关闭/不足 MIN_COUNT 均返回空串）
export function lessonsPromptBlock(env) {
  if (env.LESSONS_LEARN === '0') return '';
  const lessons = readStore(lessonsFile(env));
  const top = Object.entries(lessons)
    .filter(([, e]) => e.count >= MIN_COUNT)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, MAX_INJECT);
  if (!top.length) return '';
  const lines = top.map(([key]) => `· ${LESSON_ADVICE[key] || LESSON_ADVICE.generic}`);
  return `\n历史扣分教训（来自过往演练的量规低分归因——生成时注意避免同类问题；但不得因此偏离本句原话内容，增删信息以原话为准）：\n${lines.join('\n')}`;
}
