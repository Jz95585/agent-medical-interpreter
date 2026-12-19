#!/usr/bin/env python3
"""
下载 NIH HuBMAP Human Reference Atlas 开源 3D 人体器官模型（CC-BY 4.0, 原生 .glb）
以及 Google <model-viewer> 本地渲染组件（零外网 CDN 依赖，支持断点跳过）。
输出：
  - project_new/public/vendor/model-viewer.min.js
  - project_new/public/kb-models/*.glb
  - project_new/data/models-3d.json
"""
import concurrent.futures
import json
import os
import struct
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODEL_DIR = ROOT / "public" / "kb-models"
VENDOR_DIR = ROOT / "public" / "vendor"
OUT_JSON = ROOT / "data" / "models-3d.json"

MODEL_VIEWER_URLS = [
    "https://cdn.jsdelivr.net/npm/@google/model-viewer@4.0.0/dist/model-viewer.min.js",
    "https://unpkg.com/@google/model-viewer@4.0.0/dist/model-viewer.min.js",
]

# 15 个高频临床核心器官（NIH HuBMAP Human Reference Atlas, CC-BY 4.0）
ORGANS = [
    {
        "id": "3d_heart",
        "file": "heart.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/heart-female/v1.3/assets/3d-vh-f-heart.glb",
        "title": "心脏 3D 解剖模型",
        "enTitle": "Human Heart (3D Reference Organ)",
        "dept": ["心血管内科", "心脏外科", "急诊科"],
        "category": "anatomy",
        "visualDescription": "人体心脏三维立体结构，清晰展示心房、心室、主动脉弓、肺动脉干及冠脉走行的空间方位，可 360° 旋转缩放。",
        "patientExplainZh": "这是心脏的三维模型，您可以转动看清左心房、左心室、主动脉以及给心脏供血的冠状动脉位置，方便理解房颤、心梗或支架手术。",
        "patientExplainEn": "This 3D heart model lets you rotate and see the chambers, major blood vessels, and coronary arteries, helping explain conditions like atrial fibrillation or blocked arteries.",
        "interpreterTip": "配合旋转指向解释左/右心房（atrium）、心室（ventricle）、主动脉（aorta）和冠状动脉（coronary artery），避免患者混淆腔室与血管。",
        "keywords": ["心脏", "心房", "心室", "房颤", "心房颤动", "心梗", "心肌梗死", "冠心病", "冠状动脉", "主动脉", "瓣膜", "支架", "heart", "cardiac", "coronary", "atrial fibrillation", "myocardial infarction"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.3) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_kidney",
        "file": "kidney.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/kidney-female-left/v1.3/assets/3d-vh-f-kidney-l.glb",
        "title": "肾脏 3D 解剖模型",
        "enTitle": "Human Kidney (3D Reference Organ)",
        "dept": ["泌尿外科", "肾内科"],
        "category": "anatomy",
        "visualDescription": "人体肾脏三维模型，呈现肾实质轮廓、肾门血管入口及肾盂出口空间关系，适合向患者直观讲解肾结石、肾积水与肾功能检查。",
        "patientExplainZh": "这是肾脏的三维模型，形状像一颗大蚕豆。中间凹进去的部位叫肾门，血管和排尿的管道都从这里进出；结石卡在出口附近就容易引起肾积水和剧痛。",
        "patientExplainEn": "This 3D kidney model shows the bean-shaped organ and the hilum where blood vessels and the urinary duct connect—helpful for explaining kidney stones or hydronephrosis.",
        "interpreterTip": "讲解肾结石/肾积水时可结合指向肾门（renal hilum）和肾盂（renal pelvis），将专业词通俗化为“过滤尿液的出口”。",
        "keywords": ["肾脏", "肾结石", "肾绞痛", "肾积水", "肾炎", "肾功能", "血尿", "肾盂", "泌尿", "kidney", "renal", "nephrolithiasis", "hydronephrosis", "hematuria"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.3) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_ureter",
        "file": "ureter.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/ureter-female-left/v1.2/assets/3d-vh-f-ureter-l.glb",
        "title": "输尿管 3D 解剖模型",
        "enTitle": "Human Ureter (3D Reference Organ)",
        "dept": ["泌尿外科", "急诊科"],
        "category": "anatomy",
        "visualDescription": "输尿管三维细长管状结构与生理狭窄弯曲形态，直观演示肾结石下移嵌顿的解剖基础。",
        "patientExplainZh": "这根细长的管道就是连接肾脏和膀胱的输尿管，管腔很细且有三处天然变窄的地方，小石头掉下来最容易卡在这些位置引起一阵阵绞痛。",
        "patientExplainEn": "This slender 3D tube is the ureter connecting your kidney to your bladder. Because it is very narrow, a small kidney stone can get stuck here and cause sharp waves of pain.",
        "interpreterTip": "区分 ureter（输尿管，肾到膀胱）与 urethra（尿道，膀胱到体外），口译时切忌混用。",
        "keywords": ["输尿管", "输尿管结石", "尿路结石", "肾绞痛", "排石", "碎石", "泌尿系结石", "ureter", "ureteral stone", "renal colic"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.2) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_bladder",
        "file": "bladder.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/urinary-bladder-female/v1.2/assets/3d-vh-f-urinary-bladder.glb",
        "title": "膀胱 3D 解剖模型",
        "enTitle": "Urinary Bladder (3D Reference Organ)",
        "dept": ["泌尿外科", "妇产科"],
        "category": "anatomy",
        "visualDescription": "膀胱三维立体模型，展示储尿囊腔形态、输尿管开口方向及膀胱颈位置，适合解释尿路感染、膀胱癌与排尿异常。",
        "patientExplainZh": "这是位于小腹深处储存尿液的膀胱。尿液从上方输尿管流进来，满的时候经下方尿道排出；发炎、结石或肿瘤常引起尿频、尿急或血尿。",
        "patientExplainEn": "This 3D model shows the urinary bladder in your lower abdomen that stores urine before it exits through the urethra—useful for explaining UTIs, urgency, or bladder conditions.",
        "interpreterTip": "膀胱（bladder）常与胆囊（gallbladder）在英文口译中听混，务必清晰区分。",
        "keywords": ["膀胱", "膀胱炎", "膀胱癌", "尿频", "尿急", "尿痛", "尿路感染", "血尿", "导尿", "bladder", "urinary", "cystitis", "UTI"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.2) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_prostate",
        "file": "prostate.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/prostate-male/v1.2/assets/3d-vh-m-prostate.glb",
        "title": "前列腺 3D 解剖模型",
        "enTitle": "Human Prostate (3D Reference Organ)",
        "dept": ["泌尿外科", "男科"],
        "category": "anatomy",
        "visualDescription": "男性前列腺三维立体结构，展示其包绕尿道起始段的栗子状形态，便于解释前列腺增生排尿困难及前列腺炎。",
        "patientExplainZh": "前列腺位于膀胱正下方、大小像一颗栗子，正好包在排尿管道外面。年纪大了增生肥大时就会挤压尿道，导致夜尿多、排尿费力或尿流变细。",
        "patientExplainEn": "This 3D model shows the walnut-sized prostate gland sitting just below the bladder around the urinary channel. When enlarged, it can squeeze urine flow and cause frequent nighttime urination.",
        "interpreterTip": "英文 prostate（前列腺）与 prostrate（俯卧/精疲力竭）拼读极近，发音与听译需格外留意。",
        "keywords": ["前列腺", "前列腺增生", "前列腺炎", "前列腺癌", "排尿困难", "夜尿", "PSA", "prostate", "BPH", "prostatitis"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.2) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_trachea",
        "file": "trachea.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/trachea-female/v1.0/assets/3d-vh-f-trachea.glb",
        "title": "气管与主支气管 3D 模型",
        "enTitle": "Trachea & Main Bronchi (3D Reference Organ)",
        "dept": ["呼吸内科", "胸外科", "麻醉科"],
        "category": "anatomy",
        "visualDescription": "气管与左右主支气管分叉三维立体结构，清晰呈现气道管腔与分叉角度，适合讲解哮喘、慢阻肺、支气管镜及气管插管。",
        "patientExplainZh": "这是您吸进空气的主管道——气管，向下分成左右两条主支气管进入两边的肺。哮喘或慢阻肺发作时，这些气道会发炎变窄，所以会觉得喘和胸闷。",
        "patientExplainEn": "This 3D model shows the windpipe (trachea) splitting into the left and right main airways (bronchi). In asthma or COPD, these tubes narrow and become inflamed, causing wheezing.",
        "interpreterTip": "向患者解释时，trachea 可通俗译为“气管/气道主干（windpipe）”，bronchi 为“支气管（airway branches）”。",
        "keywords": ["气管", "支气管", "哮喘", "慢阻肺", "咳嗽", "喘息", "气道", "支气管镜", "气管插管", "trachea", "bronchus", "bronchi", "asthma", "COPD", "airway"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.0) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_larynx",
        "file": "larynx.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/larynx-female/v1.0/assets/3d-vh-f-larynx.glb",
        "title": "喉部 3D 解剖模型",
        "enTitle": "Human Larynx (3D Reference Organ)",
        "dept": ["耳鼻喉科", "头颈外科", "麻醉科"],
        "category": "anatomy",
        "visualDescription": "人体喉部软骨支架与声门区三维模型，便于向患者说明声音嘶哑、急性喉炎、声带息肉及喉镜检查。",
        "patientExplainZh": "这是喉咙里发声和保护气道的喉部结构，声带就藏在里面。发炎水肿或长了小结息肉时，声音就会变沙哑，吞咽或说话也可能感到异物感。",
        "patientExplainEn": "This 3D larynx model shows the voice box that houses your vocal cords and protects your airway—helpful for explaining hoarseness, laryngitis, or a laryngoscopy exam.",
        "interpreterTip": "区分 pharynx（咽）与 larynx（喉/voice box），涉及声音嘶哑或喉镜时用 larynx。",
        "keywords": ["喉", "喉部", "声带", "声音嘶哑", "喉炎", "喉镜", "咽喉", "吞咽", "larynx", "vocal cord", "laryngitis", "hoarseness"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.0) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_liver",
        "file": "liver.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/liver-female/v1.2/assets/3d-vh-f-liver.glb",
        "title": "肝脏 3D 解剖模型",
        "enTitle": "Human Liver (3D Reference Organ)",
        "dept": ["消化内科", "肝胆外科", "感染科"],
        "category": "anatomy",
        "visualDescription": "人体肝脏左右叶三维立体轮廓与脏面凹陷结构，适合向患者讲解脂肪肝、肝炎、肝硬化、肝功能与肝胆超声。",
        "patientExplainZh": "这是位于右上腹、肋骨下方的肝脏，分左右两叶，负责解毒、代谢药物和分泌胆汁。脂肪肝、肝炎或长期服药都可能需要监测肝功能和肝脏超声。",
        "patientExplainEn": "This 3D liver model shows the large organ under your right rib cage that processes nutrients, filters medications, and produces bile—useful when discussing fatty liver, hepatitis, or liver tests.",
        "interpreterTip": "肝相关词根多为 hepat-（如 hepatitis 肝炎、hepatic 肝脏的），口译给患者时可直接说 liver。",
        "keywords": ["肝脏", "肝", "肝炎", "脂肪肝", "肝硬化", "肝功能", "转氨酶", "黄疸", "胆汁", "liver", "hepatic", "hepatitis", "cirrhosis"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.2) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_pancreas",
        "file": "pancreas.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/pancreas-female/v1.2/assets/3d-vh-f-pancreas.glb",
        "title": "胰腺 3D 解剖模型",
        "enTitle": "Human Pancreas (3D Reference Organ)",
        "dept": ["消化内科", "内分泌科", "肝胆外科"],
        "category": "anatomy",
        "visualDescription": "胰腺头、体、尾三维立体形态，适合向患者直观解释糖尿病胰岛素分泌机制以及急性胰腺炎上腹痛。",
        "patientExplainZh": "胰腺横卧在胃的后方，一方面分泌消化液帮我们消化油腻食物，另一方面里面的胰岛细胞负责分泌胰岛素来控制血糖。",
        "patientExplainEn": "This 3D pancreas sits behind your stomach. It produces digestive enzymes and makes insulin to keep your blood sugar under control.",
        "interpreterTip": "讲糖尿病时需把“胰岛（islets）”和“胰腺（pancreas）”的关系简明交代清楚。",
        "keywords": ["胰腺", "胰腺炎", "胰岛", "胰岛素", "糖尿病", "血糖", "消化酶", "pancreas", "pancreatitis", "insulin", "diabetes"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.2) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_spleen",
        "file": "spleen.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/spleen-female/v1.3/assets/3d-vh-f-spleen.glb",
        "title": "脾脏 3D 解剖模型",
        "enTitle": "Human Spleen (3D Reference Organ)",
        "dept": ["血液科", "普外科", "急诊科"],
        "category": "anatomy",
        "visualDescription": "位于左上腹的脾脏三维立体结构，展示其表面形态与脾门位置，适合讲解脾肿大、外伤脾破裂及血液系统免疫功能。",
        "patientExplainZh": "脾脏藏在左上腹肋骨后方，像人体的血液过滤站和免疫卫士。肝硬化、某些血液病可能引起脾脏肿大，腹部撞击伤也要警惕脾脏出血。",
        "patientExplainEn": "This 3D spleen sits under your upper left ribs and helps filter old blood cells and fight infections—useful for explaining an enlarged spleen or abdominal trauma checks.",
        "interpreterTip": "注意中医“脾虚/脾阳虚”是指消化运化功能，不能和西医解剖实体脾脏（spleen）直接画等号，需做文化与医学概念桥接。",
        "keywords": ["脾脏", "脾", "脾肿大", "脾大", "脾破裂", "血液", "左上腹", "spleen", "splenomegaly"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.3) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_large_intestine",
        "file": "large_intestine.glb",
        "url": "https://cdn.jsdelivr.net/gh/hubmapconsortium/ccf-3d-reference-object-library@main/VH_Female/v1.0/SBU_F_Intestine_Large_v1.0.glb",
        "title": "大肠与结肠 3D 解剖模型",
        "enTitle": "Large Intestine / Colon (3D Reference Organ)",
        "dept": ["消化内科", "胃肠外科"],
        "category": "anatomy",
        "visualDescription": "大肠与结肠全段（盲肠、升结肠、横结肠、降结肠、乙状结肠及直肠）三维立体走形，适合向患者演示肠镜检查路径、息肉切除与阑尾位置。",
        "patientExplainZh": "这是围绕在腹部外圈的大肠（结肠与直肠），负责吸收水分形成大便。做肠镜时，细软的镜头会从下方顺着这条通道往里看，排查炎症、息肉或出血点。",
        "patientExplainEn": "This 3D model shows the full path of your large intestine (colon and rectum). During a colonoscopy, a thin flexible camera travels along this path to check for polyps or inflammation.",
        "interpreterTip": "结肠镜（colonoscopy）和息肉（polyp）讲解时配合手指沿升/横/降结肠走形，可极大缓解患者对肠镜的恐惧。",
        "keywords": ["大肠", "结肠", "直肠", "肠镜", "结肠镜", "息肉", "阑尾", "阑尾炎", "便秘", "腹泻", "便血", "colon", "large intestine", "colonoscopy", "polyp", "appendicitis"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.0) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_small_intestine",
        "file": "small_intestine.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/small-intestine-female/v1.2/assets/3d-vh-f-small-intestine.glb",
        "title": "小肠 3D 解剖模型",
        "enTitle": "Small Intestine (3D Reference Organ)",
        "dept": ["消化内科", "普外科"],
        "category": "anatomy",
        "visualDescription": "盘曲于腹腔中部的小肠三维立体走形，展示其巨大吸收面积与肠袢排列，便于解释营养吸收、乳糜泻、肠梗阻及肠炎。",
        "patientExplainZh": "小肠盘绕在肚子中间，全长有好几米，是人体吸收食物营养和大多数口服药物的主要场所；感染、麸质过敏或梗阻都会引起腹痛腹胀。",
        "patientExplainEn": "This 3D model shows the coiled small intestine in the center of your abdomen, where most nutrients and oral medications are absorbed.",
        "interpreterTip": "涉及无麸质饮食/乳糜泻（celiac disease）或肠梗阻（bowel obstruction）时，可借此图直观解释小肠吸收与通畅的重要性。",
        "keywords": ["小肠", "十二指肠", "肠梗阻", "肠炎", "消化", "吸收", "乳糜泻", "腹痛", "腹胀", "small intestine", "bowel", "celiac"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.2) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_knee",
        "file": "knee.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/knee-female-left/v1.3/assets/3d-vh-f-knee-l.glb",
        "title": "膝关节 3D 解剖模型",
        "enTitle": "Human Knee Joint (3D Reference Organ)",
        "dept": ["骨科", "运动医学科", "康复科"],
        "category": "anatomy",
        "visualDescription": "膝关节骨骼对合三维模型（股骨下端、胫骨平台与髌骨空间关系），适合向患者解释骨关节炎、半月板损伤、韧带拉伤与关节置换。",
        "patientExplainZh": "这是膝关节的三维骨性结构，由大腿骨、小腿骨和前面的膝盖骨组成。软骨磨损（骨关节炎）或中间的半月板、韧带拉伤，都会让您上下楼梯时膝盖发痛。",
        "patientExplainEn": "This 3D knee model shows how the thigh bone, shin bone, and kneecap meet—helping explain osteoarthritis cartilage wear, meniscus tears, or ligament injuries.",
        "interpreterTip": "膝关节常见词：髌骨（kneecap/patella）、软骨（cartilage）、半月板（meniscus）、韧带（ligament）。",
        "keywords": ["膝关节", "膝盖", "关节炎", "骨关节炎", "半月板", "韧带", "髌骨", "骨折", "骨科", "knee", "osteoarthritis", "meniscus", "ligament", "joint"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.3) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_uterus",
        "file": "uterus.glb",
        "url": "https://cdn.humanatlas.io/digital-objects/ref-organ/uterus-female/v1.2/assets/3d-vh-f-uterus.glb",
        "title": "子宫 3D 解剖模型",
        "enTitle": "Human Uterus (3D Reference Organ)",
        "dept": ["妇产科"],
        "category": "anatomy",
        "visualDescription": "女性子宫三维立体模型，展示子宫体、子宫底及宫颈方向，适合向患者直观讲解子宫肌瘤、妊娠孕育、宫颈筛查及盆腔超声。",
        "patientExplainZh": "这是倒梨形的子宫，位于下腹部盆腔中央，下方开口连接宫颈。做妇科超声、宫颈筛查或解释子宫肌瘤、孕期变化时，都可以结合这个立体结构来看。",
        "patientExplainEn": "This 3D model shows the pear-shaped uterus in the lower pelvis and its lower opening (the cervix)—useful for discussing fibroids, pregnancy, or pelvic ultrasound findings.",
        "interpreterTip": "注意区分 uterus（子宫）、cervix（宫颈）与 ovary（卵巢），涉及妊娠检查或避孕咨询时确保术语准确且保护隐私。",
        "keywords": ["子宫", "宫颈", "子宫肌瘤", "怀孕", "妊娠", "妇科", "妇产科", "产检", "盆腔", "uterus", "cervix", "fibroid", "pregnancy", "gynecology"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.2) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
    {
        "id": "3d_pelvis",
        "file": "pelvis.glb",
        "url": "https://cdn.jsdelivr.net/gh/hubmapconsortium/ccf-3d-reference-object-library@main/VH_Female/v1.0/VH_F_Pelvis_v1.0.glb",
        "title": "骨盆 3D 解剖模型",
        "enTitle": "Human Pelvis (3D Reference Organ)",
        "dept": ["骨科", "妇产科", "康复科"],
        "category": "anatomy",
        "visualDescription": "人体骨盆完整环状骨性结构三维模型，展示髋骨、骶骨与骨盆入口出口形态，适合解释髋部骨折、腰骶痛及自然分娩产道空间。",
        "patientExplainZh": "骨盆像一个坚固的骨头碗，承托着下腹部的膀胱、肠道和生殖器官，两边连接大腿髋关节；在产科里它也是宝宝顺利通过的骨性产道。",
        "patientExplainEn": "This 3D pelvis model shows the sturdy ring of bones connecting your spine to your hips and supporting the lower abdominal organs—helpful for orthopedic and childbirth explanations.",
        "interpreterTip": "区分 pelvis（骨盆）、hip（髋部/髋关节）与 sacrum（骶骨），产科沟通中可将骨盆出口通俗解释为“产道空间（birth canal）”。",
        "keywords": ["骨盆", "盆腔", "髋关节", "骶骨", "分娩", "产道", "骨盆骨折", "下背痛", "pelvis", "pelvic", "hip", "childbirth"],
        "sourceLabel": "NIH HuBMAP Human Reference Atlas (v1.0) · CC-BY 4.0",
        "sourceUrl": "https://humanatlas.io/3d-reference-library",
    },
]


def download_file(urls: list[str], dest: Path, min_bytes: int = 10000) -> bool:
    if dest.exists() and dest.stat().st_size >= min_bytes:
        print(f"[skip] {dest.name} 已存在 ({dest.stat().st_size / 1048576:.2f} MB)", flush=True)
        return True
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    for url in urls:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "ami-3d-downloader/1.0"})
            with urllib.request.urlopen(req, timeout=90) as resp:
                with tmp.open("wb") as f:
                    while True:
                        chunk = resp.read(1024 * 256)
                        if not chunk:
                            break
                        f.write(chunk)
            if tmp.stat().st_size < min_bytes:
                raise ValueError(f"文件过小 ({tmp.stat().st_size} bytes)")
            for attempt in range(4):
                try:
                    os.replace(tmp, dest)
                    break
                except PermissionError:
                    if attempt == 3:
                        raise
                    time.sleep(0.3)
            print(f"[done] {dest.name} ({dest.stat().st_size / 1048576:.2f} MB)", flush=True)
            return True
        except Exception as e:
            print(f"[warn] 下载 {dest.name} ({url}) 失败: {e}", file=sys.stderr, flush=True)
            tmp.unlink(missing_ok=True)
    return False


def validate_glb(path: Path) -> bool:
    """校验二进制 glTF 2.0 魔数头（b'glTF'）"""
    if not path.exists() or path.stat().st_size < 1024:
        return False
    with path.open("rb") as f:
        hdr = f.read(12)
    if len(hdr) < 12 or hdr[:4] != b"glTF":
        return False
    version, _length = struct.unpack("<II", hdr[4:12])
    return version == 2


def main():
    # 1. 下载本地 <model-viewer> 渲染组件
    mv_dest = VENDOR_DIR / "model-viewer.min.js"
    if not download_file(MODEL_VIEWER_URLS, mv_dest, min_bytes=200_000):
        print("[error] 无法下载本地 model-viewer.min.js", file=sys.stderr)
        sys.exit(1)

    # 2. 并发下载 15 个核心临床器官 .glb
    ready_models = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
        futs = {}
        for org in ORGANS:
            dest = MODEL_DIR / org["file"]
            futs[ex.submit(download_file, [org["url"]], dest, 50_000)] = (org, dest)
        for fut in concurrent.futures.as_completed(futs):
            org, dest = futs[fut]
            ok = fut.result()
            if ok and validate_glb(dest):
                ready_models.append((org, dest))
            else:
                print(f"[warn] {org['file']} 未通过 GLB 2.0 校验，已跳过", file=sys.stderr)

    # 按 ORGANS 定义顺序输出
    order = {o["id"]: i for i, o in enumerate(ORGANS)}
    ready_models.sort(key=lambda pair: order[pair[0]["id"]])

    items = []
    total_bytes = 0
    for org, dest in ready_models:
        sz = dest.stat().st_size
        total_bytes += sz
        items.append({
            "id": org["id"],
            "modelUrl": f"/kb-models/{org['file']}",
            "sizeBytes": sz,
            "sizeMB": round(sz / 1048576, 2),
            "title": org["title"],
            "enTitle": org["enTitle"],
            "category": org["category"],
            "categoryLabel": "3D 立体器官模型",
            "dept": org["dept"],
            "visualDescription": org["visualDescription"],
            "patientExplainZh": org["patientExplainZh"],
            "patientExplainEn": org["patientExplainEn"],
            "interpreterTip": org["interpreterTip"],
            "keywords": org["keywords"],
            "sourceLabel": org["sourceLabel"],
            "sourceUrl": org["sourceUrl"],
            "license": "CC-BY 4.0",
        })

    payload = {
        "version": "1.0",
        "license": "CC-BY 4.0 (NIH HuBMAP Human Reference Atlas)",
        "stats": {
            "total": len(items),
            "totalMB": round(total_bytes / 1048576, 2),
        },
        "models": items,
    }
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n[ready] 3D 器官模型库已就绪：{OUT_JSON}（共 {len(items)} 个验证通过的 GLB 2.0 模型，总大小 {total_bytes / 1048576:.2f} MB）")


if __name__ == "__main__":
    main()
