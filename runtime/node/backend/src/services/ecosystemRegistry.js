'use strict';

const DEFAULT_APPS = [
  { id: 'khyaihub-shell', name: 'Khyaihub 包装壳', category: '生态', description: '统一登录、社区与应用入口', url: 'https://studio.stepx.com/builder/app/p_fd85a14e84da57b5', studioProjectId: 'p_fd85a14e84da57b5', accent: '#0f766e', order: 0 },
  { id: 'khy.memory-cards', name: '记忆卡片', category: '学习', description: '卡片组、间隔重复与学习统计', url: 'https://studio.stepx.com/builder/app/p_f69b70bbc966b126', studioProjectId: 'p_f69b70bbc966b126', accent: '#7c3aed', order: 1 },
  { id: 'khy.habit-forest', name: '习惯森林', category: '生活', description: '习惯打卡、连续天数与成长模板', url: 'https://studio.stepx.com/builder/app/p_42019fdaa924c6d4', studioProjectId: 'p_42019fdaa924c6d4', accent: '#15803d', order: 2 },
  { id: 'khy.copywriting-studio', name: '文案灵感机', category: '创意', description: '多平台文案生成、润色与收藏', url: 'https://studio.stepx.com/builder/app/p_c819953213507e51', studioProjectId: 'p_c819953213507e51', accent: '#ea580c', order: 3 },
  { id: 'khy.inspiration-library', name: '灵感库', category: '创意', description: '个人灵感、项目简报与知识整理', url: 'https://studio.stepx.com/builder/app/p_73445f82b62ee2a3', studioProjectId: 'p_73445f82b62ee2a3', accent: '#0d9488', order: 4 },
  { id: 'khy.meeting-notes', name: '会议纪要助手', category: '办公', description: '会议记录、待办提取与团队协作', url: 'https://studio.stepx.com/builder/app/p_286b31bc0bf8159a', studioProjectId: 'p_286b31bc0bf8159a', accent: '#166534', order: 5 },
  { id: 'khy.family-ledger', name: '家庭账本', category: '生活', description: '收支、预算、统计与账本模板', url: 'https://studio.stepx.com/builder/app/p_2cc92f6cedfc880a', studioProjectId: 'p_2cc92f6cedfc880a', accent: '#047857', order: 6 },
  { id: 'khy.focus-timer', name: '专注番茄钟', category: '办公', description: '番茄钟、任务、白噪音与专注记录', url: 'https://studio.stepx.com/builder/app/p_d743ba90a5b26de4', studioProjectId: 'p_d743ba90a5b26de4', accent: '#e11d48', order: 7 },
  { id: 'khy.travel-checklist', name: '旅行清单', category: '生活', description: '行程、行李、预订与旅行模板', url: 'https://studio.stepx.com/builder/app/p_1c24cff4acf0c047', studioProjectId: 'p_1c24cff4acf0c047', accent: '#0f766e', order: 8 },
  { id: 'khy.reaction-arena', name: '反应力竞技场', category: '游戏', description: '三种 30 秒反应挑战与本地排位', url: 'https://studio.stepx.com/builder/app/p_7ca1b7c6e97e416d', studioProjectId: 'p_7ca1b7c6e97e416d', accent: '#2563eb', order: 9 },
  { id: 'khy.ai-security-arena', name: 'AI 安全靶场', category: '竞赛', description: '真实外部智能体授权攻防与可解释评分', url: 'https://studio.stepx.com/builder/app/p_84468327b85f5b01', studioProjectId: 'p_84468327b85f5b01', accent: '#0891b2', order: 10 },
  { id: 'khy.game-platform', name: '游戏平台 / 一生之城', category: '游戏', description: '五章叙事人生模拟与多结局探索', url: 'https://studio.stepx.com/builder/app/p_ae0b5994dd35332a', studioProjectId: 'p_ae0b5994dd35332a', accent: '#a16207', order: 11 },
  { id: 'khy.portfolio-index', name: '我的作品集合', category: '生态', description: 'StepX 全项目与作品统一索引、筛选与快捷打开', url: 'https://studio.stepx.com/builder/app/p_6749f51c0dd91d14', studioProjectId: 'p_6749f51c0dd91d14', accent: '#4f46e5', order: 12 },
  { id: 'khy.khyexam-web', name: 'khyexam AI 备考', category: '学习', description: '161 套完整试卷、18,686 道题与本地 AI 备考', url: 'https://studio.stepx.com/builder/app/p_21ac565a62480659', studioProjectId: 'p_21ac565a62480659', previewUrl: 'https://studio.stepx.com/preview/p_21ac565a62480659/', accent: '#0f766e', order: 13 },
  { id: 'khy.pet-carebook', name: '宠物健康本', category: '生活服务', description: '多宠档案、疫苗驱虫提醒与体重曲线', url: 'https://studio.stepx.com/builder/app/p_12613b3b5ea07b7e', studioProjectId: 'p_12613b3b5ea07b7e', accent: '#b45309', order: 14 },
  { id: 'khy.sheet-cleaner', name: '表格净化器', category: '办公增强', description: '表格清洗、日期归一与敏感列脱敏', url: 'https://studio.stepx.com/builder/app/p_8736512a6cf8b2d3', studioProjectId: 'p_8736512a6cf8b2d3', accent: '#0369a1', order: 15 },
  { id: 'khy.color-lab', name: '配色实验室', category: '创意工具', description: '和谐配色、对比度校验与模板套版', url: 'https://studio.stepx.com/builder/app/p_68f4af9c2e075c80', studioProjectId: 'p_68f4af9c2e075c80', accent: '#db2777', order: 16 },
  { id: 'khy.clue-room', name: '线索推理室', category: '游戏', description: '审讯 NPC、拼证据链并指认的推理游戏', url: 'https://studio.stepx.com/builder/app/p_a5b9484987a28733', studioProjectId: 'p_a5b9484987a28733', accent: '#7c2d12', order: 17 },
];

function parseOverride(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed
      .filter((app) => app && typeof app.id === 'string' && typeof app.name === 'string')
      .map((app, index) => ({
        id: app.id.trim(),
        name: app.name.trim(),
        category: String(app.category || '生态').trim(),
        description: String(app.description || '').trim(),
        url: String(app.url || '').trim(),
        studioProjectId: String(app.studioProjectId || '').trim(),
        previewUrl: String(app.previewUrl || '').trim(),
        accent: String(app.accent || '#0f766e').trim(),
        order: Number.isFinite(Number(app.order)) ? Number(app.order) : index,
      }))
      .filter((app) => app.id && app.name && app.url)
      .sort((a, b) => a.order - b.order);
  } catch {
    return null;
  }
}

function listEcosystemApps() {
  return parseOverride(process.env.KHY_ECOSYSTEM_APPS_JSON) || DEFAULT_APPS;
}

function getEcosystemApp(id) {
  return listEcosystemApps().find((app) => app.id === String(id || '').trim()) || null;
}

module.exports = { listEcosystemApps, getEcosystemApp, DEFAULT_APPS };
