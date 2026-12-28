// AMI 演练台前端：模式1（SSE 自动演练）+ 模式3（逐句扮演译员）+ 量规编辑
'use strict';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const state = {
  config: null,
  mode: 'auto',
  persona: 'professional',
  sessionId: null,
  pending: null,      // {original, round} 等待用户翻译的原话
  drillLangs: null,   // {doctorLanguage, patientLanguage}
  drillScoring: 'ai',
  aiTotals: [],       // 每句 AI 综合得分（百分制，与 pairs 按序对应）
  lastPairs: null,
  running: false,
  rubricPersona: 'professional',
  rubricDraft: null,  // {levelAnchors[], professional:{personaNote,dims}, dual:{...}}
  transcript: [],     // {role, dir, text} 三种模式共用的演练记录快照，供 AI 答疑上下文
  askTarget: null,    // {role, dir, text, translated, tag} 气泡 ❓ 定位的针对句
  askBusy: false,
  customPrompts: {},  // 用户编辑的系统提示词模板（带【】占位符）
  promptDefaults: null, // 当前场景+译员类型的默认提示词，用于恢复默认
  copilotRole: 'interpreter', // Copilot 视角：interpreter | doctor
  copilotTerms: [],   // Copilot 已弹出术语（去重保序）
  copilotVisuals: [], // Copilot 本次现场已唤起配图
  visualAids: [],     // 当前对话三方共享教材配图/3D 模型列表（去重保序）
  visualCatalog: [],  // 全库教材配图缓存（首次打开共享图鉴时拉取）
  visual3dModels: [], // 3D 交互式人体器官模型缓存（NIH HuBMAP GLB）
  visualModalMode: 'session', // 'session'（本场唤起）| 'catalog'（全库浏览）| 'models3d'（3D 器官模型）
  visualModalCat: '', // 全库分类筛选：'' | anatomy | imaging | exam | pathology | procedure
  visualModalIdx: 0,  // 大图共享灯箱当前索引
  askMode: 'qa',      // 右栏 AI 助手模式：qa（演练答疑）| assess（患者隐私预评估）
  ttsProfile: {patientGender: '', patientCountry: ''}, // 当前演练锁定的真实患者性别与国籍（防止随机人设音色/口音错乱）
  medicalRecord: null, // 演练结束后由问诊对话抽取的教学门诊病历
};

function ensureHistoryOwnerCookie() {
  const current = document.cookie.split(';').map(v => v.trim()).find(v => v.startsWith('ami_owner='));
  if (current && /^ami_owner=[A-Za-z0-9_-]{6,80}$/.test(current)) return;
  const random = globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  const id = `u${random.replaceAll('-', '')}`;
  document.cookie = `ami_owner=${id}; Path=/; Max-Age=31536000; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
}

// ─── 初始化 ───
async function init() {
  ensureHistoryOwnerCookie();
  const cfg = await fetch('/api/config').then(r => r.json());
  state.config = cfg;
  $('#modelBadge').textContent = '模型：' + (cfg.dryRun ? '干跑' : (cfg.model || '未配置'));
  $('#dryBadge').hidden = !cfg.dryRun;
  const p = cfg.paramOptions;

  // 场景
  const sc = $('#scenario');
  for (const s of cfg.scenarios) {
    const opt = document.createElement('option');
    opt.value = s.id; opt.textContent = s.name + (s.implemented ? '' : '（待实装）');
    opt.disabled = !s.implemented;
    sc.appendChild(opt);
  }
  sc.onchange = () => {
    const cur = cfg.scenarios.find(x => x.id === sc.value);
    $('#scenarioDesc').textContent = cur?.description || '';
    applyRoleUI(cur);
    reloadPromptsIfActive();
  };
  sc.onchange();

  // 下拉池
  $('#department').innerHTML = p.departments.map(d => `<option>${d}</option>`).join('');
  $('#doctorLanguage').innerHTML = p.doctorLanguages.map(d => `<option>${d}</option>`).join('');
  // 医生风格与附加标签（人物设定文档）：风格带行为说明 tooltip，标签默认"不指定"
  $('#doctorStyle').innerHTML = '<option value="">不指定（默认问诊风格）</option>' +
    (p.doctorStyles || []).map(s => `<option value="${s.label}" title="${s.behavior}">${s.label}</option>`).join('');
  for (const tag of p.doctorTags || []) {
    const sel = $('#tag' + tag.key.slice(3)); // tagRate → #tagRate
    if (sel) sel.innerHTML = '<option value="">不指定</option>' + tag.options.map(o => `<option>${o}</option>`).join('');
  }
  $('#country').innerHTML = p.countries.map(c => `<option>${c.name}</option>`).join('');
  $('#language').innerHTML = p.languages.map(l => `<option>${l}</option>`).join('');
  $('#gender').innerHTML = p.genders.map(g => `<option>${g}</option>`).join('');
  $('#personality').innerHTML = p.personalities.map(g => `<option>${g}</option>`).join('');
  $('#literacy').innerHTML = p.healthLiteracies.map(g => `<option>${g}</option>`).join('');
  $('#religion').innerHTML = p.religions.map(g => `<option>${g}</option>`).join('');
  $('#diet').innerHTML = p.diets.map(g => `<option>${g}</option>`).join('');
  $('#tabooList').innerHTML = p.taboos.map(g => `<option value="${g}">`).join('');
  $('#diseaseList').innerHTML = p.diseaseExamples.map(d => `<option value="${d}">`).join('');

  // 国家 → 语言联动
  $('#country').onchange = () => {
    const c = p.countries.find(x => x.name === $('#country').value);
    if (c && p.languages.includes(c.language)) $('#language').value = c.language;
  };

  // 疾病 → 推荐科室联动：两级匹配——本地字典精确命中（快、零成本）→ 未收录时 AI 兜底。
  // input 只做本地匹配（避免逐字调 LLM）；change（失焦/回车/选中候选）才触发 AI 匹配。
  let deptReqSeq = 0; // 防竞态：连续输入时只采纳最后一次请求的结果
  const syncDepartment = (notifyMissing, silent = false) => {
    const disease = $('#disease').value.trim();
    if (!disease) return;
    const dept = p.diseaseDepartments?.[disease];
    if (dept) {
      if ($('#department').value !== dept) {
        $('#department').value = dept;
        if (!silent) setStatus('已按疾病「' + disease + '」推荐科室：' + dept + '（可手动调整）');
      }
      clearAlert();
      return;
    }
    if (!notifyMissing) return; // input 阶段未命中：静默等 change 再走 AI 匹配
    const token = ++deptReqSeq;
    setStatus('正在通过 AI 匹配疾病「' + disease + '」的科室…');
    fetch('/api/dept?disease=' + encodeURIComponent(disease))
      .then(r => r.json())
      .then(data => {
        if (token !== deptReqSeq) return; // 已被更新的输入取代，丢弃过期结果
        if (data.department) {
          $('#department').value = data.department;
          setStatus('已通过 AI 匹配疾病「' + disease + '」的科室：' + data.department + '（可手动调整）');
          clearAlert();
        } else {
          const msg = '疾病「' + disease + '」暂无法匹配合适的科室，请手动选择「医生设定」里的科室。';
          setStatus(msg);
          showAlert(msg, 'warn');
        }
      })
      .catch(() => {
        if (token !== deptReqSeq) return;
        const msg = '科室匹配服务暂时不可用，请手动选择科室。';
        setStatus(msg);
        showAlert(msg, 'warn');
      });
  };
  // input 只做本地字典切换；change（失焦/回车/选中候选）才触发 AI 兜底匹配
  $('#disease').addEventListener('input', () => syncDepartment(false));
  $('#disease').addEventListener('change', () => syncDepartment(true));
  // 初始渲染也同步一次：默认疾病「肾结石」→ 泌尿外科，不再停在科室表第一项（静默，不弹提示）
  syncDepartment(false, true);

  // 标准病人预设：一键填充患者参数
  $('#presetSelect').innerHTML = '<option value="">— 选择后自动填充以下参数 —</option>' +
    p.presets.map((x, i) => `<option value="${i}">${x.label}</option>`).join('');
  $('#presetSelect').onchange = () => {
    const x = p.presets[Number($('#presetSelect').value)];
    if (!x) return;
    $('#disease').value = x.disease;
    if (x.department) $('#department').value = x.department;
    $('#country').value = x.country;
    $('#language').value = x.language;
    $('#gender').value = x.gender;
    if (x.name) $('#pname').value = x.name;
    $('#page').value = x.age;
    $('#personality').value = x.personality;
    $('#literacy').value = x.healthLiteracy;
    $('#religion').value = x.religion;
    $('#diet').value = x.diet;
    $('#taboos').value = x.taboos;
    $('#symptoms').value = x.symptoms;
    $('#history').value = x.history;
    $('#companion').value = x.companion || ''; // 无陪同者的预设清空陈值
    // 预设带医生风格时同步（SP 预设暂无此字段，仅情境预设可扩展）
    setStatus('已载入预设：' + x.label + (x.companion ? '（含陪同者）' : ''));
  };

  $('#randomBtn').onclick = randomPatient;

  // 全神经语音试听按钮（已移除浏览器 speechSynthesis 机械链路）
  $('#testZh').onclick = () => { unlockAudio(); speak('您好，我是今天接诊的张医生，请问您昨晚的疼痛有没有伴随发烧或血尿？', '中文', 'doctor', '男', '中国'); };
  $('#testEnUk').onclick = () => { unlockAudio(); speak('Good morning, doctor. I have been rather worried about this persistent ache in my chest since Tuesday.', '英文', 'patient', '男', '英国'); };
  $('#testEnUs').onclick = () => { unlockAudio(); speak('Good morning, doctor. I have been feeling pretty worried about this dull ache in my lower back since yesterday.', '英文', 'patient', '女', '美国'); };
  const syncPersonaHeader = () => {
    const pName = cfg.interpreterTypes.find(t => t.id === state.persona)?.name || '职业医疗口译员';
    const iName = ($('#interpreterName')?.value || '').trim() || 'Claire';
    $('#personaLabel').textContent = `${iName} · ${pName}`;
  };
  const interpNameInput = $('#interpreterName');
  if (interpNameInput) {
    try {
      const savedName = localStorage.getItem('ami_interpreter_name_v1') || '';
      if (savedName) interpNameInput.value = savedName;
    } catch { /* ignore */ }
    interpNameInput.addEventListener('input', () => {
      try { localStorage.setItem('ami_interpreter_name_v1', interpNameInput.value.trim()); } catch { /* ignore */ }
      syncPersonaHeader();
    });
  }
  syncPersonaHeader();

  $('#personaSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('.segBtn');
    if (!btn) return;
    document.querySelectorAll('#personaSeg .segBtn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.persona = btn.dataset.persona;
    syncPersonaHeader();
    reloadPromptsIfActive();
  });
  document.querySelectorAll('.modeTab').forEach(tab => {
    tab.onclick = () => {
      if (tab.disabled) return;
      document.querySelectorAll('.modeTab').forEach(b => b.classList.remove('active'));
      tab.classList.add('active');
      state.mode = tab.dataset.mode;
      $('#roundsField').style.display = state.mode === 'auto' ? '' : 'none';
      $('#scoringField').style.display = state.mode === 'drill' ? '' : 'none';
      if ($('#interpreterNameField')) {
        $('#interpreterNameField').style.display = (state.mode === 'auto' || state.mode === 'drill') ? '' : 'none';
      }
      // 剧本研练 / 现场辅助 Copilot 模式：隐藏常规对话流与开始按钮
      const isSpecial = state.mode === 'library' || state.mode === 'copilot' || state.mode === 'history';
      setChatFlow(!isSpecial);
      $('#libraryView').hidden = state.mode !== 'library';
      $('#copilotView').hidden = state.mode !== 'copilot';
      $('#historyView').hidden = state.mode !== 'history';
      $('#startBtn').hidden = isSpecial;
      if (state.mode === 'library') { loadScriptList(); return; }
      if (state.mode === 'copilot') { refreshCopilotBrief(); return; }
      if (state.mode === 'history') { resetStage(); stopSpeakAll(); loadHistory(); return; }
      resetStage();
    };
  });
  // Copilot 现场辅助事件
  document.querySelectorAll('#copilotRoleSeg .segBtn').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('#copilotRoleSeg .segBtn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.copilotRole = btn.dataset.crole;
      $('#copilotRoleHint').textContent = state.copilotRole === 'doctor'
        ? '医生视角：患者口语含义 + 医生外语问诊表达'
        : '译员视角：中英对照 + 专业/通俗双解释';
      renderCopilotTerms();
    };
  });
  $('#copilotBriefBtn').onclick = () => refreshCopilotBrief();
  $('#historyRefresh').onclick = () => { speakQueueGen++; stopSpeakAll(); loadHistory(1); };
  $('#historyBack').onclick = () => { speakQueueGen++; stopSpeakAll(); loadHistory(state.historyPage || 1); };
  if ($('#historyPrev')) $('#historyPrev').onclick = () => {
    if ((state.historyPage || 1) > 1) loadHistory((state.historyPage || 1) - 1);
  };
  if ($('#historyNext')) $('#historyNext').onclick = () => {
    if ((state.historyPage || 1) < (state.historyTotalPages || 1)) loadHistory((state.historyPage || 1) + 1);
  };
  $('#copilotScanBtn').onclick = () => scanCopilotSubtitle();
  $('#copilotMicBtn').onclick = () => toggleCopilotMic();
  $('#copilotSubInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); scanCopilotSubtitle(); }
  });
  const termSearchInput = $('#copilotTermSearchInput');
  const termSearchBtn = $('#copilotTermSearchBtn');
  if (termSearchInput) {
    termSearchInput.addEventListener('input', () => scheduleCopilotSearch());
    termSearchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); searchCopilotGlossary(); }
      else if (e.key === 'Escape') { $('#copilotTermSearchResults').hidden = true; }
    });
  }
  if (termSearchBtn) termSearchBtn.onclick = () => searchCopilotGlossary();
  $('#copilotClearBtn').onclick = () => {
    state.copilotTerms = [];
    state.copilotVisuals = [];
    $('#copilotSubList').innerHTML = '<p class="empty">等待现场字幕输入…（点击「🎤 开始离线监听」或直接输入字幕；识别偏差时可点每句右侧「✏️ 修正」）</p>';
    $('#copilotTermList').innerHTML = '<p class="empty">听到医学术语时将自动弹出中英对照与解释（已内置 22,800+ 离线双语医学词条）。</p>';
    if (termSearchInput) termSearchInput.value = '';
    const srBox = $('#copilotTermSearchResults');
    if (srBox) { srBox.hidden = true; srBox.innerHTML = ''; }
    renderCopilotVisuals();
  };
  // 三方共享临床图鉴视图与大图灯箱事件绑定
  $('#visualBrowseBtn').onclick = () => openVisualModal(0, true);
  $('#copilotVisualBrowseBtn').onclick = () => openVisualModal(0, true);
  $('#vaSearchOpenBtn').onclick = () => openVisualModal(0, true);
  $('#vaHideBtn').onclick = () => { $('#visualAidDock').hidden = true; };
  $('#vmCloseBtn').onclick = () => closeVisualModal();
  $('#visualModal').addEventListener('click', e => { if (e.target.id === 'visualModal') closeVisualModal(); });
  $('#vmPrevBtn').onclick = () => stepVisualModal(-1);
  $('#vmNextBtn').onclick = () => stepVisualModal(1);
  $('#vmSearchBtn').onclick = () => searchVisualLibrary();
  $('#vmSearchInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); searchVisualLibrary(); } });
  document.querySelectorAll('#vmModeSeg .segBtn').forEach(btn => {
    btn.onclick = async () => {
      state.visualModalMode = btn.dataset.vmmode;
      state.visualModalIdx = 0;
      if (state.visualModalMode === 'catalog') await ensureVisualCatalog();
      else if (state.visualModalMode === 'models3d') await ensure3dModels();
      renderVisualModal();
    };
  });
  const vm3dRotateBtn = $('#vm3dRotateBtn');
  if (vm3dRotateBtn) {
    vm3dRotateBtn.onclick = () => {
      const viewer = $('#vm3dViewer');
      if (!viewer) return;
      if (viewer.hasAttribute('auto-rotate')) {
        viewer.removeAttribute('auto-rotate');
        vm3dRotateBtn.textContent = '↻ 自动旋转：关';
      } else {
        viewer.setAttribute('auto-rotate', '');
        vm3dRotateBtn.textContent = '↻ 自动旋转：开';
      }
    };
  }
  const vm3dResetBtn = $('#vm3dResetBtn');
  if (vm3dResetBtn) {
    vm3dResetBtn.onclick = () => {
      const viewer = $('#vm3dViewer');
      if (!viewer) return;
      viewer.cameraOrbit = 'auto auto auto';
      viewer.cameraTarget = 'auto auto auto';
      viewer.fieldOfView = 'auto';
      if (typeof viewer.jumpCameraToGoal === 'function') viewer.jumpCameraToGoal();
    };
  }
  document.querySelectorAll('#vmCatPills .vmCatBtn').forEach(btn => {
    btn.onclick = async () => {
      state.visualModalCat = btn.dataset.vmcat || '';
      state.visualModalMode = 'catalog';
      state.visualModalIdx = 0;
      await ensureVisualCatalog();
      renderVisualModal();
    };
  });
  document.addEventListener('keydown', e => {
    if ($('#visualModal').hidden) return;
    if (e.key === 'Escape') closeVisualModal();
    else if (e.key === 'ArrowLeft') stepVisualModal(-1);
    else if (e.key === 'ArrowRight') stepVisualModal(1);
  });
  // 左侧患者/科室参数变更时，若当前在 Copilot 模式则同步刷新诊前提示卡
  ['#department', '#religion', '#diet', '#taboos', '#gender', '#age'].forEach(sel => {
    const el = $(sel);
    if (el) el.addEventListener('change', () => { if (state.mode === 'copilot') refreshCopilotBrief(); });
  });
  // 右栏 AI 助手模式切换（演练答疑 vs 隐私保护患者预评估）
  document.querySelectorAll('#askModeSeg .segBtn').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('#askModeSeg .segBtn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.askMode = btn.dataset.askmode;
      if (state.askMode === 'assess') {
        $('#askDesc').textContent = '自由输入患者背景或现场情况。原始文本与姓名/化验数值在本地立即丢弃，仅向云端发送公开白名单匿名标签，返回高风险与跨文化提醒。';
        $('#askInput').placeholder = '例如：中老年穆斯林男性，斋月期间，平时喝西柚汁，长期吃降压药，明天可能要做增强CT…';
        $('#askSend').textContent = '🔒 脱敏预评估';
        if ($('#askOnlineWrap')) $('#askOnlineWrap').hidden = true;
      } else {
        $('#askDesc').textContent = '就演练内容随时提问（如"这句为什么这样翻译"）。回答联动本地 MSD 诊疗手册、人卫教材与伦理库，并可按需联网检索 Europe PMC / PubMed 最新英文临床指南与论文（命中自动增量沉淀入本地库）。';
        $('#askInput').placeholder = '例如：为什么「怎么称呼」不能译成 What is your problem？';
        $('#askSend').textContent = '提问';
        if ($('#askOnlineWrap')) $('#askOnlineWrap').hidden = false;
      }
    };
  });
  // 剧本库事件
  $('#libRefresh').onclick = () => loadScriptList();
  $('#libBack').onclick = () => { $('#libDetail').hidden = true; $('#libDetail').innerHTML = ''; $('#libList').hidden = false; };
  $('#libDraw').onclick = () => drawAndOpen();
  $('#libScope').onchange = () => loadScriptList();
  $('#submitBtn').onclick = submitTranslation;
  $('#askSend').onclick = sendAsk;
  $('#askClear').onclick = () => {
    $('#askLog').innerHTML = '<p class="empty">还没有提问。可直接输入，或点击对话气泡上的 ❓ 针对某一句提问。</p>';
    state.askTarget = null;
  };
  $('#speechBtn').onclick = () => speechInput('#speechBtn', '#translationInput');
  $('#speechBtnM2').onclick = () => speechInput('#speechBtnM2', '#utteranceInput');
  $('#hintBtn').onclick = askHint;
  $('#submitBtnM2').onclick = submitM2;
  $('#hintBtnM2').onclick = askHintM2;
  $('#finishBtnM2').onclick = finishM2;

  // 右栏标签页
  document.querySelectorAll('.pTab').forEach(tab => {
    tab.onclick = () => {
      document.querySelectorAll('.pTab').forEach(b => b.classList.remove('active'));
      tab.classList.add('active');
      $('#scoresView').hidden = tab.dataset.ptab !== 'scores';
      $('#askView').hidden = tab.dataset.ptab !== 'ask';
      $('#rubricView').hidden = tab.dataset.ptab !== 'rubric';
      $('#promptsView').hidden = tab.dataset.ptab !== 'prompts';
      if (tab.dataset.ptab === 'rubric') loadRubric();
      if (tab.dataset.ptab === 'prompts') loadPrompts();
    };
  });
  $('#rubricPersonaSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('.segBtn');
    if (!btn) return;
    document.querySelectorAll('#rubricPersonaSeg .segBtn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.rubricPersona = btn.dataset.rpersona;
    renderRubric();
  });
  $('#addDim').onclick = () => {
    state.rubricDraft[state.rubricPersona].dims.push({key: '', group: '通用', label: '', focus: ''});
    renderDims();
  };
  $('#saveRubric').onclick = saveRubric;
  $('#lockRubric').onclick = async () => {
    const locked = state.rubricDraft?.locked;
    const next = !locked;
    if (next && !confirm('锁定后学生与访客将无法修改量规，确定锁定最终版吗？')) return;
    const resp = await fetch('/api/rubric/lock', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({locked: next}),
    });
    const data = await resp.json();
    if (!resp.ok) { rubricStatus('操作失败：' + (data.error || resp.status)); return; }
    state.rubricDraft = await fetch('/api/rubric').then(r => r.json());
    renderRubric();
    rubricStatus(next ? '已锁定最终版，保存与恢复默认均不可用。' : '已解锁，可继续编辑量规。');
  };
  $('#resetRubric').onclick = async () => {
    if (!confirm('恢复默认量规？当前编辑将丢失。')) return;
    await fetch('/api/rubric/reset', {method: 'POST'});
    await loadRubric();
    rubricStatus('已恢复默认。');
  };

  // 量规后台化：RUBRIC_PUBLIC=0 时隐藏量规编辑页与提示词页，不预载量规
  const rubricTab = document.querySelector('.pTab[data-ptab="rubric"]');
  if (rubricTab) rubricTab.hidden = !cfg.rubricPublic;
  const promptsTab = document.querySelector('.pTab[data-ptab="prompts"]');
  if (promptsTab) promptsTab.hidden = !cfg.rubricPublic;
  if (cfg.rubricPublic) {
    await loadRubric(); // 预加载，供 personaNote 展示
    showPersonaNote();
  } else {
    document.querySelectorAll('#rubricPersonaSeg .segBtn').forEach(b => b.disabled = true);
    $('#addDim').disabled = $('#saveRubric').disabled = $('#resetRubric').disabled = true;
  }

  // 视口尺寸变化时重判历史淡出遮罩是否需要启用
  window.addEventListener('resize', updateChatMask);

  // 自动播放开关（localStorage 记忆，默认手动模式）
  state.autoSpeak = localStorage.getItem('ami_autospeak') === '1';
  const asBtn = $('#autoSpeakBtn');
  const renderAutoSpeak = () => {
    asBtn.textContent = state.autoSpeak ? '🔊 自动播放：开' : '🔊 自动播放：关';
    asBtn.classList.toggle('on', state.autoSpeak);
  };
  renderAutoSpeak();
  asBtn.onclick = () => {
    state.autoSpeak = !state.autoSpeak;
    localStorage.setItem('ami_autospeak', state.autoSpeak ? '1' : '0');
    if (state.autoSpeak) unlockAudio();
    if (!state.autoSpeak) { speakQueueGen++; stopSpeakAll(); } // 关闭即停止当前朗读并清空预取队列
    renderAutoSpeak();
  };

  // 自定义系统提示词：默认关闭；开启后可编辑，恢复默认回到原文
  const toggle = $('#customPromptToggle');
  toggle.onchange = () => {
    if (toggle.checked) {
      // 开启时先保存当前编辑内容（若有），再渲染为可编辑
      renderPromptEditor();
      showAlert('自定义提示词仅对本次演练生效。修改【】占位符可能丢失关键信息，启动前会提示。', 'warn');
    } else {
      renderPromptEditor();
    }
  };
  $('#restorePrompts').onclick = () => {
    state.customPrompts = {};
    renderPromptEditor();
    setStatus('已恢复默认系统提示词。');
  };
}

function showPersonaNote() {
  const rub = state.rubricDraft;
  if (!rub) return;
  const persona = rub[state.persona];
  $('#personaNote').innerHTML = persona.personaNote.map(s => '· ' + s).join('<br>') +
    `<br>共 ${persona.dims.length} 个评估维度（每维 1-5 分）。综合得分按 100 分制折算：<b>维度场均分 ÷ 5 × 100</b>`;
}

function reloadPromptsIfActive() {
  const tab = document.querySelector('.pTab[data-ptab="prompts"]');
  if (tab && !tab.hidden && tab.classList.contains('active')) loadPrompts();
}

// 提示词只读展示：按当前场景+译员类型拉取各智能体实际运行的系统提示词
async function loadPrompts() {
  try {
    const qs = new URLSearchParams({
      scenario: $('#scenario').value,
      interpreterType: state.persona,
    });
    const resp = await fetch('/api/prompts?' + qs);
    const data = await resp.json();
    if (!resp.ok) { $('#promptBody').innerHTML = '<p class="empty">' + (data.error || resp.status) + '</p>'; return; }
    state.promptDefaults = data;
    renderPromptEditor();
  } catch (e) {
    $('#promptBody').innerHTML = '<p class="empty">加载失败：' + e.message + '</p>';
  }
}

const PROMPT_SECTIONS = [
  ['doctorSystem', '医生/前台 · 系统提示词（含终止条件）'],
  ['patientSystem', '患者 · 系统提示词'],
  ['interpreterSystem', '译员 · 系统提示词'],
  ['judgeSystem', '评判员 · 系统提示词（评分量规）'],
  ['managerSystem', '管理者 · 系统提示词（终止判定）'],
];

function renderPromptEditor() {
  const data = state.promptDefaults;
  if (!data) return;
  const custom = $('#customPromptToggle').checked;
  $('#customPromptBar').hidden = !custom;
  $('#promptBody').innerHTML =
    `<p class="desc">场景：${data.scenarioName} · 译员类型：${data.interpreterType}</p>` +
    PROMPT_SECTIONS.map(([key, title]) => {
      const text = custom && state.customPrompts[key] != null ? state.customPrompts[key] : data[key];
      return `<div class="promptSec"><h4>${title}</h4>` +
        (custom
          ? `<textarea class="promptEdit" data-key="${key}" rows="10">${text}</textarea>`
          : `<pre>${text}</pre>`) +
        `</div>`;
    }).join('');
  if (custom) {
    document.querySelectorAll('.promptEdit').forEach(el => {
      el.oninput = () => { state.customPrompts[el.dataset.key] = el.value; };
    });
  }
}

function collectCustomPrompts() {
  if (!$('#customPromptToggle')?.checked) return null;
  const out = {};
  for (const [key] of PROMPT_SECTIONS) {
    const v = state.customPrompts[key];
    if (typeof v === 'string' && v.trim()) out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

// ─── 患者随机生成 ───
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function randomPatient() {
  const p = state.config.paramOptions;
  const country = pick(p.countries);
  $('#country').value = country.name;
  $('#language').value = country.language;
  const gender = pick(p.genders);
  $('#gender').value = gender;
  // 姓名按国家语言组近似：直接留空让后端按国家池取，只有英文国家给出常见名
  $('#pname').value = '';
  $('#page').value = String(20 + Math.floor(Math.random() * 41));
  $('#personality').value = pick(p.personalities);
  $('#literacy').value = pick(p.healthLiteracies);
  $('#religion').value = pick(p.religions);
  $('#diet').value = pick(p.diets);
  $('#taboos').value = Math.random() < 0.5 ? '' : pick(p.taboos);
  $('#symptoms').value = '';
  $('#history').value = '';
  setStatus('已随机生成患者设定（症状/既往症将按疾病由 AI 生成），可手动微调后开始。');
}

function collectParams() {
  return {
    disease: $('#disease').value.trim() || '肾结石',
    country: $('#country').value,
    language: $('#language').value,
    name: $('#pname').value.trim(),
    age: $('#page').value ? Number($('#page').value) : '',
    gender: $('#gender').value,
    personality: $('#personality').value,
    healthLiteracy: $('#literacy').value,
    religion: $('#religion').value,
    diet: $('#diet').value,
    taboos: $('#taboos').value.trim(),
    symptoms: $('#symptoms').value.trim(),
    medicalHistory: $('#history').value.trim(),
    department: $('#department').value,
    doctorLanguage: $('#doctorLanguage').value,
    interpreterName: $('#interpreterName') ? $('#interpreterName').value.trim() : '',
    companion: $('#companion') ? $('#companion').value.trim() : '',
    doctorStyle: $('#doctorStyle') ? $('#doctorStyle').value : '',
    tagRate: $('#tagRate') ? $('#tagRate').value : '',
    tagTone: $('#tagTone') ? $('#tagTone').value : '',
    tagTime: $('#tagTime') ? $('#tagTime').value : '',
    tagInterrupt: $('#tagInterrupt') ? $('#tagInterrupt').value : '',
  };
}

// ─── 通用 UI ───
function clearCols() {
  $('#chatCol').innerHTML = '';
  state.ttsProfile = {patientGender: '', patientCountry: ''};
  speakQueueGen++; // 清场停止自动播放队列与当前朗读
  stopSpeakAll();
  clearAlert();
  // 注意：这里不能动 stopBtn 的可见性——startAuto 等启动函数清场时按钮刚被 startBtn 处理器打开，
  // 在此隐藏会导致"中止演练"按钮全程不可见（由 resetStage/事件处理器统一管理）
  $('#scoreList').innerHTML = '<p class="empty">暂无评分。开始演练后，每句口译都会在此逐维度打分。</p>';
  $('#report').hidden = true;
  $('#refBox').hidden = true;
  $('#refBoxM2').hidden = true;
  $('#inputBoxM2').hidden = true;
  state.visualAids = [];
  if ($('#visualAidDock')) $('#visualAidDock').hidden = true;
  if ($('#visualAidStrip')) $('#visualAidStrip').innerHTML = '';
  updateVisualBrowseBadge();
  state.aiTotals = [];
  state.medicalRecord = null;
  state.lastPairs = null;
  state.sessionId = null;
  const cur = state.config?.scenarios.find(x => x.id === $('#scenario').value);
  applyRoleUI(cur);
  $('#doctorLangLabel').textContent = $('#doctorLanguage').value;
  $('#patientLangLabel').textContent = $('#language').value;
  $('#langPair').textContent = `${$('#doctorLanguage').value} ↔ ${$('#language').value}`;
}

function resetStage() {
  clearCols();
  $('#stopBtn').hidden = true; // 模式切换/重开时隐藏，模式1 开始后由 startBtn 处理器打开
  state.sessionId = null;
  state.pending = null;
  state.transcript = []; // 新演练重置答疑上下文快照
  state.askTarget = null;
  $('#inputBox').hidden = true;
  $('#statusLine').textContent = '';
  $('#startBtn').disabled = false;
}

// 逐字流式输出：总时长 300ms~1.4s 自适应长度；元素被清场移除后自动停止
function typeWriter(el, text) {
  const dur = Math.min(1400, Math.max(300, text.length * 30));
  const step = Math.max(1, Math.ceil(text.length / (dur / 16)));
  let i = 0;
  const timer = setInterval(() => {
    if (!el.isConnected) { clearInterval(timer); return; }
    i = Math.min(text.length, i + step);
    el.textContent = text.slice(0, i);
    $('#chatCol').scrollTop = 1e9;
    if (i >= text.length) clearInterval(timer);
  }, 16);
}

// 历史话轮淡出：仅当内容超出可视区（可滚动）时启用顶部渐隐遮罩，避免首条消息被误淡
function updateChatMask() {
  const el = $('#chatCol');
  el.classList.toggle('fading', el.scrollHeight > el.clientHeight + 120);
}

// 竖排时间线消息：colId 仅用于推断角色（doctorCol/patientCol/interpCol），所有消息按发言顺序流入同一列
const MSG_AVATARS = {doctor: 'av_doctor.svg', patient: 'av_patient.svg', interpreter: 'av_interpreter.svg', receptionist: 'av_receptionist.svg'};
function msgRole(colId) {
  return colId === '#doctorCol' ? 'doctor' : colId === '#patientCol' ? 'patient' : 'interpreter';
}
function bubble(colId, tagText, text, extraClass = '', lang = '', dir = '', roleOverride = '') {
  const role = roleOverride || msgRole(colId);
  // 答疑上下文快照：三种模式的所有演练话轮统一收进来
  state.transcript.push({role, dir, text});
  const div = document.createElement('div');
  // dir：译员消息的翻译方向——to_patient 与医生同侧（左），to_doctor 与患者同侧（右）
  div.className = 'msg ' + role + (extraClass ? ' ' + extraClass : '') + (dir ? ' dir-' + dir : '');
  const img = document.createElement('img');
  img.className = 'avatar';
  img.src = MSG_AVATARS[role];
  img.alt = role;
  const main = document.createElement('div');
  main.className = 'msgMain';
  const tag = document.createElement('span');
  tag.className = 'tag';
  tag.textContent = tagText;
  const body = document.createElement('span');
  main.append(tag, body);
  div.append(img, main);
  // ❓ 针对本句提问：切到 AI 答疑页并带入该句上下文
  const askBtn = document.createElement('button');
  askBtn.className = 'speakBtn askBtn';
  askBtn.textContent = '❓';
  askBtn.title = '就这句向 AI 答疑提问';
  askBtn.onclick = (e) => {
    e.stopPropagation();
    state.askTarget = {role, dir, text, tag: tagText};
    $('#askInput').value = `关于这句（${tagText}）「${text.slice(0, 60)}${text.length > 60 ? '…' : ''}」，为什么要这样处理？`;
    document.querySelector('.pTab[data-ptab="ask"]').click();
    $('#askInput').focus();
  };
  main.appendChild(askBtn);
  const snapGender = role === 'patient' ? resolvePatientGenderForTts() : '';
  const snapCountry = role === 'patient' ? resolvePatientCountryForTts() : '';
  if (lang) {
    const btn = document.createElement('button');
    btn.className = 'speakBtn';
    btn.textContent = '🔊';
    btn.title = '朗读本条';
    btn.onclick = (e) => {
      e.stopPropagation();
      unlockAudio();
      speakQueueGen++; // 手动播放打断自动播放队列
      stopSpeakAll();
      speak(text, lang, role, snapGender, snapCountry);
    };
    main.appendChild(btn);
  }
  $('#chatCol').appendChild(div);
  $('#chatCol').scrollTop = 1e9;
  typeWriter(body, text);
  updateChatMask();
  if (lang && state.autoSpeak && shouldAutoRead(role)) enqueueSpeak(text, lang, role, snapGender, snapCountry);
  return div;
}

// ─── 全神经语音播放管线（服务端流式合成 + 前端并行预取队列，彻底移除浏览器 speechSynthesis 机械链路）───
function resolvePatientGenderForTts() {
  if (state.ttsProfile?.patientGender) return state.ttsProfile.patientGender;
  const v = ($('#gender')?.value || '').trim();
  return (v === '男' || v === '女') ? v : '';
}

function resolvePatientCountryForTts() {
  if (state.ttsProfile?.patientCountry) return state.ttsProfile.patientCountry;
  const v = ($('#country')?.value || '').trim();
  return (v && v !== '随机') ? v : '';
}

function lockTtsProfileFromPatient(info) {
  if (!info) return;
  state.ttsProfile = {
    patientGender: info.gender || state.ttsProfile?.patientGender || '',
    patientCountry: info.country || state.ttsProfile?.patientCountry || '',
  };
}

// 在用户点击“开始演练/试听”时解锁浏览器音频自动播放权限，防止首句等待 LLM 后被拦截
let audioUnlocked = false;
function unlockAudio() {
  if (audioUnlocked) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) {
      const ctx = new Ctx();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
      setTimeout(() => { try { ctx.close(); } catch {} }, 200);
    }
    audioUnlocked = true;
  } catch { /* ignore */ }
}

let speakToken = 0, speakAudio = null, speakAudioUrl = '', speakAbort = null;
let cancelSpeakPlayback = null;
let speakQueueGen = 0; // 自动播放代数；手动播放/清场/关闭开关时递增，立即作废所有挂起与预取任务
const ttsPendingQueue = []; // 待播队列：{gen, manual, text, lang, role, gender, country, abort, fetchPromise, resolvedUrl, fetchErr, seq}
let ttsPrefetchActive = 0;
let ttsLoopRunning = false;
let ttsActiveItem = null;
let ttsQueueHooks = null; // 可选 UI 回调：{gen, onPlay(item), onFinish()}
function setTtsQueueHooks(hooks) {
  ttsQueueHooks = hooks ? {...hooks, gen: speakQueueGen} : null;
}
const MAX_TTS_PREFETCH = 2; // 仅前瞻预取紧邻的下一～两句，既消除句间等待又严防全场 20+ 句瞬时打爆限流
const TTS_RETRY_DELAYS = [450, 1200]; // 单句瞬时限流/波动时在播放点就地退避重试，严禁静默漏播

function revokeSpeakUrl(url) {
  if (!url) return;
  try { URL.revokeObjectURL(url); } catch {}
}

function waitTtsBackoff(ms, gen, signal) {
  return new Promise(resolve => {
    if (gen !== speakQueueGen || signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

// 停止当前所有朗读并清理预取队列
function stopSpeakAll() {
  const prevHooks = ttsQueueHooks;
  ttsQueueHooks = null;
  if (speakAbort) { try { speakAbort.abort(); } catch {} speakAbort = null; }
  if (ttsActiveItem?.abort) { try { ttsActiveItem.abort.abort(); } catch {} }
  ttsActiveItem = null;
  if (cancelSpeakPlayback) cancelSpeakPlayback();
  if (speakAudio) {
    try { speakAudio.onended = null; speakAudio.onerror = null; speakAudio.pause(); } catch {}
    speakAudio = null;
  }
  revokeSpeakUrl(speakAudioUrl);
  speakAudioUrl = '';
  while (ttsPendingQueue.length) {
    const item = ttsPendingQueue.shift();
    if (item.abort) { try { item.abort.abort(); } catch {} }
    if (item.resolvedUrl) revokeSpeakUrl(item.resolvedUrl);
  }
  if (prevHooks?.onFinish) prevHooks.onFinish();
}

async function fetchTtsAudioUrl({text, lang, role, gender, country}, signal) {
  const resp = await fetch('/api/tts', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({text, lang, role, gender, country}),
    signal,
  });
  if (!resp.ok) {
    const msg = typeof respError === 'function' ? await respError(resp) : ('HTTP ' + resp.status);
    const e = new Error(msg);
    e.status = resp.status;
    throw e;
  }
  const blob = await resp.blob();
  if (!blob || blob.size === 0) {
    const e = new Error('返回音频为空');
    e.status = 502;
    throw e;
  }
  return URL.createObjectURL(blob);
}

function playBlobUrl(url, token) {
  return new Promise(resolve => {
    if (token !== speakToken || !url) { revokeSpeakUrl(url); resolve(); return; }
    if (cancelSpeakPlayback) cancelSpeakPlayback();
    if (speakAudio) {
      try { speakAudio.onended = null; speakAudio.onerror = null; speakAudio.pause(); } catch {}
    }
    revokeSpeakUrl(speakAudioUrl);
    const audio = new Audio(url);
    speakAudio = audio;
    speakAudioUrl = url;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (cancelSpeakPlayback === cancel) cancelSpeakPlayback = null;
      if (speakAudio === audio) { speakAudio = null; speakAudioUrl = ''; }
      revokeSpeakUrl(url);
      resolve();
    };
    const cancel = () => {
      audio.onended = null;
      audio.onerror = null;
      try { audio.pause(); } catch {}
      finish();
    };
    cancelSpeakPlayback = cancel;
    audio.onended = finish;
    audio.onerror = finish;
    audio.play().catch(err => {
      if (token === speakToken) setStatus('浏览器拦截了自动播放，请点击任意消息旁的 🔊 触发播放：' + err.message);
      finish();
    });
  });
}

// 驱动后台滑动窗口预取：严格只预取队首紧邻的 MAX_TTS_PREFETCH 句，避免全场回放把 20+ 句一次性打爆服务端限流
function pumpTtsPrefetch() {
  if (ttsPrefetchActive >= MAX_TTS_PREFETCH) return;
  const windowLimit = Math.min(ttsPendingQueue.length, MAX_TTS_PREFETCH);
  for (let i = 0; i < windowLimit; i++) {
    const item = ttsPendingQueue[i];
    if (ttsPrefetchActive >= MAX_TTS_PREFETCH) break;
    if (!item || item.fetchPromise || item.gen !== speakQueueGen) continue;
    item.abort = new AbortController();
    ttsPrefetchActive++;
    item.fetchPromise = fetchTtsAudioUrl(item, item.abort.signal)
      .then(url => {
        if (item.gen !== speakQueueGen) { revokeSpeakUrl(url); return ''; }
        item.resolvedUrl = url;
        item.fetchErr = null;
        return url;
      })
      .catch(e => {
        item.fetchErr = e;
        return '';
      })
      .finally(() => {
        ttsPrefetchActive--;
        pumpTtsPrefetch();
      });
  }
}

async function runTtsQueueLoop() {
  if (ttsLoopRunning) return;
  ttsLoopRunning = true;
  try {
    while (ttsPendingQueue.length) {
      pumpTtsPrefetch();
      const item = ttsPendingQueue.shift();
      if (!item || (!state.autoSpeak && !item.manual) || item.gen !== speakQueueGen) {
        if (item?.abort) { try { item.abort.abort(); } catch {} }
        if (item?.resolvedUrl) revokeSpeakUrl(item.resolvedUrl);
        continue;
      }
      ttsActiveItem = item;
      if (!item.fetchPromise) {
        item.abort = new AbortController();
        item.fetchPromise = fetchTtsAudioUrl(item, item.abort.signal)
          .then(url => { item.fetchErr = null; return url; })
          .catch(e => { item.fetchErr = e; return ''; });
      }
      // 仅补充滑动窗口内的下一句预取，与当前句等待/播放重叠
      pumpTtsPrefetch();
      let url = await item.fetchPromise;
      // 若预取阶段因 429 限流 / 5xx 抖动 / 空流失败，轮到本句时自动就地退避重试，确保完整覆盖全部话轮
      if (!url && item.gen === speakQueueGen && (state.autoSpeak || item.manual)) {
        const permanent = item.fetchErr?.status === 400 || item.fetchErr?.name === 'AbortError';
        if (!permanent) {
          for (const delay of TTS_RETRY_DELAYS) {
            if (item.gen !== speakQueueGen || (!state.autoSpeak && !item.manual)) break;
            const retryAbort = new AbortController();
            item.abort = retryAbort;
            await waitTtsBackoff(delay, item.gen, retryAbort.signal);
            if (item.gen !== speakQueueGen || (!state.autoSpeak && !item.manual)) break;
            try {
              url = await fetchTtsAudioUrl(item, retryAbort.signal);
              item.fetchErr = null;
              if (url) break;
            } catch (e) {
              item.fetchErr = e;
              if (e?.name === 'AbortError' || e?.status === 400) break;
            }
          }
        }
        if (!url && item.fetchErr && item.fetchErr.name !== 'AbortError' && item.gen === speakQueueGen) {
          setStatus('神经语音合成暂不可用：' + item.fetchErr.message);
        }
      }
      if (ttsActiveItem === item) ttsActiveItem = null;
      item.resolvedUrl = '';
      if (!url || (!state.autoSpeak && !item.manual) || item.gen !== speakQueueGen) {
        revokeSpeakUrl(url);
        continue;
      }
      speakToken++;
      if (ttsQueueHooks?.gen === item.gen) ttsQueueHooks.onPlay?.(item);
      await playBlobUrl(url, speakToken);
    }
  } finally {
    ttsLoopRunning = false;
    if (ttsQueueHooks && ttsQueueHooks.gen === speakQueueGen && ttsPendingQueue.length === 0) {
      const doneHooks = ttsQueueHooks;
      ttsQueueHooks = null;
      doneHooks.onFinish?.();
    }
  }
}

// 自动播放入队：按滑动窗口预取并严格按序播放
function enqueueSpeak(text, lang, role, gender, country, manual = false) {
  const item = {
    gen: speakQueueGen,
    manual,
    text,
    lang,
    role,
    gender: gender || '',
    country: country || '',
    abort: null,
    fetchPromise: null,
    resolvedUrl: '',
    fetchErr: null,
    seq: 0,
  };
  ttsPendingQueue.push(item);
  pumpTtsPrefetch();
  runTtsQueueLoop();
  return item;
}

// 自动播放资格：模式1 全部角色（含诊前前台）；模式3 读医患/前台原话（译员是用户自己）；模式2 只读患者
function shouldAutoRead(role) {
  if (role === 'patient') return true;
  if (role === 'interpreter') return state.mode === 'auto';
  if (role === 'doctor' || role === 'receptionist') return state.mode !== 'm2';
  return false;
}

// 立即朗读（手动点击 🔊 或试听按钮），直连服务端全神经语音，绝不回退浏览器机械合成
async function speak(text, lang, role = 'doctor', gender = '', country = '') {
  speakQueueGen++;
  stopSpeakAll();
  speakToken++;
  const token = speakToken;
  try {
    speakAbort = new AbortController();
    const url = await fetchTtsAudioUrl({text, lang, role, gender, country}, speakAbort.signal);
    if (token !== speakToken) { revokeSpeakUrl(url); return; }
    await playBlobUrl(url, token);
  } catch (e) {
    if (e?.name === 'AbortError' || token !== speakToken) return;
    setStatus('神经语音合成失败：' + e.message);
  }
}



function setStatus(text) { $('#statusLine').textContent = text; }

// 对话区底部告警：出错时确保用户能立刻看到，而不是只落在左侧小字里
function showAlert(text, kind = 'error') {
  const el = $('#alertBox');
  el.textContent = text;
  el.className = 'alertBox' + (kind === 'warn' ? ' warn' : '');
  el.hidden = false;
  el.scrollIntoView({block: 'nearest'});
}
function clearAlert() {
  const el = $('#alertBox');
  el.hidden = true;
  el.textContent = '';
}

// 把模型/服务错误翻译成对用户有指导意义的话
function friendlyError(msg) {
  if (/长度上限/.test(msg)) return '模型输出超出长度上限，本场演练已中断。请重试；若反复出现，可缩短疾病或症状描述后再试。';
  return msg;
}

// 非 200 响应统一提取错误信息（服务端错误为 JSON {error}）
async function respError(resp) {
  try { const d = await resp.json(); if (d.error) return d.error; } catch { /* 非 JSON */ }
  return `HTTP ${resp.status}`;
}

function roleLabel() {
  const cur = state.config?.scenarios.find(x => x.id === $('#scenario').value);
  return cur?.roleLabel || '医生';
}

// 角色随场景联动：列头标签、设定组标题、科室显隐、头像（模块顶层，clearCols 与场景切换共用）
function applyRoleUI(cur) {
  const rl = cur?.roleLabel || '医生';
  $('#doctorRoleLabel').textContent = rl;
  $('#doctorSummary').textContent = rl + '设定';
  $('#departmentField').style.display = cur?.department === false ? 'none' : '';
  $('#doctorAvatar').src = rl === '前台护士' ? 'av_receptionist.svg' : 'av_doctor.svg';
}
function dirLabel(dir) {
  const rl = roleLabel();
  const short = rl === '前台护士' ? '前台' : rl;
  return dir === 'to_patient' ? `${short}→患` : `患→${short}`;
}
function interpBubbleLabel(round, dir, lang) {
  if (!round) return `诊前沟通（${lang}）`;
  return dir === 'to_patient' ? `译给患者（${lang}）` : `译给${roleLabel()}（${lang}）`;
}

// ─── 模式1：自动演练（SSE）───
async function startAuto() {
  clearCols();
  state.autoRunId = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const body = {
    runId: state.autoRunId,
    scenario: $('#scenario').value,
    interpreterType: state.persona,
    params: collectParams(),
    maxRounds: Number($('#maxRounds').value) || 4,
    customPrompts: collectCustomPrompts(),
  };
  const resp = await fetch('/api/auto', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(await respError(resp));  // 非 200 直接报错，避免静默失败
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let sawDone = false;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    buf += decoder.decode(value, {stream: true});
    const parts = buf.split('\n\n');
    buf = parts.pop();
    for (const part of parts) {
      const line = part.split('\n').find(l => l.startsWith('data: '));
      if (!line) continue;
      const ev = JSON.parse(line.slice(6));
      if (ev.type === 'done') sawDone = true;
      handleAutoEvent(ev);
    }
  }
  // 流结束但没收到 done：服务端异常断开（如进程重启），复位界面避免卡在"运行中"
  if (!sawDone) {
    setStatus('连接中断：演练流未正常结束，请重试。');
    showAlert('连接中断：演练流未正常结束，请重试；若反复出现请联系开发者查看服务端日志。');
    $('#startBtn').disabled = false;
    $('#stopBtn').hidden = true;
    $('#stopBtn').disabled = false;
  }
}

function handleAutoEvent(ev) {
  try {
    switch (ev.type) {
    case 'status': setStatus(ev.label); break;
    case 'info': {
      lockTtsProfileFromPatient(ev.patientInfo);
      const dl = $('#doctorLanguage').value || '中文';
      const pl = ev.patientInfo.language;
      if (ev.interpreterName) {
        const pName = state.config?.interpreterTypes?.find(t => t.id === state.persona)?.name || '职业医疗口译员';
        $('#personaLabel').textContent = `${ev.interpreterName} · ${pName}`;
      }
      setStatus(`患者：${ev.patientInfo.name}（${ev.patientInfo.age}岁 · ${ev.patientInfo.country} · ${ev.patientInfo.personality}）${ev.noInterpreter ? ' · 医患同语种，已自动屏蔽口译员直接对话' : ''}`);
      $('#patientLangLabel').textContent = pl;
      $('#langPair').textContent = ev.noInterpreter ? `${pl}（同语种直通 · 无口译员）` : `${dl} ↔ ${pl}`;
      if (ev.noInterpreter) {
        $('#scoreList').innerHTML = `<p class="empty">检测到医生与患者均使用${pl}，已自动判定无需口译员介入，屏蔽口译员发言，由医患直接对话（无口译评分）。</p>`;
      }
      break;
    }
    case 'round': break;
    case 'message': {
      const rnd = ev.round ? `第${ev.round}轮` : '诊前沟通';
      if (ev.speaker === 'doctor') bubble('#doctorCol', `${roleLabel()} · ${rnd}`, ev.text, '', ev.lang);
      else if (ev.speaker === 'patient') bubble('#patientCol', `患者 · ${rnd}`, ev.text, '', ev.lang);
      else if (ev.speaker === 'receptionist') bubble('#doctorCol', '前台 · 诊前沟通', ev.text, '', ev.lang, '', 'receptionist');
      else bubble('#interpCol', interpBubbleLabel(ev.round, ev.dir, ev.lang), ev.text, '', ev.lang, ev.dir);
      break;
    }
    case 'score': addScoreCard(ev.score, `${ev.round ? '第' + ev.round + '轮' : '诊前沟通'} · ${dirLabel(ev.for)}`, lastMsg('.msg.interpreter')); break;
    case 'visual_aid': {
      if (Array.isArray(ev.images) && ev.images.length) {
        pushVisualAids(ev.images, {appendInline: true});
      }
      break;
    }
    case 'done': {
      $('#stopBtn').hidden = true;
      $('#stopBtn').disabled = false;
      if (ev.stopped === 'user_abort') {
        setStatus(`已中止演练（保留 ${ev.rounds} 轮进度），报告与剧本已生成${ev.saved ? '，已存档 ' + ev.saved : ''}`);
      } else if (ev.stopped === 'error') {
        setStatus(`演练中断，已保存前 ${ev.rounds} 轮进度${ev.saved ? '（' + ev.saved + '）' : ''}`);
      } else {
        const who = ev.stopped === 'doctor' ? roleLabel() : ev.stopped === 'patient' ? '患者' : ev.stopped === 'interpreter' ? '译员' : ev.stopped === 'manager' ? '管理者' : '';
        setStatus(`演练结束（${who ? who + '终止' : '达到最大轮数'}，共 ${ev.rounds} 轮${ev.saved ? '，已存档 ' + ev.saved : ''}）`);
      }
      state.medicalRecord = ev.medicalRecord || null;
      renderReport(ev.report);
      showExport(ev.exportId);
      $('#startBtn').disabled = false;
      break;
    }
    case 'error': {
      const m = friendlyError(ev.error);
      setStatus('出错：' + m);
      showAlert('出错：' + m);
      $('#startBtn').disabled = false;
      $('#stopBtn').hidden = true;
      $('#stopBtn').disabled = false;
      break;
    }
  }
  } catch (e) {
    // 单个事件处理失败不应中断整条演练流：记录事件内容便于定位，其余事件继续消费
    console.error('[ami] 演练事件处理异常:', ev?.type, e, ev);
  }
}

// ─── 模式3：扮演译员 ───
async function startDrill() {
  clearCols();
  const scoringMode = $('#scoringMode').value;
  state.drillScoring = scoringMode;
  const resp = await fetch('/api/drill/start', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({scenario: $('#scenario').value, interpreterType: state.persona, scoringMode, params: collectParams(), customPrompts: collectCustomPrompts()}),
  });
  const data = await resp.json();
  if (!resp.ok) { const m = friendlyError(data.error || ('HTTP ' + resp.status)); setStatus('出错：' + m); showAlert('出错：' + m); return; }
  state.sessionId = data.sessionId;
  state.interpreterName = data.settings.interpreterName || 'Claire';
  $('#personaLabel').textContent = `${state.interpreterName} · ${data.settings.personaName || '职业医疗口译员'}`;
  lockTtsProfileFromPatient(data.patientInfo);
  state.drillLangs = {doctorLanguage: data.settings.doctorLanguage, patientLanguage: data.settings.patientLanguage};
  $('#doctorLangLabel').textContent = data.settings.doctorLanguage;
  $('#patientLangLabel').textContent = data.settings.patientLanguage;
  $('#langPair').textContent = `${data.settings.doctorLanguage} ↔ ${data.settings.patientLanguage}`;
  // 诊前接入：路径①先展示前台引荐词（要翻译），路径②直接领开场任务
  if (data.first) bubble('#doctorCol', '前台 · 诊前沟通', data.first.text, '', data.first.lang, '', 'receptionist');
  state.pending = {original: data.intakeTask, round: 0};
  state.pendingTarget = 'to_patient';
  state.hintSeq = (state.hintSeq || 0) + 1;
  $('#inputHint').textContent = data.intakeHint;
  $('#refBox').hidden = true; // 新会话清空旧参考建议，避免不同步
  $('#refBox').innerHTML = '';
  $('#inputBox').hidden = false;
  $('#translationInput').value = '';
  setStatus(`患者：${data.patientInfo.name}（${data.patientInfo.age}岁 · ${data.patientInfo.country}）· 诊前沟通：请先完成开场（${data.intake.path === 'reception' ? '前台引荐' : '译员迎候'}路径）`);
}

async function submitTranslation() {
  const text = $('#translationInput').value.trim();
  if (!text || !state.sessionId || state.running) return;
  state.running = true;
  $('#submitBtn').disabled = true;
  const targetLang = state.pendingTarget === 'to_patient'
    ? state.drillLangs.patientLanguage
    : state.drillLangs.doctorLanguage;
  const dirText = interpBubbleLabel(state.pending?.round, state.pendingTarget, targetLang);
  const myTag = state.interpreterName ? `${state.interpreterName}（我）` : '我的译文';
  bubble('#interpCol', `${myTag} · ${dirText}`, text, 'scored', '', state.pendingTarget);

  try {
    const resp = await fetch('/api/drill/step', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sessionId: state.sessionId, translation: text}),
    });
    const data = await resp.json();
    if (!resp.ok) { const m = friendlyError(data.error || ('HTTP ' + resp.status)); setStatus('出错：' + m); showAlert('出错：' + m); return; }

    if (data.score) {
      addScoreCard(data.score, `${state.pending.round ? '第' + state.pending.round + '轮' : '诊前沟通'} · 我的译文`, lastMsg('.msg.interpreter'));
      state.aiTotals.push(data.score.percent ?? Math.round(data.score.total / data.score.perfect * 100));
    } else {
      state.aiTotals.push(null);
    }
    if (data.finished) {
      const who = data.finished.reason === 'patient_terminate' ? '患者' : data.finished.reason === 'doctor_terminate' ? '医生' : '达到轮数上限';
      setStatus(`演练结束：${who}终止了对话。`);
      state.lastPairs = data.pairs || [];
      state.medicalRecord = data.medicalRecord || null;
      renderReport(data.report);
      renderFeedback(data.feedback, state.lastPairs, 'drill');
      showExport(data.exportId);
      state.sessionId = null;
      $('#inputBox').hidden = true;
      $('#startBtn').disabled = false;
      return;
    }
    if (data.reply) {
      // 诊前沟通中患者的应答（与医生开场同批返回时，先画患者气泡）
      bubble('#patientCol', `患者 · 诊前沟通`, data.reply.text, '', data.reply.lang);
      // 区分「进入原则阐述第2步」与「诊前沟通全部完成进入问诊」，避免状态栏误报
      if (data.next && data.next.speaker === 'task') {
        setStatus('诊前沟通（第2步）：患者首次使用口译服务，请说明口译工作原则（无需重复询问姓名与出生日期）。');
      } else {
        setStatus('诊前沟通完成：患者应答无需翻译（诊前对话不转达医生），已进入问诊环节，请翻译医生的话。');
      }
    }
    if (data.next) {
      state.hintSeq = (state.hintSeq || 0) + 1; // 使上一句在途的参考建议请求失效
      $('#refBox').hidden = true; // 推进到下一句时清空旧参考建议，避免停留在上一句
      $('#refBox').innerHTML = '';
      if (data.next.speaker === 'task') {
        // 诊前接入任务卡（如原则阐述）：不进气泡，直接更新待办与输入提示
        state.pending = {original: data.next.text, round: data.next.round};
        state.pendingTarget = 'to_patient';
        $('#inputHint').textContent = data.next.hint || '';
      } else {
        const rnd = data.next.round ? `第${data.next.round}轮` : '诊前沟通';
        const col = data.next.speaker === 'doctor' ? '#doctorCol' : '#patientCol';
        bubble(col, `${data.next.speaker === 'doctor' ? roleLabel() : '患者'} · ${rnd}`, data.next.text, '', data.next.lang);
        state.pending = {original: data.next.text, round: data.next.round};
        state.pendingTarget = data.next.speaker === 'doctor' ? 'to_patient' : 'to_doctor';
        const target = data.next.speaker === 'doctor' ? state.drillLangs.patientLanguage : state.drillLangs.doctorLanguage;
        $('#inputHint').textContent = `请将${data.next.speaker === 'doctor' ? roleLabel() : '患者'}的话译成${target}` +
          (data.hint ? `（参考要点：${data.hint.title} — ${data.hint.zh}）` : '');
      }
    }
    if (Array.isArray(data.visualAids) && data.visualAids.length) {
      pushVisualAids(data.visualAids, {appendInline: true});
    }
    $('#translationInput').value = '';
  } finally {
    state.running = false;
    $('#submitBtn').disabled = false;
  }
}

// ─── 评分与报告 ───
function scoreClass(ratio) { return ratio >= .8 ? 'good' : ratio >= .6 ? 'mid' : 'low'; }

function lastMsg(selector) {
  const list = document.querySelectorAll('#chatCol ' + selector);
  return list.length ? list[list.length - 1] : null;
}

// 点击评分卡定位到对应对话并短暂高亮，方便对照「第 N 轮」找原句
function focusMessage(el) {
  if (!el) return;
  document.querySelectorAll('#chatCol .msg.highlight').forEach(x => x.classList.remove('highlight'));
  el.classList.add('highlight');
  el.scrollIntoView({behavior: 'smooth', block: 'center'});
  setTimeout(() => el.classList.remove('highlight'), 2600);
}

function addScoreCard(score, label, target) {
  const list = $('#scoreList');
  const empty = list.querySelector('.empty');
  if (empty) empty.remove();
  const card = document.createElement('div');
  card.className = 'scoreCard' + (target ? ' clickable' : '');
  card.innerHTML = `
    <div class="head"><span>${label}</span>
      <span class="total ${scoreClass(score.percent / 100)}">${score.percent} / 100</span></div>
    <div class="comment"></div>
    <div class="rev"></div>
    <div class="polish"></div>
    <div class="kp"></div>`;
  card.querySelector('.comment').textContent = score.comment || '';
  // 针对性修改意见：与总评重复时不再重复展示（模式2 的 comment 即修改意见）
  const rev = score.revision && score.revision !== score.comment ? score.revision : '';
  card.querySelector('.rev').textContent = rev ? '修改意见：' + rev : '';
  card.querySelector('.polish').textContent = score.polish ? '润色建议：' + score.polish : '';
  card.querySelector('.kp').textContent = score.key_point ? '要点：' + score.key_point : '';
  if (target) {
    card.title = '点击定位到对应对话';
    card.onclick = () => focusMessage(target);
  }
  list.prepend(card);
  const targetEl = target || lastMsg('.msg.interpreter');
  if (targetEl) targetEl.classList.add('scored');
}

// 个性化反馈（#3）：逐句对照 + 提升方案；kind 区分模式3 译文与模式2 医生表达
function renderFeedback(fb, pairs, kind = 'drill') {
  const box = $('#feedbackBox');
  if (!fb || (!fb.references?.length && !fb.plan?.length)) { box.hidden = true; return; }
  const list = pairs || [];
  const refs = (fb.references || []).map(r => {
    const p = list.find(x => x.half === r.half);
    if (!p) return '';
    if (kind === 'm2') {
      return `<div class="fbRef"><b>第${r.half}句</b>　我的表达：${p.text}<br><span class="refLine">参考表达：${r.reference}</span>` +
        (r.polish ? `<br><span class="refLine">润色版：${r.polish}</span>` : '') + `</div>`;
    }
    return `<div class="fbRef"><b>第${r.half}句</b>　原话：${p.original}<br>我的译文：${p.translated}<br><span class="refLine">参考译文：${r.reference}</span>` +
      (r.polish ? `<br><span class="refLine">润色版：${r.polish}</span>` : '') + `</div>`;
  }).join('');
  const plan = (fb.plan || []).map(x =>
    `<li><b>${x.point}</b>：${x.advice}${x.example ? `<br><span class="refLine">示例：${x.example}</span>` : ''}</li>`).join('');
  const title = kind === 'm2' ? '逐句表达对照' : '逐句参考译文对照';
  box.innerHTML = `<h4>${title}</h4>${refs}<h4>个性化提升方案</h4><ul>${plan || '<li>—</li>'}</ul>`;
  box.hidden = false;
}

function formatEpiLine(epi) {
  const e = epi || {};
  const box = v => (v === 'yes' ? '☑ 是 ☐ 否' : v === 'no' ? '☐ 是 ☑ 否' : '☐ 是 ☐ 否');
  const head = `发热：${box(e.fever)}；关节痛：${box(e.jointPain)}；有皮疹：${box(e.rash)}。`;
  return e.details && e.details !== '未提及' ? `${head}${e.details}` : head;
}

function renderMedicalRecord(record) {
  const box = $('#medicalRecordBox');
  box.replaceChildren();
  if (!record) { box.hidden = true; return; }
  const title = document.createElement('h4');
  title.textContent = '门诊病历（教学演练）';
  box.appendChild(title);
  if (record.visitNo || record.visitTime || record.department || record.patientName) {
    const meta = document.createElement('p');
    meta.className = 'desc';
    const vType = record.visitType === 'followup' ? '复诊' : (record.visitType === 'referral' ? '上转患者' : '初诊');
    meta.textContent = [
      record.visitNo ? `就诊号：${record.visitNo}` : '',
      record.visitTime ? `就诊时间：${record.visitTime}` : '',
      record.department && record.department !== '未提及' ? `就诊科室：${record.department}` : '',
      record.patientName && record.patientName !== '未提及' ? `姓名：${record.patientName}` : '',
      record.patientGender && record.patientGender !== '未提及' ? `性别：${record.patientGender}` : '',
      record.patientAge && record.patientAge !== '未提及' ? `年龄：${record.patientAge}` : '',
      `类型：${vType}`,
    ].filter(Boolean).join(' · ');
    box.appendChild(meta);
  }
  const rows = [
    ['过敏史', record.allergies],
    ['主诉', record.chiefComplaint],
    ['现病史', record.presentIllness],
    ['既往史', record.pastHistory],
    ['个人史与流行病学史', record.epidemiology ? formatEpiLine(record.epidemiology) : ''],
    ['家族史', record.familyHistory],
    ['体格检查', record.physicalExam],
    ['辅助检查', record.auxiliaryExam],
    ['初步诊断', record.diagnosis],
  ];
  for (const [label, value] of rows) {
    if (label === '个人史与流行病学史' && !value) continue;
    if (['家族史', '体格检查', '辅助检查'].includes(label) && value === undefined) continue;
    const p = document.createElement('p');
    const b = document.createElement('b');
    b.textContent = `${label}：`;
    p.append(b, document.createTextNode(value || '未提及'));
    box.appendChild(p);
  }
  if (record.plan && typeof record.plan === 'object') {
    const pHead = document.createElement('p');
    const bHead = document.createElement('b');
    bHead.textContent = '处理意见：';
    pHead.appendChild(bHead);
    box.appendChild(pHead);
    for (const [subLabel, subVal] of [['检查', record.plan.exams], ['药品', record.plan.medications], ['嘱托', record.plan.advice]]) {
      const sp = document.createElement('p');
      sp.style.paddingLeft = '1.2em';
      const sb = document.createElement('b');
      sb.textContent = `${subLabel}：`;
      sp.append(sb, document.createTextNode(subVal || '未提及'));
      box.appendChild(sp);
    }
  } else {
    const p = document.createElement('p');
    const b = document.createElement('b');
    b.textContent = '处理与医嘱：';
    p.append(b, document.createTextNode(record.treatment || '未提及'));
    box.appendChild(p);
  }
  if (record.additionalNotes && record.additionalNotes !== '未提及') {
    const p = document.createElement('p');
    const b = document.createElement('b');
    b.textContent = '补充说明：';
    p.append(b, document.createTextNode(record.additionalNotes));
    box.appendChild(p);
  }
  const note = document.createElement('p');
  note.className = 'desc';
  note.textContent = record.disclaimer || '教学演练自动生成，不构成真实医疗记录。';
  box.appendChild(note);
  box.hidden = false;
}

function renderReport(report) {
  if (!report) return;
  $('#report').hidden = false;
  $('#feedbackBox').hidden = true;
  renderMedicalRecord(state.medicalRecord);
  $('#exportRow').innerHTML = '';
  if (report.totalAvg == null) {
    // 人工评分模式：无 AI 逐维数据
    $('#reportTotal').innerHTML = `人工评分综合 <span style="color:var(--green)">${report.human?.percent ?? '—'}</span> / 100 · 共 ${report.human?.count ?? 0} 句已评分`;
    $('#reportDims').innerHTML = '';
  } else {
    $('#reportTotal').innerHTML = `AI 综合得分 <span style="color:var(--green)">${report.overall}</span> / 100` +
      `（= 维度场均 ${report.totalAvg} ÷ 5 × 100）· 共 ${report.utterances} 句译文，各维度 1-5 分制`;
    $('#reportDims').innerHTML = report.perDim.map(d => `
      <div class="dimRow">
        <div class="name"><span>${d.group} · ${d.label}</span><span>${d.avg}</span></div>
        <div class="dimBar"><i style="width:${(d.avg / 5) * 100}%"></i></div>
      </div>`).join('');
  }
  if (report.human) {
    state.humanCmp = report.human.items.map(h => {
      const ai = state.aiTotals[h.half - 1];
      return `<li>第${h.round}轮 · ${dirLabel(h.dir)} · 人评 ${h.score}/5${ai ? ` · AI 折算 ${ai}/100` : ''}${h.comment ? ` · ${h.comment}` : ''}</li>`;
    }).join('');
  } else state.humanCmp = '';
  renderHumanScoring(report);
  $('#reportKeys').innerHTML = report.keyPoints.map(k => `<li>${k}</li>`).join('') || '<li>—</li>';
  $('#reportComments').innerHTML = state.humanCmp + ((report.comments || []).map(c => `<li>${c}</li>`).join('') || '<li>—</li>');
}

// 人工评分表单（结束后逐句打分，双轨/人工模式可用）
function renderHumanScoring(report) {
  const box = $('#humanBox');
  if (state.mode !== 'drill' || !state.lastPairs?.length) { box.hidden = true; return; }
  box.hidden = false;
  $('#humanRows').innerHTML = state.lastPairs.map(p => {
    const ai = state.aiTotals[p.half - 1];
    return `
    <div class="humanRow" data-half="${p.half}">
      <div class="pairHead"><span>第${p.round}轮 · ${dirLabel(p.dir)}</span><span>${ai ? `AI ${ai}/100` : 'AI 未评分'}</span></div>
      <div class="pairText">原话：${p.original}</div>
      <div class="pairText">译文：${p.translated}</div>
      <div class="pairCtrl">
        <select class="hs">
          <option value="">未评</option>
          <option value="1">1 差</option><option value="2">2 弱</option>
          <option value="3">3 合格</option><option value="4">4 良好</option><option value="5">5 优秀</option>
        </select>
        <input class="cm" placeholder="评语（可选）">
      </div>
    </div>`;
  }).join('');
  $('#submitHuman').onclick = submitHumanScores;
}

async function submitHumanScores() {
  const scores = [...document.querySelectorAll('#humanRows .humanRow')].map(row => ({
    half: Number(row.dataset.half),
    score: Number(row.querySelector('.hs').value) || 0,
    comment: row.querySelector('.cm').value.trim(),
  })).filter(h => h.score >= 1);
  if (!scores.length) { $('#humanStatus').textContent = '请至少为一句话评分。'; return; }
  $('#submitHuman').disabled = true;
  const resp = await fetch('/api/drill/finish-score', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({exportId: state.lastExportId, scores}),
  });
  const data = await resp.json();
  $('#submitHuman').disabled = false;
  if (!resp.ok) { $('#humanStatus').textContent = '提交失败：' + (data.error || resp.status); return; }
  $('#humanStatus').textContent = `已提交 ${data.report.human?.count || 0} 句人工评分，综合 ${data.report.human?.percent ?? '—'} / 100（维度场均 ${data.report.human?.avg} / 5），已计入报告与 docx 导出。`;
  $('#humanBox').hidden = true;
}

// 参考建议弹窗偏好（仅看参考译文 / 展开完整参考建议、单模块折叠态、拖拽尺寸）
const HINT_PREFS_KEY = 'ami_hint_prefs_v1';
function loadHintPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(HINT_PREFS_KEY) || '{}');
    return {
      expanded: raw.expanded !== false, // 默认展开完整参考建议，可一键切换“仅看参考译文”
      angles: (raw.angles && typeof raw.angles === 'object') ? raw.angles : {},
      width: Number(raw.width) || 0,
      height: Number(raw.height) || 0,
    };
  } catch {
    return {expanded: true, angles: {}, width: 0, height: 0};
  }
}
function saveHintPrefs(prefs) {
  try { localStorage.setItem(HINT_PREFS_KEY, JSON.stringify(prefs)); } catch { /* ignore */ }
}
const hintPrefs = loadHintPrefs();

function applyHintBoxSize(box) {
  if (!box) return;
  const maxW = box.parentElement ? Math.max(260, box.parentElement.clientWidth - 2) : 0;
  const maxH = Math.max(160, Math.round(window.innerHeight * 0.58));
  if (hintPrefs.width >= 260) {
    box.style.width = (maxW ? Math.min(hintPrefs.width, maxW) : hintPrefs.width) + 'px';
  } else {
    box.style.width = '';
  }
  if (hintPrefs.height >= 84) {
    box.style.height = Math.min(hintPrefs.height, maxH) + 'px';
  } else {
    box.style.height = '';
  }
}

function bindHintBoxResize(box, resetBtn) {
  box.querySelectorAll('.refResizeHandle').forEach(handle => {
    handle.onpointerdown = (ev) => {
      ev.preventDefault();
      const edge = handle.dataset.edge || 'se';
      const rect = box.getBoundingClientRect();
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startW = rect.width;
      const startH = rect.height;
      const maxW = box.parentElement ? Math.max(260, box.parentElement.clientWidth - 2) : window.innerWidth - 40;
      const maxH = Math.max(180, Math.round(window.innerHeight * 0.58));
      box.classList.add('resizing');
      try { handle.setPointerCapture(ev.pointerId); } catch { /* ignore */ }

      const onMove = (e) => {
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (edge === 'e' || edge === 'se') {
          const w = Math.max(260, Math.min(maxW, Math.round(startW + dx)));
          box.style.width = w + 'px';
          hintPrefs.width = w;
        }
        if (edge === 's' || edge === 'se') {
          const h = Math.max(84, Math.min(maxH, Math.round(startH + dy)));
          box.style.height = h + 'px';
          hintPrefs.height = h;
        }
        if (edge === 'n') {
          const h = Math.max(84, Math.min(maxH, Math.round(startH - dy)));
          box.style.height = h + 'px';
          hintPrefs.height = h;
        }
        if (resetBtn) resetBtn.hidden = !(hintPrefs.width || hintPrefs.height);
      };
      const onUp = () => {
        box.classList.remove('resizing');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        saveHintPrefs(hintPrefs);
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    };
  });
}

// 参考建议渲染：主参考译文 + 可折叠四角度（术语/句型/医学/流程）+ 一键切换“仅看参考译文” + 拖拽边框调大小
function renderHint(box, data, tip) {
  const a = data.angles || {};
  const modules = [
    {key: 'terminology', label: '术语', text: String(a.terminology || '').trim()},
    {key: 'idiom', label: '句型', text: String(a.idiom || '').trim()},
    {key: 'medical', label: '医学', text: String(a.medical || '').trim()},
    {key: 'workflow', label: '流程', text: String(a.workflow || '').trim()},
  ].filter(m => m.text);
  const hasAngles = modules.length > 0;
  const expanded = Boolean(hintPrefs.expanded);
  const toggleText = expanded
    ? '仅看参考译文 ▴'
    : `展开完整参考建议 (${modules.length}) ▾`;

  const angleHtml = hasAngles
    ? `<div class="refAnglesWrap"${expanded ? '' : ' hidden'}>${modules.map(m => {
        const isOpen = hintPrefs.angles[m.key] !== false;
        const preview = m.text.length > 36 ? m.text.slice(0, 36) + '…' : m.text;
        return `<details class="refAngleDetails" data-angle="${m.key}"${isOpen ? ' open' : ''}>
          <summary><span class="refAngleBadge">${m.label}</span><span class="refAnglePreview">${esc(preview)}</span></summary>
          <div class="refAngleContent">${esc(m.text)}</div>
        </details>`;
      }).join('')}</div>`
    : '';

  const hasCustomSize = Boolean(hintPrefs.width || hintPrefs.height);
  box.innerHTML = `<div class="refResizeHandle" data-edge="n" title="上下拖拽边框调整高度"></div>
    <div class="refResizeHandle" data-edge="s" title="上下拖拽边框调整高度"></div>
    <div class="refResizeHandle" data-edge="e" title="左右拖拽边框调整宽度"></div>
    <div class="refResizeHandle" data-edge="se" title="拖拽右下角自由调整宽高"></div>
    <div class="refBoxHead">
      <span class="tag">💡 参考建议（${esc(data.targetLang || '')}，${esc(tip)}）</span>
      <div class="refBoxActions">
        ${hasAngles ? `<button type="button" class="refCtrlBtn${expanded ? '' : ' active'}" data-act="toggle-mode" title="在“仅看参考译文”与“展开完整参考建议”间切换">${toggleText}</button>` : ''}
        <button type="button" class="refCtrlBtn" data-act="reset-size" title="恢复默认弹窗大小"${hasCustomSize ? '' : ' hidden'}>↺ 重置大小</button>
        <button type="button" class="refCtrlBtn" data-act="close-hint" title="收起参考建议">✕</button>
      </div>
    </div>
    <div class="refBoxBody">
      <div class="angleMain">${esc(data.reference || '')}</div>
      ${angleHtml}
    </div>`;
  box.hidden = false;
  applyHintBoxSize(box);

  const resetBtn = box.querySelector('[data-act="reset-size"]');
  bindHintBoxResize(box, resetBtn);

  const toggleBtn = box.querySelector('[data-act="toggle-mode"]');
  const anglesWrap = box.querySelector('.refAnglesWrap');
  if (toggleBtn && anglesWrap) {
    toggleBtn.onclick = () => {
      hintPrefs.expanded = !hintPrefs.expanded;
      anglesWrap.hidden = !hintPrefs.expanded;
      toggleBtn.classList.toggle('active', !hintPrefs.expanded);
      toggleBtn.textContent = hintPrefs.expanded
        ? '仅看参考译文 ▴'
        : `展开完整参考建议 (${modules.length}) ▾`;
      saveHintPrefs(hintPrefs);
    };
  }
  box.querySelectorAll('.refAngleDetails').forEach(det => {
    det.addEventListener('toggle', () => {
      hintPrefs.angles[det.dataset.angle] = det.open;
      saveHintPrefs(hintPrefs);
    });
  });
  if (resetBtn) {
    resetBtn.onclick = () => {
      hintPrefs.width = 0;
      hintPrefs.height = 0;
      box.style.width = '';
      box.style.height = '';
      resetBtn.hidden = true;
      saveHintPrefs(hintPrefs);
    };
  }
  const closeBtn = box.querySelector('[data-act="close-hint"]');
  if (closeBtn) {
    closeBtn.onclick = () => { box.hidden = true; };
  }
}

// ─── 参考建议（卡住时给出当下应当说的译文）───
async function askHint() {
  if (!state.sessionId) return;
  const seq = state.hintSeq || 0;
  const sid = state.sessionId;
  $('#hintBtn').disabled = true;
  try {
    const resp = await fetch('/api/drill/hint', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sessionId: sid}),
    });
    const data = await resp.json();
    if (seq !== (state.hintSeq || 0) || sid !== state.sessionId) return; // 话轮已推进，丢弃过期建议
    if (!resp.ok) { const m = friendlyError(data.error || ('HTTP ' + resp.status)); setStatus('出错：' + m); showAlert('出错：' + m); return; }
    renderHint($('#refBox'), data, '正式口译中应先尝试自己翻译');
  } finally {
    $('#hintBtn').disabled = false;
  }
}

// ─── 模式2：我扮演医生（与患者智能体直接对话，无译员）───
async function startM2() {
  clearCols();
  const resp = await fetch('/api/m2/start', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({scenario: $('#scenario').value, params: collectParams(), customPrompts: collectCustomPrompts()}),
  });
  const data = await resp.json();
  if (!resp.ok) { const m = friendlyError(data.error || ('HTTP ' + resp.status)); setStatus('出错：' + m); showAlert('出错：' + m); return; }
  state.sessionId = data.sessionId;
  state.drillLangs = {doctorLanguage: '中文', patientLanguage: data.settings.patientLanguage};
  state.m2Half = 0;
  $('#patientLangLabel').textContent = data.settings.patientLanguage;
  $('#doctorLangLabel').textContent = '中文';
  $('#langPair').textContent = `中文 ↔ ${data.settings.patientLanguage}`;
  lockTtsProfileFromPatient(data.patientInfo);
  setStatus(`患者：${data.patientInfo.name}（${data.patientInfo.age}岁 · ${data.patientInfo.country} · ${data.patientInfo.personality}）· 评分量规【医护英语沟通】满分 100`);
  $('#inputHintM2').textContent = `请你以医生身份先开口（${data.settings.patientLanguage}）：${data.openingGuide}`;
  $('#refBoxM2').hidden = true;
  $('#refBoxM2').innerHTML = '';
  $('#inputBoxM2').hidden = false;
  $('#utteranceInput').value = '';
}

async function submitM2() {
  const text = $('#utteranceInput').value.trim();
  if (!text || !state.sessionId || state.running) return;
  state.running = true;
  $('#submitBtnM2').disabled = true;
  state.m2Half += 1;
  bubble('#doctorCol', `我（医生） · 第${state.m2Half}句`, text, 'scored');
  try {
    const resp = await fetch('/api/m2/turn', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sessionId: state.sessionId, utterance: text}),
    });
    const data = await resp.json();
    if (!resp.ok) { const m = friendlyError(data.error || ('HTTP ' + resp.status)); setStatus('出错：' + m); showAlert('出错：' + m); return; }
    if (data.score) { addScoreCard(data.score, `第${data.half}句 · 我的表达`, lastMsg('.msg.doctor')); state.aiTotals.push(data.score.percent ?? Math.round(data.score.total / data.score.perfect * 100)); }
    if (data.finished) {
      const who = data.finished.reason === 'patient_terminate' ? '患者终止' : '达到句数上限';
      setStatus(`演练结束（${who}）`);
      state.lastPairs = data.utterances || [];
      state.medicalRecord = data.medicalRecord || null;
      renderReport(data.report);
      renderFeedback(data.feedback, state.lastPairs, 'm2');
      showExport(data.exportId);
      state.sessionId = null;
      $('#inputBoxM2').hidden = true;
      $('#startBtn').disabled = false;
      return;
    }
    if (data.next) bubble('#patientCol', `患者 · 第${data.next.round}轮`, data.next.text, '', data.next.lang);
    if (Array.isArray(data.visualAids) && data.visualAids.length) {
      pushVisualAids(data.visualAids, {appendInline: true});
    }
    $('#utteranceInput').value = '';
    $('#refBoxM2').hidden = true;
    $('#refBoxM2').innerHTML = '';
    $('#inputHintM2').textContent = '继续以医生身份回应（卡住可点参考建议）。';
  } finally {
    state.running = false;
    $('#submitBtnM2').disabled = false;
  }
}

async function askHintM2() {
  if (!state.sessionId) return;
  $('#hintBtnM2').disabled = true;
  try {
    const resp = await fetch('/api/m2/hint', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sessionId: state.sessionId}),
    });
    const data = await resp.json();
    if (!resp.ok) { const m = friendlyError(data.error || ('HTTP ' + resp.status)); setStatus('出错：' + m); showAlert('出错：' + m); return; }
    renderHint($('#refBoxM2'), data, '建议先自己尝试再参考');
  } finally {
    $('#hintBtnM2').disabled = false;
  }
}

async function finishM2() {
  if (!state.sessionId) return;
  $('#finishBtnM2').disabled = true;
  try {
    const resp = await fetch('/api/m2/finish', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sessionId: state.sessionId}),
    });
    const data = await resp.json();
    if (!resp.ok) { const m = friendlyError(data.error || ('HTTP ' + resp.status)); setStatus('出错：' + m); showAlert('出错：' + m); return; }
    setStatus('演练结束（你主动结束）。');
    state.lastPairs = data.utterances || [];
    state.medicalRecord = data.medicalRecord || null;
    renderReport(data.report);
    renderFeedback(data.feedback, state.lastPairs, 'm2');
    showExport(data.exportId);
    state.sessionId = null;
    $('#inputBoxM2').hidden = true;
    $('#startBtn').disabled = false;
  } finally {
    $('#finishBtnM2').disabled = false;
  }
}

// ─── 剧本导出（docx）───
function showExport(exportId) {
  if (!exportId) return;
  state.lastExportId = exportId;
  $('#exportRow').innerHTML = `<a href="/api/export/${exportId}" download>⬇ 下载剧本（docx）</a>` +
    ` <a href="/api/export/${exportId}/medical-record" download title="按标准门诊病历模板单独导出 Word">📋 导出门诊病历（docx）</a>` +
    ` <button id="favBtn" class="ghost" title="收藏到剧本库（B 类池），可分发给其他用户复用">⭐ 收藏入库</button><span id="favStatus" class="desc"></span>`;
  $('#rescoreBtn').hidden = false;
  $('#rescoreBtn').onclick = rescore;
  $('#favBtn').onclick = async () => {
    $('#favBtn').disabled = true;
    try {
      const resp = await fetch('/api/scripts/favorite', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({exportId}),
      });
      const data = await resp.json();
      if (!resp.ok) { $('#favStatus').textContent = '收藏失败：' + (data.error || resp.status); return; }
      $('#favStatus').textContent = data.duplicated
        ? `已再次收藏（当前 ${data.favorites} 次收藏）`
        : '已收藏入库，可在「剧本研练」的用户收藏池中找到';
    } finally {
      $('#favBtn').disabled = false;
    }
  };
}

// 按当前量规重跑评分：复用同一份剧本的原话与译文
async function rescore() {
  if (!state.lastExportId) return;
  const btn = $('#rescoreBtn');
  btn.disabled = true;
  $('#rescoreStatus').textContent = '正在按新量规重跑评分…';
  try {
    const resp = await fetch('/api/rescore', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({exportId: state.lastExportId}),
    });
    const data = await resp.json();
    if (!resp.ok) { $('#rescoreStatus').textContent = '重跑失败：' + (data.error || resp.status); return; }
    renderReport(data.report);
    $('#rescoreStatus').textContent = `已按当前量规重跑 ${data.scores.length} 句评分。`;
  } catch (e) {
    $('#rescoreStatus').textContent = '重跑失败：' + e.message;
  } finally {
    btn.disabled = false;
  }
}
// ─── 量规编辑 ───
async function loadRubric() {
  state.rubricDraft = await fetch('/api/rubric').then(r => r.json());
  renderRubric();
}

function renderRubric() {
  const rub = state.rubricDraft;
  const persona = rub[state.rubricPersona];
  $('#anchor0').value = rub.levelAnchors[0] || '';
  $('#anchor1').value = rub.levelAnchors[1] || '';
  $('#anchor2').value = rub.levelAnchors[2] || '';
  $('#personaNotes').value = persona.personaNote.join('\n');
  renderDims();
  const locked = !!rub.locked;
  $('#lockRubric').textContent = locked ? '解锁量规' : '锁定最终版';
  $('#lockRubric').title = locked ? '解锁后可继续编辑' : '锁定后保存与恢复默认均不可用';
  $('#addDim').disabled = locked;
  $('#saveRubric').disabled = locked;
  $('#resetRubric').disabled = locked;
  document.querySelectorAll('#dimRows input, #dimRows button, #personaNotes, #anchor0, #anchor1, #anchor2').forEach(el => {
    el.disabled = locked && el.id !== 'lockRubric';
  });
}

function renderDims() {
  const dims = state.rubricDraft[state.rubricPersona].dims;
  $('#dimRows').innerHTML = '';
  dims.forEach((d, i) => {
    const row = document.createElement('div');
    row.className = 'dimEdit';
    row.innerHTML = `
      <div class="dimEditHead">
        <input class="dKey" placeholder="key" title="评分 JSON 字段名">
        <input class="dGroup" placeholder="维度组">
        <button class="delDim ghost" title="删除该维度">✕</button>
      </div>
      <input class="dLabel" placeholder="维度名称">
      <input class="dFocus" placeholder="评分关注点">`;
    row.querySelector('.dKey').value = d.key;
    row.querySelector('.dGroup').value = d.group;
    row.querySelector('.dLabel').value = d.label;
    row.querySelector('.dFocus').value = d.focus;
    row.querySelector('.delDim').onclick = () => {
      state.rubricDraft[state.rubricPersona].dims.splice(i, 1);
      renderDims();
    };
    $('#dimRows').appendChild(row);
  });
}

function collectRubric() {
  const dims = [...document.querySelectorAll('#dimRows .dimEdit')].map(row => ({
    key: row.querySelector('.dKey').value.trim(),
    group: row.querySelector('.dGroup').value.trim(),
    label: row.querySelector('.dLabel').value.trim(),
    focus: row.querySelector('.dFocus').value.trim(),
  }));
  return {
    persona: state.rubricPersona,
    personaNote: $('#personaNotes').value.split('\n').map(s => s.trim()).filter(Boolean),
    dims,
  };
}

async function saveRubric() {
  const body = collectRubric();
  const resp = await fetch('/api/rubric/save', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  });
  const data = await resp.json();
  if (!resp.ok) { rubricStatus('保存失败：' + (data.error || resp.status)); return; }
  state.rubricDraft = await fetch('/api/rubric').then(r => r.json());
  renderRubric();
  showPersonaNote();
  rubricStatus('已保存，后续演练按新量规评分。');
}

function rubricStatus(text) { $('#rubricStatus').textContent = text; }

// ─── AI 答疑：就演练内容提问（可针对某一句），联动 MSD + 人卫教材 + 伦理库 + 零成本英文医学文献增量库 ───
function appendAskMsg(kind, text, sources, onlineMeta = null) {
  const log = $('#askLog');
  log.querySelector('.empty')?.remove();
  const div = document.createElement('div');
  div.className = 'askMsg ' + kind;
  const who = document.createElement('div');
  who.className = 'askWho';
  who.textContent = kind === 'user' ? '我' : 'AI 助教';
  const body = document.createElement('div');
  body.className = 'askBody';
  body.textContent = text;
  div.append(who, body);
  if (kind === 'ai') {
    if (sources?.length) {
      const src = document.createElement('div');
      src.className = 'askSrc';
      src.appendChild(document.createTextNode('来源：'));
      sources.forEach((s, i) => {
        if (i > 0) src.appendChild(document.createTextNode('；'));
        const label = `[${s.n}] 《${s.title}》${s.topic || ''}${s.subTopic ? '·' + s.subTopic : ''}（${s.source || ''}）`;
        src.appendChild(document.createTextNode(label));
        if (s.url && /^https?:\/\//i.test(s.url)) {
          const a = document.createElement('a');
          a.href = s.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = '原文↗';
          src.appendChild(a);
        }
      });
      div.appendChild(src);
    } else {
      const src = document.createElement('div');
      src.className = 'askSrc none';
      src.textContent = '本次回答未引用外部资料';
      div.appendChild(src);
    }
    if (onlineMeta?.addedCount > 0) {
      const badge = document.createElement('div');
      badge.className = 'askOnlineBadge';
      badge.textContent = `✨ 已增量更新本地文献库 +${onlineMeta.addedCount} 篇最新文献（${onlineMeta.provider}，累计 ${onlineMeta.kbTotal} 篇）`;
      div.appendChild(badge);
    }
  }
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

async function sendAsk() {
  const q = $('#askInput').value.trim();
  if (!q || state.askBusy) return;
  appendAskMsg('user', state.askMode === 'assess' ? `【患者预评估·本地输入】\n${q}` : q);
  $('#askInput').value = '';
  state.askBusy = true;
  $('#askSend').disabled = true;
  const target = state.askTarget;
  state.askTarget = null; // 针对句只作用于本次提问
  try {
    if (state.askMode === 'assess') {
      const resp = await fetch('/api/copilot/assess', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          freeText: q,
          profile: copilotProfileFromPanel(),
          role: state.copilotRole || 'interpreter',
        }),
      });
      const data = await resp.json();
      if (!resp.ok) { appendAskMsg('ai', '预评估失败：' + (data.error || resp.status)); return; }
      const lines = [];
      lines.push(`🔒 ${data.privacyGuarantee || '原始文本已本地丢弃'}`);
      lines.push(`已提取公开白名单标签：${(data.sentTags || []).length ? data.sentTags.join('、') : '（未命中）'}`);
      if ((data.riskAlerts || []).length) {
        lines.push('\n【本地高风险提醒】');
        data.riskAlerts.forEach(r => lines.push(`· [${r.level === 'high' ? '高风险' : '注意'}] ${r.title}：${r.detail}`));
      }
      if ((data.cultureAlerts || []).length) {
        lines.push('\n【本地跨文化冲突提示】');
        data.cultureAlerts.forEach(c => lines.push(`· ${c.type}·${c.tag}：${c.behavior}（触发：${c.trigger}）`));
      }
      if (data.llmInsights) {
        if ((data.llmInsights.reminders || []).length) {
          lines.push('\n【云端通用提醒（仅基于上述匿名标签）】');
          data.llmInsights.reminders.forEach(x => lines.push(`· ${x}`));
        }
        if ((data.llmInsights.highRisks || []).length) {
          lines.push('\n【潜在高风险/冲突场景】');
          data.llmInsights.highRisks.forEach(x => lines.push(`· ${x}`));
        }
        if ((data.llmInsights.keyPhrases || []).length) {
          lines.push('\n【实用中英核查短句】');
          data.llmInsights.keyPhrases.forEach(p => lines.push(`· ${p.zh}\n  ${p.en}`));
        }
      }
      appendAskMsg('ai', lines.join('\n'));
      // 同步刷新 Copilot 诊前提示卡（若当前在 Copilot 模式）
      if (state.mode === 'copilot') renderCopilotBrief(data);
      return;
    }

    const resp = await fetch('/api/ask', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        question: q,
        transcript: state.transcript,
        target,
        disease: $('#disease').value.trim(),
        doctorLanguage: $('#doctorLanguage').value,
        patientLanguage: $('#language').value,
        onlineSearch: Boolean($('#askOnlineCheck')?.checked),
      }),
    });
    const data = await resp.json();
    if (!resp.ok) { appendAskMsg('ai', '提问失败：' + (data.error || resp.status)); return; }
    appendAskMsg('ai', data.answer || '（AI 未返回内容）', data.sources, data.onlineMeta);
  } catch (e) {
    appendAskMsg('ai', '提问失败：' + friendlyError(e.message));
  } finally {
    state.askBusy = false;
    $('#askSend').disabled = false;
  }
}

// ─── 医疗现场 Copilot：诊前跨文化/风险提示 + 实时辅助听术语弹词 ───
function copilotProfileFromPanel() {
  return {
    department: $('#department')?.value || '',
    religion: $('#religion')?.value || '',
    diet: $('#diet')?.value || '',
    taboos: $('#taboos')?.value || '',
    gender: $('#gender')?.value || '',
    age: $('#age')?.value || '',
  };
}

async function refreshCopilotBrief(freeText = '') {
  try {
    const resp = await fetch('/api/copilot/brief', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({freeText, profile: copilotProfileFromPanel()}),
    });
    const data = await resp.json();
    if (resp.ok) renderCopilotBrief(data);
  } catch (e) {
    $('#copilotBriefBox').innerHTML = `<p class="empty">刷新失败：${esc(e.message)}</p>`;
  }
}

function renderCopilotBrief(data) {
  const box = $('#copilotBriefBox');
  const parts = [];
  if ((data.riskAlerts || []).length) {
    for (const r of data.riskAlerts) {
      parts.push(`<div class="briefAlert ${r.level === 'high' ? 'high' : 'medium'}">
        <div class="briefTitle">${r.level === 'high' ? '⚠️ 高风险 · ' : '⚡ 提醒 · '}${esc(r.title)}</div>
        <div>${esc(r.detail)}</div>
        ${r.tip ? `<div class="desc">提示：${esc(r.tip)}</div>` : ''}
      </div>`);
    }
  }
  if ((data.cultureAlerts || []).length) {
    for (const c of data.cultureAlerts) {
      parts.push(`<div class="briefAlert">
        <div class="briefTitle">🌍 ${esc(c.type)} · ${esc(c.tag)}</div>
        <div>${esc(c.behavior)}</div>
        <div class="desc">触发情境：${esc(c.trigger)}</div>
      </div>`);
    }
  }
  if ((data.safeTags || []).length) {
    parts.push(`<div class="briefTags">${data.safeTags.map(t => `<span class="briefTag">${esc(t)}</span>`).join('')}</div>`);
  }
  box.innerHTML = parts.length
    ? parts.join('')
    : '<p class="empty">当前设定无特殊跨文化冲突或红线预警。可在左栏选择宗教、饮食、文化禁忌或科室，或在右栏「🔒 患者预评估」自由输入情况。</p>';
}

let copilotSearchTimer = null;
function scheduleCopilotSearch() {
  clearTimeout(copilotSearchTimer);
  const q = ($('#copilotTermSearchInput')?.value || '').trim();
  const resBox = $('#copilotTermSearchResults');
  if (!q) {
    if (resBox) { resBox.hidden = true; resBox.innerHTML = ''; }
    return;
  }
  copilotSearchTimer = setTimeout(() => searchCopilotGlossary(), 150);
}

async function searchCopilotGlossary(overrideQuery = '') {
  const input = $('#copilotTermSearchInput');
  const resBox = $('#copilotTermSearchResults');
  if (!input || !resBox) return;
  if (overrideQuery) input.value = overrideQuery;
  const q = input.value.trim();
  if (!q) {
    resBox.hidden = true;
    resBox.innerHTML = '';
    return;
  }
  try {
    const params = new URLSearchParams({
      q,
      dept: $('#department')?.value || '',
      role: state.copilotRole || 'interpreter',
      limit: '10',
    });
    const resp = await fetch('/api/copilot/search?' + params.toString());
    const data = await resp.json();
    const items = Array.isArray(data.items) ? data.items : [];
    resBox.hidden = false;
    if (!items.length) {
      resBox.innerHTML = '<div class="copilotSearchEmpty">未找到匹配词条，可换用中文名、英文词根、拼音或 ICD-11 编码再试。</div>';
      return;
    }
    resBox.innerHTML = '';
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'copilotSearchItem';
      const meta = [item.category, item.code ? `ICD-11 ${item.code}` : '', item.source].filter(Boolean).join(' · ');
      btn.innerHTML = `<div class="copilotSearchItemMain">
        <div><span class="copilotSearchItemZh">${esc(item.zh)}</span><span class="copilotSearchItemEn">${esc(item.en)}</span></div>
        ${meta ? `<div class="copilotSearchItemMeta">${esc(meta)}</div>` : ''}
      </div><span class="termBadge">置顶</span>`;
      btn.onclick = () => {
        const pinned = {...item, manualPinned: true};
        state.copilotTerms = [pinned, ...state.copilotTerms.filter(x => x.zh !== item.zh)].slice(0, 30);
        renderCopilotTerms();
        resBox.hidden = true;
        setStatus(`已手动置顶术语卡：${item.zh} / ${item.en}`);
      };
      resBox.appendChild(btn);
    }
  } catch (e) {
    resBox.hidden = false;
    resBox.innerHTML = `<div class="copilotSearchEmpty">查词失败：${esc(e.message)}</div>`;
  }
}

function openCopilotSubEditor(lineEl, initialText) {
  if (!lineEl) return;
  const existing = lineEl.querySelector('.copilotSubEditRow');
  if (existing) { existing.remove(); return; }
  const row = document.createElement('div');
  row.className = 'copilotSubEditRow';
  const editInput = document.createElement('input');
  editInput.type = 'text';
  editInput.value = initialText || '';
  editInput.placeholder = '手动修正字幕内容，回车重新匹配术语…';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'primary';
  saveBtn.textContent = '重新识别';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'ghost';
  cancelBtn.textContent = '取消';
  const commit = () => {
    const fixed = editInput.value.trim();
    if (!fixed) return;
    scanCopilotSubtitle(fixed, [], lineEl);
  };
  saveBtn.onclick = commit;
  cancelBtn.onclick = () => row.remove();
  editInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { row.remove(); }
  });
  row.append(editInput, saveBtn, cancelBtn);
  lineEl.appendChild(row);
  editInput.focus();
  editInput.select();
}

function renderCopilotSubLine(lineEl, displayTxt, allCorr, hitCount) {
  const uniq = [];
  const seen = new Set();
  for (const c of allCorr) {
    const k = `${c.from}->${c.to}`;
    if (!seen.has(k)) { seen.add(k); uniq.push({label: `${c.from}→${c.to}`, isEn: c.lang === 'en'}); }
  }
  const badges = uniq.map(b =>
    `<span class="termBadge${b.isEn ? ' enFix' : ''}">纠偏：${esc(b.label)}</span>`
  ).join(' ');
  lineEl.innerHTML = `<div class="copilotSubRow">
    <div class="copilotSubText">${esc(displayTxt)}${badges ? ' ' + badges : ''}</div>
    <button type="button" class="copilotSubEditBtn" title="识别有误？手动修正并重新匹配术语">✏️ 修正</button>
  </div>`;
  const editBtn = lineEl.querySelector('.copilotSubEditBtn');
  if (editBtn) editBtn.onclick = () => openCopilotSubEditor(lineEl, displayTxt);
  if (hitCount === 0) {
    const hint = document.createElement('div');
    hint.className = 'copilotSubMissHint';
    hint.innerHTML = '未命中术语？<button type="button" data-act="edit">手动修正本句</button> 或 <button type="button" data-act="search">在右侧查词</button>';
    hint.querySelector('[data-act="edit"]').onclick = () => openCopilotSubEditor(lineEl, displayTxt);
    hint.querySelector('[data-act="search"]').onclick = () => {
      const sInput = $('#copilotTermSearchInput');
      if (sInput) { sInput.focus(); if (displayTxt.length <= 40) searchCopilotGlossary(displayTxt); }
    };
    lineEl.appendChild(hint);
  }
}

async function scanCopilotSubtitle(overrideText = '', asrCorrections = [], existingLineEl = null) {
  const input = $('#copilotSubInput');
  const text = (overrideText || input.value).trim();
  if (!text) return;
  if (!overrideText && !existingLineEl) input.value = '';
  const subList = $('#copilotSubList');
  const emptySub = subList.querySelector('.empty');
  if (emptySub) emptySub.remove();
  const line = existingLineEl || document.createElement('div');
  line.className = 'copilotSubLine';
  renderCopilotSubLine(line, text, Array.isArray(asrCorrections) ? asrCorrections : [], -1);
  if (!existingLineEl) {
    subList.appendChild(line);
    subList.scrollTop = subList.scrollHeight;
  }

  try {
    const resp = await fetch('/api/copilot/terms', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        text,
        dept: $('#department')?.value || '',
        role: state.copilotRole,
        excludeImageIds: state.copilotVisuals.map(v => v.id),
      }),
    });
    const data = await resp.json();
    const allCorr = [...(Array.isArray(asrCorrections) ? asrCorrections : []), ...(Array.isArray(data.corrections) ? data.corrections : [])];
    const displayTxt = data.correctedText || text;
    const hitCount = (resp.ok && Array.isArray(data.terms)) ? data.terms.length : 0;
    renderCopilotSubLine(line, displayTxt, allCorr, hitCount);
    if (resp.ok && Array.isArray(data.terms) && data.terms.length) {
      // 新命中的术语置顶展示并按中文词去重
      for (const t of data.terms.reverse()) {
        state.copilotTerms = [t, ...state.copilotTerms.filter(x => x.zh !== t.zh)].slice(0, 30);
      }
      renderCopilotTerms();
    }
    if (resp.ok && Array.isArray(data.visualAids) && data.visualAids.length) {
      for (const img of data.visualAids) {
        if (!state.copilotVisuals.some(x => x.id === img.id)) state.copilotVisuals.unshift(img);
      }
      state.copilotVisuals = state.copilotVisuals.slice(0, 12);
      renderCopilotVisuals();
      pushVisualAids(data.visualAids, {appendInline: false, showDock: false});
    }
  } catch (e) {
    setStatus('术语识别失败：' + e.message);
  }
}

// ─── Copilot 本机离线实时监听（Web Audio 16kHz WAV + 能量 VAD 自动切句，仅发往本机 /api/copilot/asr）───
let copilotMic = null;

function downsampleTo16k(float32, inputRate) {
  const targetRate = 16000;
  if (inputRate === targetRate) return float32;
  const ratio = inputRate / targetRate;
  const newLen = Math.round(float32.length / ratio);
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += float32[j];
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
}

function encodeWav16k(samples) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++, off += 2) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([buf], {type: 'audio/wav'});
}

function stopCopilotMic(msg) {
  if (!copilotMic) return;
  try { copilotMic.proc.disconnect(); } catch {}
  try { copilotMic.src.disconnect(); } catch {}
  try { copilotMic.ctx.close(); } catch {}
  try { copilotMic.stream.getTracks().forEach(t => t.stop()); } catch {}
  copilotMic = null;
  const btn = $('#copilotMicBtn');
  if (btn) btn.textContent = '🎤 开始离线监听';
  if ($('#copilotMicStatus')) $('#copilotMicStatus').textContent = msg || '离线语音状态：已停止监听。';
}

async function flushCopilotAudio(chunks, inputRate) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  if (total < inputRate * 0.35) return;
  const merged = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.length; }
  const wav = encodeWav16k(downsampleTo16k(merged, inputRate));
  const statusEl = $('#copilotMicStatus');
  if (statusEl) statusEl.textContent = '离线语音状态：本机识别中…';
  try {
    const dept = $('#department')?.value || '';
    const headers = {'Content-Type': 'audio/wav'};
    if (dept) headers['X-Copilot-Dept'] = encodeURIComponent(dept);
    const resp = await fetch('/api/copilot/asr', {
      method: 'POST',
      headers,
      body: wav,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      stopCopilotMic('离线语音不可用：' + (data.error || ('HTTP ' + resp.status)));
      return;
    }
    if (statusEl && copilotMic) statusEl.textContent = '离线语音状态：🎙 正在本地实时监听（音频不出本机）…';
    if (data.text && data.text.trim()) {
      await scanCopilotSubtitle(data.text.trim(), data.corrections || []);
    }
  } catch (e) {
    stopCopilotMic('离线语音连接失败：' + friendlyError(e.message));
  }
}

async function toggleCopilotMic() {
  if (copilotMic) {
    const pending = copilotMic.chunks.slice();
    const sr = copilotMic.ctx.sampleRate;
    stopCopilotMic('离线语音状态：已停止监听。');
    if (pending.length) await flushCopilotAudio(pending, sr);
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    $('#copilotMicStatus').textContent = window.isSecureContext
      ? '当前浏览器不支持麦克风录音。'
      : '手机/远程浏览器录音需要 HTTPS 连接，请改用 https 地址或本地 localhost。';
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({audio: true});
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    let hasVoice = false;
    let silenceFrames = 0;
    let voiceFrames = 0;
    const THRESHOLD = 0.015;
    const SILENCE_LIMIT = Math.ceil((ctx.sampleRate / 4096) * 0.85); // 停顿 ~0.85s 自动切句
    const MAX_FRAMES = Math.ceil((ctx.sampleRate / 4096) * 4.5);     // 最长 4.5s 强制切句

    proc.onaudioprocess = (ev) => {
      if (!copilotMic) return;
      const buf = new Float32Array(ev.inputBuffer.getChannelData(0));
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) sumSq += buf[i] * buf[i];
      const rms = Math.sqrt(sumSq / buf.length);
      if (rms > THRESHOLD) {
        hasVoice = true;
        silenceFrames = 0;
        voiceFrames += 1;
        chunks.push(buf);
      } else if (hasVoice) {
        silenceFrames += 1;
        chunks.push(buf);
      }
      if (hasVoice && (silenceFrames >= SILENCE_LIMIT || voiceFrames >= MAX_FRAMES)) {
        const snap = chunks.splice(0, chunks.length);
        hasVoice = false;
        silenceFrames = 0;
        voiceFrames = 0;
        flushCopilotAudio(snap, ctx.sampleRate);
      }
    };
    src.connect(proc);
    proc.connect(ctx.destination);
    copilotMic = {stream, ctx, src, proc, chunks};
    $('#copilotMicBtn').textContent = '⏹ 停止离线监听';
    $('#copilotMicStatus').textContent = '离线语音状态：🎙 正在本地实时监听（音频不出本机）…';
  } catch (e) {
    $('#copilotMicStatus').textContent = '无法打开麦克风：' + friendlyError(e.message);
  }
}

function termDimLabels(catKey) {
  if (catKey === 'drug') return {causes: '主要用途/适应证', complications: '不良反应与禁忌'};
  if (catKey === 'exam' || catKey === 'procedure') return {causes: '检查/操作目的', complications: '风险与注意事项'};
  if (catKey === 'anatomy') return {causes: '主要生理功能', complications: '该部位高发疾病'};
  return {causes: '起病原因', complications: '常见并发症/风险'};
}

async function enrichCopilotTermOnDemand(termIdx) {
  const t = state.copilotTerms[termIdx];
  if (!t || t._enriching) return;
  t._enriching = true;
  t._openMore = true;
  renderCopilotTerms();
  try {
    const resp = await fetch('/api/copilot/term-detail', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({zh: t.zh, en: t.en, category: t.category, dept: (t.dept || [])[0] || ''}),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
    if (data.term) {
      state.copilotTerms[termIdx] = {...t, ...data.term, _enriching: false, _openMore: true, manualPinned: t.manualPinned};
      setStatus(`已补充「${t.zh}」的病因、并发症与关联术语（本地已缓存）`);
    }
  } catch (e) {
    t._enriching = false;
    setStatus('补充词条解读失败：' + e.message);
  }
  renderCopilotTerms();
}

async function openRelatedTermCard(relZh) {
  if (!relZh) return;
  try {
    const params = new URLSearchParams({q: relZh, dept: $('#department')?.value || '', role: state.copilotRole || 'interpreter', limit: '5'});
    const resp = await fetch('/api/copilot/search?' + params.toString());
    const data = await resp.json();
    const items = Array.isArray(data.items) ? data.items : [];
    const exact = items.find(x => x.zh === relZh) || items[0];
    if (exact) {
      state.copilotTerms = [{...exact, manualPinned: true}, ...state.copilotTerms.filter(x => x.zh !== exact.zh)].slice(0, 30);
      renderCopilotTerms();
      setStatus(`已跳转关联术语：${exact.zh} / ${exact.en}`);
    } else {
      searchCopilotGlossary(relZh);
    }
  } catch (e) {
    setStatus('检索关联术语失败：' + e.message);
  }
}

function renderCopilotTerms() {
  const box = $('#copilotTermList');
  if (!state.copilotTerms.length) {
    box.innerHTML = '<p class="empty">听到医学术语、药物或疾病名称时将自动弹出中英对照、音标与通俗解释（已内置 22,800+ 离线双语医学词条）。</p>';
    return;
  }
  const isDoc = state.copilotRole === 'doctor';
  box.innerHTML = state.copilotTerms.map((t, idx) => {
    const lbl = termDimLabels(t.categoryKey);
    const rels = Array.isArray(t.relatedTerms) ? t.relatedTerms : [];
    const hasPlain = Boolean(t.plainZh || t.plainEn);
    const moreSummary = t.hasRichDetail
      ? '展开详情（专业释义 · ' + lbl.causes + ' · ' + lbl.complications + ' · 关联术语）'
      : '展开详情（专业释义 · 关联术语 · 可补充病因/并发症）';
    return `<div class="termCard" data-tidx="${idx}">
      <div class="termHead">
        <div class="termTitleGroup">
          <span class="termZh">${esc(t.zh)}</span>
          <span class="termEn">${esc(t.en)}</span>
          ${t.phonetic ? `<span class="termIpa">${esc(t.phonetic)}</span>` : ''}
        </div>
        <div>
          ${t.category ? `<span class="termBadge">${esc(t.category)}</span>` : ''}
          ${t.manualPinned ? `<span class="termBadge enFix">手动检索</span>` : ''}
          ${t.corrected ? `<span class="termBadge${/^[a-z]/i.test(t.matchedText || '') ? ' enFix' : ''}">自动纠偏：${esc(t.matchedText)} → ${esc(t.zh)}</span>` : ''}
        </div>
      </div>
      ${hasPlain ? `<div class="termPlain"><b>通俗解释：</b>${esc(t.plainZh || '')}${t.plainZh && t.plainEn ? '<br>' : ''}${t.plainEn ? `<i style="color:#475569;">${esc(t.plainEn)}</i>` : ''}</div>` : ''}
      <details class="termMore"${t._openMore ? ' open' : ''}>
        <summary>${esc(moreSummary)}</summary>
        <div class="termMoreBody">
          ${t.proNote ? `<div class="termNote"><b>专业释义：</b>${esc(t.proNote)}</div>` : ''}
          ${t.causes ? `<div class="termNote"><b>${esc(lbl.causes)}：</b>${esc(t.causes)}</div>` : ''}
          ${t.complications ? `<div class="termNote"><b>${esc(lbl.complications)}：</b>${esc(t.complications)}</div>` : ''}
          ${rels.length ? `<div class="termRelRow"><b>同类关联术语：</b>${rels.map(r => `<button type="button" class="termRelBtn" data-rel="${esc(r)}">${esc(r)}</button>`).join('')}</div>` : ''}
          ${isDoc && t.doctorTip ? `<div class="termTip">🩺 医生表达参考：${esc(t.doctorTip)}</div>` : ''}
          ${t.source ? `<div class="termNote" style="color:var(--muted,#666);font-size:11.5px;">来源：${esc(t.source)}${t.code ? ` · ICD-11 ${esc(t.code)}` : ''}</div>` : ''}
          ${!t.hasRichDetail ? `<button type="button" class="termEnrichBtn" data-enrich="${idx}"${t._enriching ? ' disabled' : ''}>${t._enriching ? '正在生成病因与并发症解读…' : '✨ 补充起病原因与并发症解读（仅查词条，不传对话）'}</button>` : ''}
        </div>
      </details>
    </div>`;
  }).join('');

  box.querySelectorAll('.termRelBtn').forEach(btn => {
    btn.onclick = () => openRelatedTermCard(btn.dataset.rel);
  });
  box.querySelectorAll('.termEnrichBtn').forEach(btn => {
    btn.onclick = () => enrichCopilotTermOnDemand(Number(btn.dataset.enrich));
  });
  box.querySelectorAll('.termMore').forEach(det => {
    det.addEventListener('toggle', () => {
      const card = det.closest('.termCard');
      const idx = card ? Number(card.dataset.tidx) : -1;
      if (idx >= 0 && state.copilotTerms[idx]) state.copilotTerms[idx]._openMore = det.open;
    });
  });
}

// ─── 三方共享医学配图视图（对话实时唤起 + 大图灯箱 + 手动查图）───
function updateVisualBrowseBadge() {
  const btn = $('#visualBrowseBtn');
  if (!btn) return;
  const n = state.visualAids.length;
  btn.textContent = n ? `🖼️ 共享图鉴 (${n})` : '🖼️ 共享图鉴';
}

function renderVisualThumb(img, large = false) {
  if (img && img.modelUrl) {
    return `<div class="${large ? 'vaInline3dThumb' : 'va3dThumb'}" aria-label="3D 模型"><span>🧊</span><b>3D</b></div>`;
  }
  return `<img src="${esc(img?.imageUrl || '')}" alt="${esc(img?.title || '')}" loading="lazy">`;
}

function pushVisualAids(images, {appendInline = true, showDock = true} = {}) {
  if (!Array.isArray(images) || !images.length) return;
  let added = [];
  for (const img of images) {
    if (!img || !img.id || (!img.imageUrl && !img.modelUrl)) continue;
    const existIdx = state.visualAids.findIndex(x => x.id === img.id);
    if (existIdx === -1) {
      state.visualAids.push(img);
      added.push({img, idx: state.visualAids.length - 1});
    }
  }
  if (!added.length) return;
  renderVisualDock(showDock);
  updateVisualBrowseBadge();
  if (appendInline && $('#chatCol')) {
    for (const {img, idx} of added) {
      const card = document.createElement('div');
      card.className = 'vaInlineCard';
      card.title = img.modelUrl ? '点击打开 360° 交互式 3D 器官模型（医/患/译共同查看）' : '点击展开三方共享大图视图（医/患/译共同查看）';
      const headLabel = img.modelUrl
        ? '🧊 已为三方唤起 3D 交互器官模型 · 点击旋转缩放查看'
        : '🖼️ 已为三方唤起教材配图 · 点击放大共享查看';
      card.innerHTML = `${renderVisualThumb(img, true)}
        <div class="vaInlineBody">
          <div class="vaInlineHead">${headLabel}</div>
          <div class="vaInlineTitle">${esc(img.title)}</div>
          <div class="vaInlineDesc">${esc(img.patientExplainZh || img.visualDescription || '')}</div>
          <div class="vaCardSrc">${esc(img.sourceLabel || '')}</div>
        </div>`;
      card.onclick = () => openVisualModal(idx);
      $('#chatCol').appendChild(card);
    }
    $('#chatCol').scrollTop = $('#chatCol').scrollHeight;
  }
}

function renderVisualDock(showDock = true) {
  const dock = $('#visualAidDock');
  const strip = $('#visualAidStrip');
  if (!dock || !strip) return;
  if (!state.visualAids.length) {
    dock.hidden = true;
    strip.innerHTML = '';
    return;
  }
  strip.innerHTML = state.visualAids.map((img, i) => `<button class="vaCard" type="button" data-vaidx="${i}">
    ${renderVisualThumb(img)}
    <div class="vaCardMeta">
      <div class="vaCardTitle">${esc(img.title)}</div>
      <div class="vaCardSrc">${esc(img.categoryLabel || '')} · ${esc(img.sourceLabel || '')}</div>
    </div>
  </button>`).join('');
  strip.querySelectorAll('.vaCard').forEach(btn => {
    btn.onclick = () => openVisualModal(Number(btn.dataset.vaidx));
  });
  if (showDock) dock.hidden = false;
}

function renderCopilotVisuals() {
  const box = $('#copilotVisualList');
  if (!box) return;
  if (!state.copilotVisuals.length) {
    box.innerHTML = '<p class="empty">对话涉及解剖结构、检查操作或影像时，将自动弹出对应人卫教材配图与 3D 器官模型供医/患/译三方共同查看。</p>';
    return;
  }
  box.innerHTML = state.copilotVisuals.map(img => `<button class="vaCard" type="button" data-cimg="${esc(img.id)}">
    ${renderVisualThumb(img)}
    <div class="vaCardMeta">
      <div class="vaCardTitle">${esc(img.title)}</div>
      <div class="vaCardSrc">${esc(img.sourceLabel || '')}</div>
    </div>
  </button>`).join('');
  box.querySelectorAll('.vaCard').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.cimg;
      let idx = state.visualAids.findIndex(x => x.id === id);
      if (idx === -1) {
        const found = state.copilotVisuals.find(x => x.id === id);
        if (found) { state.visualAids.push(found); idx = state.visualAids.length - 1; }
      }
      if (idx >= 0) openVisualModal(idx);
    };
  });
}

async function ensureVisualCatalog() {
  if (state.visualCatalog.length) return state.visualCatalog;
  try {
    const resp = await fetch('/api/kb/images');
    const data = await resp.json();
    state.visualCatalog = Array.isArray(data.images) ? data.images : [];
  } catch { /* ignore */ }
  return state.visualCatalog;
}

async function ensure3dModels() {
  if (state.visual3dModels.length) return state.visual3dModels;
  try {
    const resp = await fetch('/api/kb/models3d');
    const data = await resp.json();
    state.visual3dModels = Array.isArray(data.models) ? data.models : [];
  } catch { /* ignore */ }
  return state.visual3dModels;
}

function getActiveVisualList() {
  if (state.visualModalMode === 'models3d') {
    return state.visual3dModels;
  }
  if (state.visualModalMode === 'catalog') {
    const cat = state.visualModalCat;
    return cat ? state.visualCatalog.filter(x => x.category === cat) : state.visualCatalog;
  }
  return state.visualAids;
}

function renderVisualThumbStrip(items, activeId = '') {
  const resBox = $('#vmSearchResults');
  if (!resBox) return;
  if (!items.length) {
    resBox.hidden = true;
    resBox.innerHTML = '';
    return;
  }
  resBox.hidden = false;
  resBox.innerHTML = items.slice(0, 60).map((img, i) => `<button class="vaCard${img.id === activeId ? ' active' : ''}" type="button" data-sridx="${i}">
    ${renderVisualThumb(img)}
    <div class="vaCardMeta">
      <div class="vaCardTitle">${esc(img.title)}</div>
      <div class="vaCardSrc">${esc(img.categoryLabel || '')}${img.sizeMB ? ` · ${img.sizeMB} MB` : ''} · ${esc(img.sourceLabel || '')}</div>
    </div>
  </button>`).join('');
  resBox.querySelectorAll('.vaCard').forEach(btn => {
    btn.onclick = () => {
      const picked = items[Number(btn.dataset.sridx)];
      const curList = getActiveVisualList();
      const idxInCur = curList.findIndex(x => x.id === picked.id);
      if (idxInCur >= 0) {
        state.visualModalIdx = idxInCur;
      } else if (picked.modelUrl) {
        const mIdx = state.visual3dModels.findIndex(x => x.id === picked.id);
        if (mIdx >= 0) {
          state.visualModalMode = 'models3d';
          state.visualModalIdx = mIdx;
        } else {
          state.visualAids.push(picked);
          state.visualModalMode = 'session';
          state.visualModalIdx = state.visualAids.length - 1;
          renderVisualDock(false);
          updateVisualBrowseBadge();
        }
      } else {
        let idx = state.visualAids.findIndex(x => x.id === picked.id);
        if (idx === -1) {
          state.visualAids.push(picked);
          idx = state.visualAids.length - 1;
          renderVisualDock(false);
          updateVisualBrowseBadge();
        }
        state.visualModalMode = 'session';
        state.visualModalIdx = idx;
      }
      renderVisualModal();
      if (($('#vmSearchInput')?.value || '').trim()) {
        renderVisualThumbStrip(items, picked.id);
      }
    };
  });
}

function renderVisualModal() {
  const sCount = $('#vmSessionCount');
  const cCount = $('#vmCatalogCount');
  const m3dCount = $('#vm3dCount');
  if (sCount) sCount.textContent = String(state.visualAids.length);
  if (cCount) cCount.textContent = state.visualCatalog.length ? String(state.visualCatalog.length) : '…';
  if (m3dCount) m3dCount.textContent = state.visual3dModels.length ? String(state.visual3dModels.length) : '…';
  document.querySelectorAll('#vmModeSeg .segBtn').forEach(b => b.classList.toggle('active', b.dataset.vmmode === state.visualModalMode));
  document.querySelectorAll('#vmCatPills .vmCatBtn').forEach(b => b.classList.toggle('active', (b.dataset.vmcat || '') === state.visualModalCat));
  const catPills = $('#vmCatPills');
  if (catPills) catPills.hidden = state.visualModalMode === 'models3d';

  const list = getActiveVisualList();
  const body = $('#vmBody');
  if (!list.length) {
    $('#vmTitle').textContent = '三方共享医学配图与 3D 器官模型';
    $('#vmEnTitle').textContent = state.visualModalMode === 'session'
      ? '本场对话尚未自动唤起配图；可切换到上方「全部图库」或「🧊 3D 器官模型」浏览，或直接输入关键词检索'
      : state.visualModalMode === 'models3d'
        ? '正在加载 3D 器官模型库…'
        : '当前分类下暂无配图，请切换分类或输入关键词检索';
    $('#vmCatBadge').textContent = state.visualCatalog.length ? `${state.visualCatalog.length} 张图 + ${state.visual3dModels.length} 个 3D 模型` : '人卫教材图库';
    $('#vmCounter').textContent = '0 / 0';
    body.hidden = true;
    renderVisualThumbStrip([]);
    return;
  }
  const idx = Math.max(0, Math.min(list.length - 1, state.visualModalIdx));
  state.visualModalIdx = idx;
  const img = list[idx];
  body.hidden = false;
  $('#vmTitle').textContent = img.title || '';
  $('#vmEnTitle').textContent = img.enTitle || '';
  $('#vmCatBadge').textContent = img.categoryLabel || (img.modelUrl ? '3D 立体器官模型' : '医学教学图');
  $('#vmCounter').textContent = `${idx + 1} / ${list.length}`;

  const imgEl = $('#vmImg');
  const wrap3d = $('#vm3dWrap');
  const viewer = $('#vm3dViewer');
  if (img.modelUrl && wrap3d && viewer) {
    imgEl.hidden = true;
    wrap3d.hidden = false;
    if (viewer.getAttribute('src') !== img.modelUrl) {
      viewer.setAttribute('src', img.modelUrl);
    }
    viewer.setAttribute('alt', img.title || '3D 人体器官模型');
    const sizeText = img.sizeMB ? ` · 模型大小 ${img.sizeMB} MB` : '';
    const srcBox = $('#vmSource');
    srcBox.textContent = `权威开源出处：${img.sourceLabel || 'NIH HuBMAP Human Reference Atlas · CC-BY 4.0'}${sizeText}`;
    if (img.sourceUrl) {
      const sp = document.createTextNode(' · ');
      const a = document.createElement('a');
      a.href = img.sourceUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = 'HuBMAP 3D Reference Library';
      srcBox.appendChild(sp);
      srcBox.appendChild(a);
    }
  } else {
    if (wrap3d) wrap3d.hidden = true;
    imgEl.hidden = false;
    imgEl.src = img.imageUrl;
    imgEl.alt = img.title || '医学教学配图';
    const m = img.metadata || {};
    const isbn = m.isbn ? ` · ISBN ${m.isbn}` : '';
    $('#vmSource').textContent = `权威出处：${img.sourceLabel || ''}${m.publisher ? `（${m.publisher}，${m.year || ''}）` : ''}${isbn}`;
  }

  $('#vmExplainZh').textContent = img.patientExplainZh || '暂无中文通俗解说。';
  $('#vmExplainEn').textContent = img.patientExplainEn || 'No English explanation available.';
  $('#vmInterpTip').textContent = img.interpreterTip || '请结合图上解剖标注与患者母语习惯清晰转译。';
  $('#vmDesc').textContent = img.visualDescription || '';
  $('#vmKeywords').innerHTML = (img.keywords || []).slice(0, 10).map(k => `<span class="briefTag">${esc(k)}</span>`).join('');
  if (!($('#vmSearchInput')?.value || '').trim()) {
    renderVisualThumbStrip(list, img.id);
  }
}

async function openVisualModal(idx = 0, browseCatalog = false) {
  $('#visualModal').hidden = false;
  await Promise.all([ensureVisualCatalog(), ensure3dModels()]);
  if (browseCatalog && !state.visualAids.length) {
    state.visualModalMode = 'catalog';
    state.visualModalCat = '';
    state.visualModalIdx = 0;
  } else {
    state.visualModalMode = 'session';
    state.visualModalIdx = idx;
  }
  renderVisualModal();
  if (browseCatalog) $('#vmSearchInput')?.focus();
}

function closeVisualModal() {
  $('#visualModal').hidden = true;
}

function stepVisualModal(delta) {
  const list = getActiveVisualList();
  if (!list.length) return;
  state.visualModalIdx = (state.visualModalIdx + delta + list.length) % list.length;
  renderVisualModal();
}

async function searchVisualLibrary(presetQuery = '', silentIfEmpty = false) {
  const input = $('#vmSearchInput');
  const q = (presetQuery || input?.value || '').trim();
  const resBox = $('#vmSearchResults');
  if (!q) {
    if (state.visualModalMode === 'models3d') await ensure3dModels();
    else {
      state.visualModalMode = 'catalog';
      await ensureVisualCatalog();
    }
    renderVisualModal();
    return;
  }
  try {
    const [imgResp, m3dResp] = await Promise.all([
      fetch(`/api/kb/images?q=${encodeURIComponent(q)}&limit=20`),
      fetch(`/api/kb/models3d?q=${encodeURIComponent(q)}&limit=6`),
    ]);
    const [imgData, m3dData] = await Promise.all([imgResp.json(), m3dResp.json()]);
    const imgItems = Array.isArray(imgData.items) ? imgData.items : (Array.isArray(imgData.images) ? imgData.images.slice(0, 20) : []);
    const m3dItems = Array.isArray(m3dData.items) ? m3dData.items : [];
    const items = [...m3dItems, ...imgItems];
    if (!items.length) {
      if (!silentIfEmpty) {
        resBox.hidden = false;
        resBox.innerHTML = '<p class="empty">未找到匹配配图或 3D 模型，请尝试更通用的器官/检查词（如 心脏、肾结石、输尿管、膀胱、肝脏、胰腺、膝关节、子宫、心电图、甲状腺、视网膜、分娩）。</p>';
      }
      return;
    }
    renderVisualThumbStrip(items, items[0]?.id || '');
    // 自动定位展示最相关结果（命中 3D 模型时优先直达 3D 交互视图）
    const top = items[0];
    if (top) {
      if (top.modelUrl) {
        await ensure3dModels();
        const mIdx = state.visual3dModels.findIndex(x => x.id === top.id);
        if (mIdx >= 0) {
          state.visualModalMode = 'models3d';
          state.visualModalIdx = mIdx;
        }
      } else {
        let idx = state.visualAids.findIndex(x => x.id === top.id);
        if (idx === -1 && state.visualModalMode === 'catalog') {
          const cIdx = state.visualCatalog.findIndex(x => x.id === top.id);
          if (cIdx >= 0) { state.visualModalCat = ''; state.visualModalIdx = cIdx; }
        } else if (idx >= 0) {
          state.visualModalMode = 'session';
          state.visualModalIdx = idx;
        } else {
          state.visualAids.push(top);
          state.visualModalMode = 'session';
          state.visualModalIdx = state.visualAids.length - 1;
        }
      }
      renderVisualModal();
      renderVisualThumbStrip(items, top.id);
    }
  } catch (e) {
    setStatus('检索教材配图失败：' + e.message);
  }
}

// ─── 语音输入：MediaRecorder 录音 → 服务端 SenseVoice 转写（#12，替代不可靠的 Web Speech API）───
let recState = null; // {recorder, stream, chunks}
async function speechInput(btnId, inputSel) {
  const btn = $(btnId);
  // 录音中：再次点击 → 停止并识别
  if (recState) {
    recState.recorder.stop();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    // 手机端最常见的"不支持"其实是非 HTTPS：浏览器直接禁用麦克风 API，需说清原因
    if (!window.isSecureContext) {
      setStatus('麦克风需要 HTTPS 访问：当前是 HTTP 连接，浏览器已禁用录音。请改用 https 地址，或临时使用输入法自带的语音键。');
    } else {
      setStatus('当前浏览器不支持录音，请直接键入或使用输入法语音键。');
    }
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio: true});
  } catch (e) {
    if (e.name === 'NotAllowedError') setStatus('麦克风权限被拒绝：请在浏览器站点设置中允许麦克风，刷新后重试。');
    else if (e.name === 'NotFoundError') setStatus('未检测到麦克风设备。');
    else setStatus('无法访问麦克风：' + (e.message || e.name));
    return;
  }
  const chunks = [];
  // iOS Safari 只产出 audio/mp4（AAC），Android/桌面为 audio/webm——按浏览器能力选型，避免 iPhone 录音被按 webm 解析失败
  const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
    : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
  let recorder;
  try {
    recorder = mime ? new MediaRecorder(stream, {mimeType: mime}) : new MediaRecorder(stream);
  } catch {
    recorder = new MediaRecorder(stream); // 部分旧机型不接受 mimeType 参数，退回默认
  }
  recState = {recorder, stream, chunks};
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  recorder.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    recState = null;
    btn.textContent = '🎤 语音';
    btn.disabled = true;
    const type = recorder.mimeType || mime || 'audio/webm';
    const ext = /mp4|aac|m4a/.test(type) ? 'mp4' : 'webm';
    const blob = new Blob(chunks, {type});
    try {
      const fd = new FormData();
      fd.append('file', blob, 'rec.' + ext);
      const resp = await fetch('/api/asr', {method: 'POST', body: fd});
      const data = await resp.json();
      if (!resp.ok) { setStatus('语音识别失败：' + (data.error || resp.status)); return; }
      if (!data.text) { setStatus('没有识别到内容，请再试一次。'); return; }
      $(inputSel).value = ($(inputSel).value ? $(inputSel).value + ' ' : '') + data.text;
      setStatus('语音已转入，请核对后提交。');
    } finally {
      btn.disabled = false;
    }
  };
  recorder.start();
  btn.textContent = '⏹ 停止';
  setStatus('录音中…说完后点「停止」。');
}

// ─── 剧本研练：标准剧本库（A 类正文本）+ 用户收藏池（B 类）───
const ROLE_LABELS = {patient: '患者', interpreter: '译员', doctor: '医生', nurse: '护士', family: '家属', reception: '导诊台', staff: '医护', other: '其他'};

function setChatFlow(visible) {
  for (const sel of ['.chatHeads', '#chatCol', '#alertBox', '#inputBox', '#inputBoxM2']) {
    const el = $(sel);
    if (el) el.style.display = visible ? '' : 'none';
  }
}

function libFilters() {
  const q = new URLSearchParams({scope: $('#libScope').value});
  if ($('#libDept').value.trim()) q.set('dept', $('#libDept').value.trim());
  return q;
}

// ─── 历史记录：本机 output 存档只读复盘，支持翻页浏览与语音按需重新合成 ───
const HISTORY_PAGE_SIZE = 10;
async function loadHistory(page = 1) {
  const list = $('#historyList');
  const pager = $('#historyPager');
  list.innerHTML = '<p class="empty">正在读取本机演练存档…</p>';
  $('#historyDetail').hidden = true;
  $('#historyBack').hidden = true;
  if (pager) pager.hidden = true;
  list.hidden = false;
  try {
    const reqPage = Math.max(1, Number(page) || 1);
    const resp = await fetch(`/api/history?page=${reqPage}&pageSize=${HISTORY_PAGE_SIZE}`);
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
    const items = Array.isArray(data.items) ? data.items : [];
    const total = Number(data.total ?? items.length);
    const curPage = Number(data.page || reqPage);
    const totalPages = Math.max(1, Number(data.totalPages || Math.ceil(total / HISTORY_PAGE_SIZE) || 1));
    state.historyPage = curPage;
    state.historyTotalPages = totalPages;

    list.innerHTML = items.length ? items.map(item => `
      <button class="libCard" type="button" data-history-id="${esc(item.id)}">
        <b>${esc(item.disease || item.scenario || '演练记录')}</b>
        <span>${esc(item.patientName)} · ${esc(item.department || '未标科室')} · ${item.rounds} 轮</span>
        <span>${esc(new Date(item.finishedAt).toLocaleString('zh-CN'))}${item.overall != null ? ` · AI ${item.overall}/100` : ''}${item.hasMedicalRecord ? ' · 含病历' : ''}</span>
      </button>`).join('') : '<p class="empty">暂无存档。完成或中止一场演练后会自动出现在这里。</p>';
    list.scrollTop = 0;
    list.querySelectorAll('[data-history-id]').forEach(btn => { btn.onclick = () => openHistory(btn.dataset.historyId); });

    if (pager && total > 0) {
      pager.hidden = false;
      if ($('#historyPageInfo')) $('#historyPageInfo').textContent = `共 ${total} 条存档 · 第 ${curPage} / ${totalPages} 页`;
      if ($('#historyPrev')) $('#historyPrev').disabled = curPage <= 1;
      if ($('#historyNext')) $('#historyNext').disabled = curPage >= totalPages;
    }
  } catch (e) {
    list.innerHTML = `<p class="empty">历史记录读取失败：${esc(e.message)}</p>`;
  }
}

function historySpeechInfo(record, entry) {
  const patientLang = record.patientInfo?.language || '英文';
  const doctorLang = record.settings?.mode === 'm2' ? patientLang : (record.settings?.doctorLanguage || '中文');
  if (entry.role === 'patient') return {lang: patientLang, role: 'patient', gender: record.patientInfo?.gender || '', country: record.patientInfo?.country || ''};
  if (entry.role === 'interpreter') return {lang: entry.lang || entry.targetLang || (entry.dir === 'to_patient' ? patientLang : doctorLang), role: 'interpreter'};
  return {lang: doctorLang, role: entry.role === 'receptionist' ? 'receptionist' : 'doctor'};
}

async function openHistory(id) {
  speakQueueGen++;
  stopSpeakAll();
  const detail = $('#historyDetail');
  detail.hidden = false;
  detail.innerHTML = '<p class="empty">正在读取存档…</p>';
  detail.scrollTop = 0;
  $('#historyList').hidden = true;
  if ($('#historyPager')) $('#historyPager').hidden = true;
  $('#historyBack').hidden = false;
  try {
    const resp = await fetch('/api/history/' + encodeURIComponent(id));
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
    const record = data.record;
    const logs = record.log.filter(e => e.content);
    const names = {doctor: record.doctor?.name || '医生', patient: record.patientInfo?.name || '患者', interpreter: record.interpreter?.name || '译员', receptionist: '前台护士'};
    const mr = record.medicalRecord;
    const medical = mr ? `<h4>门诊病历</h4>${mr.epidemiology ? `<p><b>个人史与流行病学史：</b>${esc(formatEpiLine(mr.epidemiology))}</p>` : ''}${[
      ['主诉', 'chiefComplaint'], ['现病史', 'presentIllness'], ['既往史', 'pastHistory'], ['过敏史', 'allergies'],
      ...(mr.familyHistory !== undefined ? [['家族史', 'familyHistory']] : []),
      ...(mr.physicalExam !== undefined ? [['体格检查', 'physicalExam']] : []),
      ...(mr.auxiliaryExam !== undefined ? [['辅助检查', 'auxiliaryExam']] : []),
      ['初步诊断', 'diagnosis'], ['处理与医嘱', 'treatment'], ['补充说明', 'additionalNotes'],
    ].map(([label, key]) => `<p><b>${label}：</b>${esc(mr[key] || '未提及')}</p>`).join('')}<p class="desc">${esc(record.medicalRecord.disclaimer || '教学演练自动生成，不构成真实医疗记录。')}</p>` : '';
    detail.innerHTML = `
      <h3>${esc(record.patientInfo?.disease_info?.disease_type || '演练记录')} · ${esc(record.patientInfo?.name || '未知患者')}</h3>
      <div class="inputRow">
        <button id="historyReplay" class="primary" type="button">🔊 重新朗读全场（共 ${logs.length} 句）</button>
      </div>
      <p class="desc">原始音频不保存，朗读为按原角色音色逐句按序重新合成；历史记录不提供 Word 重新下载。</p>
      ${medical}
      <h4>对话原文</h4>
      ${logs.map((e, i) => `<div class="historyLine" data-line-index="${i}"><p><b>${esc(names[e.role] || e.role)}：</b>${esc(e.content)}</p><button class="ghost historySpeak" data-index="${i}" type="button">朗读</button></div>`).join('')}`;
    const replayBtn = $('#historyReplay');
    const idleLabel = `🔊 重新朗读全场（共 ${logs.length} 句）`;
    let replayActive = false;
    const clearSpeakingHighlight = () => {
      detail.querySelectorAll('.historyLine.speaking').forEach(el => el.classList.remove('speaking'));
    };
    replayBtn.onclick = () => {
      if (replayActive) {
        speakQueueGen++;
        stopSpeakAll();
        return;
      }
      if (!logs.length) return;
      unlockAudio();
      speakQueueGen++;
      stopSpeakAll();
      replayActive = true;
      const gen = speakQueueGen;
      replayBtn.textContent = `⏹ 正在合成第 1 / ${logs.length} 句…`;
      setTtsQueueHooks({
        onPlay(item) {
          if (item.gen !== gen) return;
          replayBtn.textContent = `⏹ 停止朗读（${item.seq} / ${logs.length}）`;
          clearSpeakingHighlight();
          const lineEl = detail.querySelector(`.historyLine[data-line-index="${item.seq - 1}"]`);
          if (lineEl) {
            lineEl.classList.add('speaking');
            lineEl.scrollIntoView({block: 'nearest', behavior: 'smooth'});
          }
        },
        onFinish() {
          replayActive = false;
          replayBtn.textContent = idleLabel;
          clearSpeakingHighlight();
        },
      });
      for (let i = 0; i < logs.length; i++) {
        const e = logs[i];
        const info = historySpeechInfo(record, e);
        const item = enqueueSpeak(e.content, info.lang, info.role, info.gender, info.country, true);
        if (item) item.seq = i + 1;
      }
    };
    detail.querySelectorAll('.historySpeak').forEach(btn => {
      btn.onclick = () => {
        unlockAudio();
        const e = logs[Number(btn.dataset.index)];
        const info = historySpeechInfo(record, e);
        speak(e.content, info.lang, info.role, info.gender, info.country);
      };
    });
  } catch (e) {
    detail.innerHTML = `<p class="empty">存档读取失败：${esc(e.message)}</p>`;
  }
}

async function loadScriptList() {
  const list = $('#libList');
  list.innerHTML = '<p class="empty">加载中…</p>';
  $('#libDetail').hidden = true;
  list.hidden = false;
  $('#libBack').hidden = true;
  try {
    const resp = await fetch('/api/scripts?' + libFilters());
    const data = await resp.json();
    if (!resp.ok) { list.innerHTML = '<p class="empty">' + (data.error || resp.status) + '</p>'; return; }
    if (!data.scripts.length) { list.innerHTML = '<p class="empty">没有符合条件的教学剧本。可在演练报告页点「⭐ 收藏入库」沉淀优质剧本。</p>'; return; }
    list.innerHTML = data.scripts.map(s => `
      <div class="libCard" data-id="${encodeURIComponent(s.id)}">
        <div class="libTitle">${s.title}</div>
        <div class="libMeta">${s.quality ? '🏅 优质剧本' : (s.scope === 'favorite' ? '⭐ 用户收藏' : '📚 标准剧本')}${s.dept ? ' · ' + s.dept : ''} · ${s.actCount} 幕 ${s.lineCount} 句 · 译员句 ${s.interpreterLines}${s.favorites > 1 ? ' · 收藏 ' + s.favorites + ' 次' : ''}</div>
        <div class="libActions"><button class="ghost libRead">📖 阅读</button><button class="ghost libReplay" ${s.interpreterLines ? '' : 'disabled'}>🎙 重放练习</button></div>
      </div>`).join('');
    list.querySelectorAll('.libCard').forEach(card => {
      const id = decodeURIComponent(card.dataset.id);
      card.querySelector('.libRead').onclick = () => openScript(id, false);
      card.querySelector('.libReplay').onclick = () => openScript(id, true);
    });
  } catch (e) {
    list.innerHTML = '<p class="empty">加载失败：' + e.message + '</p>';
  }
}

async function drawAndOpen() {
  try {
    const resp = await fetch('/api/scripts/draw?' + libFilters());
    const data = await resp.json();
    if (!resp.ok) { setStatus('分发失败：' + (data.error || resp.status)); return; }
    openScript(data.id, false);
    setStatus('已随机分发：' + data.title);
  } catch (e) { setStatus('分发失败：' + e.message); }
}

async function openScript(id, replay) {
  const resp = await fetch('/api/scripts/' + encodeURIComponent(id));
  const sc = await resp.json();
  if (!resp.ok) { setStatus('打开失败：' + (sc.error || resp.status)); return; }
  state.libraryScript = sc;
  $('#libList').hidden = true;
  $('#libBack').hidden = false;
  const detail = $('#libDetail');
  detail.hidden = false;
  // 标准剧本按幕组织；收藏剧本单幕平铺
  const acts = sc.acts || [{title: sc.title || '剧本内容', lines: sc.lines || []}];
  detail.innerHTML = `
    <h3 class="libHead">${sc.title} <span class="libScopeTag">${sc.quality ? '🏅 优质剧本' : (sc.scope === 'favorite' ? '⭐ 用户收藏' : '📚 标准剧本')}</span></h3>
    <p class="desc">${sc.dept || ''}${sc.topic ? ' · ' + sc.topic : ''} · 共 ${acts.length} 幕 · 译员句 ${sc.interpreterLines}</p>
    <div class="libReplayBar"><button id="replayBtn" class="primary" ${sc.interpreterLines ? '' : 'disabled'}>🎙 开始重放练习（译员句逐句翻译）</button><span class="desc">重放时：其他角色台词逐句展示，遇到译员台词由你翻译，提交后对照剧本原答案并按量规评分。</span></div>
    <div id="libActs">${acts.map((a, i) => `
      <div class="libAct"><h4>${a.title || ('第' + (i + 1) + '幕')}</h4>
      ${a.lines.map(l => l.type === 'stage'
        ? `<div class="libStage">${l.text}</div>`
        : `<div class="libLine ${l.role}"><span class="libSpeaker">${l.speaker}${l.action ? `（${l.action}）` : ''}</span><span class="libText">${l.text}</span></div>`).join('')}
      </div>`).join('')}
    </div>`;
  $('#replayBtn').onclick = () => startReplay(acts);
  detail.scrollTop = 0;
}

// 重放练习：逐句推进；译员句处暂停等用户翻译，提交后评分+对照剧本答案
function startReplay(acts) {
  const lines = acts.flatMap(a => a.lines.filter(l => l.type === 'line'));
  if (!lines.some(l => l.role === 'interpreter')) { setStatus('该剧本没有可练习的译员句。'); return; }
  state.replay = {lines, idx: 0, answers: []};
  renderReplay(true);
}

function renderReplay(resetScroll = false) {
  const rp = state.replay;
  const detail = $('#libDetail');
  const done = rp.idx >= rp.lines.length;
  const body = done
    ? `<div class="replayDone"><h3>练习完成</h3><p>共翻译 ${rp.answers.length} 句。${state.libraryScript.scope === 'favorite' ? `其中 ${rp.answers.filter(a => a.score).length} 句有 AI 评分。` : '标准剧本仅作对照，不打分。'}关闭本页回到列表可开始新的练习。</p>
       <div class="replaySummary">${rp.answers.map(a => `<div class="replayAns">原文：${a.original.slice(0, 80)}… → 你的译文：<b>${a.score ? a.score.percent + '/100' : '—'}</b> ${a.score && a.score.comment ? '· ' + a.score.comment.slice(0, 60) : ''}</div>`).join('')}</div></div>`
    : rp.lines.slice(rp.idx, rp.idx + 1).map(l => {
        if (l.role !== 'interpreter') {
          return `<div class="libLine ${l.role}"><span class="libSpeaker">${l.speaker}${l.action ? `（${l.action}）` : ''}</span><span class="libText">${l.text}</span></div>
            <div class="replayBar"><button id="replayNext" class="primary">下一句 ▶</button></div>`;
        }
        const prev = rp.lines.slice(0, rp.idx).reverse().find(x => x.role !== 'interpreter');
        return `<div class="libStage">🎙 译员台词——请把上一句翻译出来再对照：</div>
          <div class="replayTask"><div class="libSpeaker">${prev ? prev.speaker : ''}</div><div class="libText">${prev ? prev.text : '（无上文）'}</div></div>
          <textarea id="replayInput" rows="3" placeholder="在此输入你的译文…"></textarea>
          <div class="replayBar"><button id="replaySubmit" class="primary">提交译文</button><span class="desc">提交后显示剧本参考答案与 AI 评分</span></div>`;
      }).join('');
  const progressText = `进度：${Math.min(rp.idx + 1, rp.lines.length)} / ${rp.lines.length} 句`;
  if ($('#replayBody') && $('#replayProgress')) {
    // 局部更新内容与进度，避免整块重建 DOM 引起布局抖动或滚动跳转
    $('#replayProgress').textContent = progressText;
    $('#replayBody').innerHTML = body;
  } else {
    detail.innerHTML = `<h3 class="libHead">重放练习 · ${state.libraryScript.title}</h3>
      <p id="replayProgress" class="desc">${progressText}</p>
      <div id="replayBody">${body}</div>
      <div class="replayBar"><button id="replayQuit" class="ghost">结束练习</button></div>`;
    $('#replayQuit').onclick = () => { state.replay = null; loadScriptList(); };
  }
  if (done) { /* 完成态无后续事件 */ }
  else if (rp.lines[rp.idx].role !== 'interpreter') {
    $('#replayNext').onclick = () => { rp.idx += 1; renderReplay(false); };
  } else {
    $('#replaySubmit').onclick = () => submitReplayLine(rp.lines[rp.idx]);
    $('#replayInput').focus({preventScroll: true});
  }
  if (resetScroll) detail.scrollTop = 0;
}

async function submitReplayLine(line) {
  const text = $('#replayInput').value.trim();
  if (!text || state.replayBusy) return;
  state.replayBusy = true;
  $('#replaySubmit').disabled = true;
  const rp = state.replay;
  const prev = rp.lines.slice(0, rp.idx).reverse().find(x => x.role !== 'interpreter');
  try {
    const resp = await fetch('/api/score-line', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        original: prev ? prev.text : '',
        translation: text,
        scenario: 'consult', interpreterType: state.persona,
        doctorLanguage: '中文', patientLanguage: '英文',
        disease: state.libraryScript.topic || '',
        scope: state.libraryScript.scope || 'standard',
      }),
    });
    const data = await resp.json();
    rp.answers.push({original: prev ? prev.text : '', translation: text, scriptAnswer: line.text, score: data.score || null});
    // 展示：剧本参考答案 + 评分卡，然后推进
    const body = $('#replayBody');
    body.innerHTML = `
      <div class="libLine interpreter"><span class="libSpeaker">${line.speaker}（剧本参考答案）</span><span class="libText">${line.text}</span></div>
      <div class="libLine replayMine"><span class="libSpeaker">我的译文</span><span class="libText">${text}</span></div>
      ${data.score ? `<div class="replayScore">AI 评分 <b>${data.score.percent}/100</b> ${data.score.comment ? '· ' + data.score.comment : ''}${data.score.revision ? '<br>修改意见：' + data.score.revision : ''}</div>` : ''}
      ${data.skipped === 'standard_script' ? '<div class="desc">标准剧本仅作对照，不打分。</div>' : ''}
      <div class="replayBar"><button id="replayNext" class="primary">下一句 ▶</button></div>`;
    $('#replayNext').onclick = () => { rp.idx += 1; renderReplay(false); };
  } catch (e) {
    setStatus('评分失败：' + e.message);
    $('#replaySubmit').disabled = false;
  } finally {
    state.replayBusy = false;
  }
}

// ─── 启动 ───
// 自定义提示词启动前校验：缺占位符时明确列出，由用户确认是否继续
async function confirmCustomPrompts() {
  const custom = collectCustomPrompts();
  if (!custom) return true;
  const resp = await fetch('/api/prompts/check', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({scenario: $('#scenario').value, interpreterType: state.persona, customPrompts: custom}),
  });
  const data = await resp.json();
  if (!resp.ok) return true; // 校验接口不可用不阻断演练
  if (data.ok) return true;
  const lines = data.warnings.map(w => {
    const name = PROMPT_SECTIONS.find(s => s[0] === w.key)?.[1] || w.key;
    return `${name}：缺少 ${w.missing.join('、')}`;
  }).join('\n');
  return window.confirm('自定义系统提示词缺少以下占位符，可能丢失关键信息：\n\n' + lines + '\n\n是否仍要继续演练？');
}

$('#startBtn').onclick = async () => {
  if (state.mode === 'library') return; // 剧本研练不走演练启动
  unlockAudio();
  if (!(await confirmCustomPrompts())) {
    setStatus('已取消：请先补全占位符，或点击「恢复默认提示词」。');
    return;
  }
  resetStage();
  $('#startBtn').disabled = true;
  $('#stopBtn').hidden = state.mode !== 'auto'; // 模式1 演练中显示"中止演练"
  setStatus(state.mode === 'auto' ? '多智能体演练进行中…' : state.mode === 'drill' ? '生成患者与医生开场…' : '生成患者设定…');
  (state.mode === 'auto' ? startAuto() : state.mode === 'drill' ? startDrill() : startM2()).catch(e => {
    const m = friendlyError(e.message);
    setStatus('出错：' + m);
    showAlert('出错：' + m);
    $('#startBtn').disabled = false;
    $('#stopBtn').hidden = true;
  });
};

// 模式1 中止：协作式终止——服务端当前步骤收尾后照常产出部分报告与存档
$('#stopBtn').onclick = async () => {
  if (!state.autoRunId) return;
  $('#stopBtn').disabled = true;
  setStatus('正在中止演练，生成已完成部分的报告…');
  const resp = await fetch('/api/auto/stop', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({runId: state.autoRunId}),
  });
  if (!resp.ok) {
    setStatus('中止失败：' + await respError(resp));
    $('#stopBtn').disabled = false;
  }
  // 成功后由 SSE 的 done 事件（stopped=user_abort）收尾：渲染报告、复位按钮
};

// 模式3 中止：随时终止并结算已完成部分（报告 + 剧本导出）
$('#stopDrillBtn').onclick = async () => {
  if (!state.sessionId || state.running) return;
  $('#stopDrillBtn').disabled = true;
  try {
    const resp = await fetch('/api/drill/finish', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({sessionId: state.sessionId}),
    });
    const data = await resp.json();
    if (!resp.ok) { setStatus('中止失败：' + (data.error || resp.status)); return; }
    setStatus(`已中止演练（保留 ${data.rounds || 0} 句进度），报告与剧本已生成`);
    state.lastPairs = data.pairs || [];
    state.medicalRecord = data.medicalRecord || null;
    renderReport(data.report);
    renderFeedback(data.feedback);
    showExport(data.exportId);
    state.sessionId = null;
    state.pending = null;
    $('#inputBox').hidden = true;
    $('#startBtn').disabled = false;
  } finally {
    $('#stopDrillBtn').disabled = false;
  }
};

init().catch(e => { $('#modelBadge').textContent = '初始化失败：' + e.message; });
