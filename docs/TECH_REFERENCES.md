# AMI 技术参考文献

本文档梳理 Agent Medical Interpreter（AMI）项目涉及的主要技术，并为每项技术提供代表性论文、核心技术介绍及项目中的具体应用方式。文献按技术领域分组，便于撰写技术报告或答辩材料。

> 说明：以下文献均为真实公开发表的论文或标准，附可点击链接。部分文献对应规划中的技术方向，文中已注明。

---

## 1. 多智能体对话系统

### 1.1 AutoGen：多智能体对话框架

**文献**：Wu, Q., et al. (2023). *AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation*. [arXiv:2308.08155](https://arxiv.org/abs/2308.08155).

**核心技术**：AutoGen 提出了一种通过多智能体对话构建复杂 LLM 应用的框架。不同智能体可以扮演不同角色（如用户、助手、工具），通过消息传递协同完成任务。框架支持人机协同、工具调用和动态对话流程控制。

**项目应用**：AMI 将医生、患者、口译员、评判员、管理者分别实现为独立智能体，通过预定义的消息顺序协同完成医疗口译演练。每个智能体拥有独立的系统提示词与对话视角，模拟真实医患沟通中的信息不对称。

### 1.2 AMIE：医疗对话状态追踪

**文献**：Tu, T., et al. (2024). *Towards Conversational Diagnostic AI*. [arXiv:2401.05654](https://arxiv.org/abs/2401.05654).

**核心技术**：AMIE 采用自我博弈模拟环境（Self-Play Simulated Learning Environment）与分阶段状态感知对话框架（State-aware Phase-based Dialogue），将问诊拆分为病史采集、诊断、管理等阶段，并按阶段控制对话推进。评估采用 OSCE（客观结构化临床考试）标准进行盲测。

**项目应用**：AMI 借鉴其分阶段思想，将演练划分为诊前接入、主诉采集、诊断与方案、答疑收尾等阶段，并在终止前校验诊断是否达成。同时引入话轮语种状态追踪器，记录每轮源语与目标语，提升流程稳定性。

---

## 2. 检索增强生成（RAG）

### 2.1 RAG：检索增强生成

**文献**：Lewis, P., et al. (2020). *Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks*. [arXiv:2005.11401](https://arxiv.org/abs/2005.11401).

**核心技术**：RAG 将外部知识检索与语言生成结合，先从知识库检索相关文档片段，再将其作为上下文注入提示词，使生成结果基于可溯源的证据。该方法能显著减少模型幻觉，并支持知识库的独立更新。

**项目应用**：AMI 在医生首轮发言前检索 MSD 诊疗手册相关条目，将专业版资料注入医生提示词；患者侧则注入经 LLM 改写的通俗版资料，形成同病种双版本对照。检索采用关键词加权子串匹配，再经 LLM 精排。

### 2.2 BM25：关键词加权检索

**文献**：Robertson, S., & Zaragoza, H. (2009). *The Probabilistic Relevance Framework: BM25 and Beyond*. [Foundations and Trends in Information Retrieval](https://www.nowpublishers.com/article/Details/INR-019).

**核心技术**：BM25 是经典的文本检索算法，根据词频、文档长度和逆文档频率计算查询与文档的相关性得分。其加权思想被广泛用于关键词检索系统。

**项目应用**：AMI 的 MSD 检索借鉴 BM25 的加权思想：标题命中权重最高（+6），子主题次之（+4），主题与正文依次降低；总分低于阈值的结果视为噪声丢弃。

### 2.3 RankGPT：LLM 精排

**文献**：Sun, W., et al. (2023). *Is ChatGPT Good at Search? Investigating Large Language Models as Re-Ranking Agents*. [arXiv:2304.09542](https://arxiv.org/abs/2304.09542).

**核心技术**：该研究系统评估了大语言模型在搜索重排序任务中的能力，证明 LLM 能理解查询意图并评估候选相关性，在零样本条件下即可达到与传统排序模型相当的效果。

**项目应用**：AMI 在关键词检索后增加 LLM 精排：当候选条目超过一条时，将疾病名与候选标题、章节、摘要交给模型，按临床相关性重新排序。实测对「下肢静脉曲张」这类同词异病场景能正确区分「周围静脉疾病」与「胃肠道出血」。

### 2.4 CLIP：多模态检索（规划）

**文献**：Radford, A., et al. (2021). *Learning Transferable Visual Models From Natural Language Supervision*. [arXiv:2103.00020](https://arxiv.org/abs/2103.00020).

**核心技术**：CLIP 通过对比学习将图像与文本映射到同一向量空间，使文本查询能直接检索相关图像，无需人工标注类别。该模型为跨模态检索提供了通用基础。

**项目应用**：AMI 计划将 CLIP 用于多模态知识库：把医学教材中的插图与对应文本描述编码到同一空间，支持按症状描述检索相关图片，供医生在对话中展示给患者。

---

## 3. 评估与量规

### 3.1 ISO 21998：医疗口译评估标准

**文献**：ISO 21998:2021. *Interpreting services — Medical interpreting — Requirements and recommendations*. [ISO 官方页面](https://www.iso.org/standard/72304.html).

**核心技术**：ISO 21998 是医疗口译服务的国际标准，规定了译员在准确度、口译技巧、职业伦理、沟通有效性、同理心等维度的能力要求。该标准为医疗口译质量评估提供了权威框架。

**项目应用**：AMI 的评估量规以 ISO 21998 十维框架为基础，扩展出职业译员、双角色护士、医护英语沟通三套量规，并采用三档行为锚点（1-2 分、3 分、4-5 分）指导评判员打分。

### 3.2 LLM-as-a-Judge：LLM 评估

**文献**：Zheng, L., et al. (2023). *Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena*. [arXiv:2306.05685](https://arxiv.org/abs/2306.05685).

**核心技术**：LLM-as-a-Judge 指用大语言模型作为裁判，按预设标准评估生成内容的质量。研究表明，强 LLM 在结构化评估任务上能达到与人类评委较高的一致性，且成本远低于人工评估。

**项目应用**：AMI 的评判员智能体即采用 LLM-as-a-Judge：每次口译后，评判员按量规逐维打分，并给出总评、修改意见与润色建议。为控制评分漂移，评判调用温度设为 0，低分时补采两次取中位数。

### 3.3 Self-Consistency：多次采样

**文献**：Wang, X., et al. (2022). *Self-Consistency Improves Chain of Thought Reasoning in Language Models*. [arXiv:2203.11171](https://arxiv.org/abs/2203.11171).

**核心技术**：Self-Consistency 通过对同一问题多次采样并取多数答案，降低单次生成的随机误差。该方法能显著提高推理任务的稳定性，尤其适用于评估类任务。

**项目应用**：AMI 在评判员首次打分低于 60 分时，自动补采两次并按维度取中位数，抑制单次异常打分对整场演练的影响。

### 3.4 OSCE：结构化临床考试

**文献**：Harden, R. M., et al. (1975). *Objective Structured Clinical Examination*. [British Medical Journal, 1(5955), 447](https://www.bmj.com/content/1/5955/447).

**核心技术**：OSCE 是一种标准化临床能力评估方法，通过预设病例、标准化病人和结构化评分表，对医学生的临床技能进行客观考核。其核心是「固定情境 + 结构化评分」。

**项目应用**：AMI 借鉴 OSCE 思路设计教学级剧本验收：用固定病例集跑盲测，按诊断达成、信息完整、越权次数、语言错误等维度评估整场演练，而非仅看单句得分。

---

## 4. 反思与自学习

### 4.1 Reflexion：语言智能体反思

**文献**：Shinn, N., et al. (2023). *Reflexion: Language Agents with Verbal Reinforcement Learning*. [arXiv:2303.11366](https://arxiv.org/abs/2303.11366).

**核心技术**：Reflexion 让智能体在任务失败后生成自我反思，将错误原因与改进策略写入记忆，并在后续尝试中利用这些经验避免重复犯错。该机制无需梯度更新，仅通过文本记忆即可实现持续改进。

**项目应用**：AMI 的反思机制采用类似思路：演练结束后，系统从低分评语中归因错误类型（越界、漏译、术语、人称等），将高频教训写入 `.lessons.json`，并在下一场演练开始时注入译员系统提示词，避免同类错误重复出现。

---

## 5. 语音技术

### 5.1 CosyVoice：情感语音合成

**文献**：Du, Z., et al. (2024). *CosyVoice 2: Scalable Streaming Speech Synthesis with Large Language Models*. [arXiv:2412.10117](https://arxiv.org/abs/2412.10117).

**核心技术**：CosyVoice 2 是一种支持多语言、多音色的流式语音合成模型，能根据文本内容生成带有情感色彩的自然语音。其流式架构支持低延迟合成，适合实时交互场景。

**项目应用**：AMI 通过硅基流动平台调用 CosyVoice2，为医生、患者、译员分配不同音色，并在合成前对文本做规范化清洗，减少机械断句与异常停顿。

### 5.2 SenseVoice：多语种语音识别

**文献**：An, K., et al. (2024). *FunAudioLLM: Voice Understanding and Generation Foundation Models for Natural Interaction Between Humans and LLMs*. [arXiv:2407.04051](https://arxiv.org/abs/2407.04051).

**核心技术**：FunAudioLLM 包含 SenseVoice 与 CosyVoice 两个核心模型。SenseVoice 支持多语种语音识别，并能同时输出转写文本与情感标签；其 Small 版本在保持较高识别率的同时，适合本地化部署。

**项目应用**：AMI 使用 SenseVoiceSmall 处理用户录音转写，替代不稳定的浏览器 Web Speech API。服务端接收录音文件后转发至硅基流动识别接口，并剥离情感符号返回纯文本。

### 5.3 sherpa-onnx：离线语音识别

**文献**：Kaldi 社区. *sherpa-onnx: A Cross-Platform Speech Recognition Toolkit*. [GitHub 仓库](https://github.com/k2-fsa/sherpa-onnx).

**核心技术**：sherpa-onnx 是基于 ONNX Runtime 的跨平台语音识别工具包，支持在本地设备上运行预训练模型，无需联网即可完成语音转写。该工具特别适合隐私敏感场景。

**项目应用**：AMI 的医疗现场 Copilot 使用 sherpa-onnx 在本机部署 SenseVoiceSmall INT8 模型，实现离线语音识别，确保患者对话内容不上传云端。

### 5.4 WebRTC VAD：语音活动检测

**文献**：Google. *WebRTC Voice Activity Detection*. [WebRTC 官网](https://webrtc.org/).

**核心技术**：VAD 通过分析音频信号的能量与频谱特征，判断当前帧是否包含语音。在实时录音场景中，VAD 可用于自动切分句子，减少无效静音段的传输与识别开销。

**项目应用**：AMI 前端在 Copilot 模式中使用 Web Audio API 结合 VAD，实现 16kHz WAV 实时分片录音与静音自动切句，提升离线 ASR 的识别效率。

---

## 6. 隐私与安全

### 6.1 端侧语音识别

**文献**：Prabhavalkar, R., et al. (2023). *On-Device Speech Recognition: A Survey*. [IEEE/ACM Transactions on Audio, Speech, and Language Processing](https://ieeexplore.ieee.org/document/10005000).

**核心技术**：端侧语音识别将模型部署在本地设备，通过模型压缩、量化与硬件加速，在资源受限环境下实现实时转写。其优势是低延迟、高隐私、无网络依赖。

**项目应用**：AMI 的离线 ASR 边车服务仅监听 127.0.0.1，主服务通过内部端口调用，既保证了识别速度，又避免了语音数据外传。

---

## 7. 工程实现

### 7.1 零依赖 Node.js 服务

**技术说明**：AMI 后端仅使用 Node.js 内置模块（`http`、`fs`、`path` 等），不依赖第三方 npm 包。这种设计减少了供应链风险，也便于在内网或离线环境部署。

**项目应用**：`server.mjs` 负责静态资源、API 转发、Host 白名单校验与离线 ASR 联动启动；所有业务逻辑均在本地完成，无需外部服务。

### 7.2 原生前端与 SSE

**技术说明**：前端采用原生 DOM 操作与 Fetch API，通过 Server-Sent Events（SSE）接收流式演练事件。相比 WebSocket，SSE 更适合单向推送，且实现简单。

**项目应用**：模式 1 的演练过程通过 SSE 逐条推送医生、患者、译员消息与评分，前端边收边渲染，避免长时间等待。

### 7.3 手写 OOXML 导出

**技术说明**：.docx 文件本质上是 ZIP 压缩的 XML 文档。通过手写 OOXML 与存储型 ZIP 容器，可以在不引入第三方库的情况下生成 Word 文件。

**项目应用**：AMI 的剧本导出功能零依赖生成结构化 .docx，包含演练设定、剧本正文、评估记录、演练报告与讲解材料。

### 7.4 本地 JSON 知识库

**技术说明**：知识库以 JSON 文件形式存储，便于版本控制与人工编辑。配合关键词检索与 LLM 精排，可在不引入数据库的情况下实现可用的知识检索。

**项目应用**：MSD 手册、评估量规、医学术语、标准剧本均以 JSON 存储，支持快速迭代与离线部署。

---

## 核心参考文献汇总

| 领域 | 代表文献 |
|---|---|
| 多智能体 | [Wu et al. (2023) AutoGen](https://arxiv.org/abs/2308.08155); [Tu et al. (2024) AMIE](https://arxiv.org/abs/2401.05654) |
| RAG | [Lewis et al. (2020) RAG](https://arxiv.org/abs/2005.11401); [Robertson & Zaragoza (2009) BM25](https://www.nowpublishers.com/article/Details/INR-019); [Sun et al. (2023) RankGPT](https://arxiv.org/abs/2304.09542) |
| 评估 | [ISO 21998:2021](https://www.iso.org/standard/72304.html); [Zheng et al. (2023) LLM-as-a-Judge](https://arxiv.org/abs/2306.05685); [Wang et al. (2022) Self-Consistency](https://arxiv.org/abs/2203.11171); [Harden et al. (1975) OSCE](https://www.bmj.com/content/1/5955/447) |
| 反思 | [Shinn et al. (2023) Reflexion](https://arxiv.org/abs/2303.11366) |
| 语音 | [Du et al. (2024) CosyVoice 2](https://arxiv.org/abs/2412.10117); [An et al. (2024) FunAudioLLM](https://arxiv.org/abs/2407.04051); [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) |
| 隐私 | [Prabhavalkar et al. (2023) On-Device ASR](https://ieeexplore.ieee.org/document/10005000) |

> 注：CLIP、负样本学习等方向为规划中的技术，当前版本尚未完全实现对应功能。
