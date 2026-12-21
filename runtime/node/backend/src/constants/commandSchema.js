'use strict';

/**
 * Command Schema — single source of truth for command metadata.
 *
 * This module centralizes:
 * - Canonical router commands
 * - Sub-command map
 * - Built-in slash command definitions
 *
 * Other modules (router, commandRegistry, tests) should derive from here
 * instead of maintaining parallel static lists.
 */

const ROUTER_COMMANDS = [
  'quote',
  'data',
  'cache',
  'backtest',
  'strategy',
  'server',
  'state',
  'db',
  'ai',
  'gateway',
  'inertia',
  'menu',
  'help',
  'clear',
  'exit',
  'quit',
  'version',
  'account',
  'position',
  'order',
  'search',
  'watch',
  'rank',
  'analyze',
  'plugin',
  'init',
  'doctor',
  'docs',
  'profile',
  'cloud',
  'kiro',
  'cursor',
  'claude',
  'codex',
  'trae',
  'opencode',
  'warp',
  'vscode',
  'pool',
  'proxy',
  'skill',
  'persona',
  'log',
  'cost',
  'usage',
  'history',
  'train',
  'compute',
  'update',
  'growth',
  'agent',
  'admin',
  'prompt',
  'voice',
  'habit',
  'knowledge',
  'security',
  'monitor',
  'services',
  'login',
  'register',
  'logout',
  'whoami',
  'passwd',
  'forgot',
  'user',
  'self',
  'cleanup',
  'memory',
  'dream',
  'resume',
  'web_search',
  'subscribe',
  'sub',
  'image2web',
  'app',
  'model',
  'models',
  'khymodel',
  'khyos',
  'linux',
  'shell',
  'verify',
  'workspace',
  'runtime',
  'resource',
  'device',
  'channels',
  'trace',
  'replay',
  'guide',
  'receipts',
  'rewind',
  'undo',
  'turn-rollback',
  'publish',
  'mobile',
  'phone',
  'amoo',
  'restore',
  'companion',
  'repo',
  'deploy',
  'storage',
  'clean',
  'cleandisk',
  'backup',
  'uninstall',
  'features',
  'toollist',
  'toolcheck',
  'heal',
  'job',
  'metadata',
  'meta',
  'maintain',
  'health',
  'extension',
  'ext',
  'capability',
  'agent-assets',
  'doc',
  'convert',
  'role',
  'rtk',
  '20x',
  'lazy',
  'goal',
  'insights',
  'vault',
  'mesh',
  'notify',
  'msg',
  'wx',
  'feishu',
  'buddy',
  'coordinator',
  'orchestrate',
  'orch',
  'assistant',
  'brief',
  'ultraplan',
  'ulw-loop',
  'bridge',
  'daemon',
  'cron',
  'skin',
  'remote',
  'remotedev',
  'rdev',
  'arena',
  'moa',
  'learn',
  'manage',
  'pr',
  'mr',
  'ci',
  'forge',
  'evolve',
  'evolution',
  'deps',
  'dep',
  'dependency',
  'devenv',
  'workflow',
  'wf',
  // Claude Code aligned commands
  'compact',
  'snip',
  'config',
  'context',
  'diff',
  'effort',
  'env',
  'export',
  'fast',
  'files',
  'hooks',
  'mcp',
  'session',
  'share',
  'stats',
  'status',
  'statusline',
  'summary',
  'tasks',
  'theme',
  'upgrade',
  'branch',
  'debug',
  'stickers',
  'remember',
  'instructions',
  'gitignore',
  'add-dir',
  'adddir',
  'agents',
  'output-style',
  'outputstyle',
  'lang',
  'release-notes',
  'releasenotes',
  'terminal-setup',
  'terminalsetup',
  'keybindings',
  'keys',
  'shortcuts',
  'perf-issue',
  'perfissue',
  'issue',
  'feedback',
  'bug',
  'sandbox-toggle',
  'sandboxtoggle',
  'init-verifiers',
  'initverifiers',
  'fork',
  'topology',
  'forest',
  'btw',
  'autonomy',
  'proactive',
  'onboarding',
  'debug-tool-call',
  'debugtoolcall',
  'recap',
  'thinkback',
  'copy',
  'rename',
  'tag',
  'heapdump',
  'break-cache',
  'color',
  'advisor',
  'autofix-pr',
  'claim-main',
  'ide',
  'subscribe-pr',
  'pr-comments',
  'prcomments',
  'web-tools',
  'webtools',
  'permissions',
  'md',
  'tools',
  'where',
  'sync',
  'portable',
  'project',
  'proj',
];

const ROUTER_SUB_COMMANDS = {
  // 记忆人类入口（一表一入口，works/design/memory-scheme 记忆方案 §5.3）：
  // layers/list/show/path/forget 为命令面新增，distill/project 为既有子命令，一并登记使 `khy memory <TAB>` 补全可见。
  memory: ['layers', 'list', 'show', 'path', 'forget', 'distill', 'project'],
  data: ['fetch', 'list'],
  // 与 handlers/vision.js 的 manifest.subCommands 双保险：预扫描缓存冷启动时
  // getRouterSubCommands() 的自动补充拿不到 manifest，这一行保证补全仍可见。
  vision: ['config'],
  cache: ['clear'],
  health: ['tui', 'session'],
  inertia: ['run'],
  md: ['open', 'register', 'unregister'],
  recap: ['narrative'],
  // 手机侧两条出站命令：StepBridge 桥接面 / Amoo 协作层。
  // 子命令表与 cli/handlers/phone.js、cli/handlers/amoo.js 的 manifest 同源，
  // 漏改会让补全与 featureCapabilityMap 看不到新子命令。
  phone: [
    'help',
    'status',
    'ping',
    'probe',
    'tools',
    'call',
    'setup',
    'revive',
    'connect',
    'devices',
  ],
  amoo: ['help', 'status', 'plan', 'send', 'client', 'prompts', 'workspace'],
  tools: ['list', 'ls', 'status', 'install', 'add', 'update', 'upgrade', 'path', 'where', 'help'],
  project: ['map', 'analyze', 'structure', 'index', 'scan', 'help'],
  backtest: ['list'],
  strategy: ['list'],
  server: ['start', 'status'],
  db: ['init', 'seed', 'status'],
  ai: ['status', 'config', 'on', 'off', 'tools', 'dangerous', 'tech', 'owner', 'unrestricted'],
  gateway: [
    'status',
    'route',
    'trace',
    'sample',
    'debug-prompt',
    'config',
    'guide',
    'help',
    'relay',
    'detect',
    'model',
    'models',
    'prefer-remote',
    'test',
    'probe-tools',
    'server',
    'manage',
    'protocols',
    'oauth',
    'discover-models',
    'tune-local',
    'key',
    'add',
    'pool',
    'import-zcode-catalog',
  ],
  plugin: ['list', 'reload', 'gateway', 'init', 'dev', 'doctor', 'link', 'unlink'],
  pool: [
    'status',
    'add',
    'reset',
    'list',
    'import',
    'use',
    'api',
    'delete',
    'remove',
    'enable',
    'disable',
    'scheduling',
    'auto-import',
  ],
  proxy: [
    'start',
    'stop',
    'status',
    'help',
    'quickstart',
    'cert',
    'client',
    'token',
    'subscription',
    'sub',
    'tls',
    'cursor2api',
    'switch-center',
    'switch',
    'trae-switch',
  ],
  docs: [
    'quickstart',
    'start',
    'ai-fastlane',
    'ai',
    'fastlane',
    'maintainer',
    'claude',
    'gateway',
    'strategy',
    'faq',
    'subscribe',
    'sub',
    'check',
    'freshness',
  ],
  skill: [
    'list',
    'install',
    'add',
    'uninstall',
    'search',
    'run',
    'learn',
    'learned',
    'forget',
    'suggest',
    'stats',
    'curator',
    'pin',
    'unpin',
    'archive',
    'restore',
    'sync',
    'restore-builtin',
  ],
  extension: [
    'list',
    'search',
    'install',
    'uninstall',
    'enable',
    'disable',
    'update',
    'info',
    'link',
    'unlink',
    'new',
  ],
  ext: [
    'list',
    'search',
    'install',
    'uninstall',
    'enable',
    'disable',
    'update',
    'info',
    'link',
    'unlink',
    'new',
  ],
  log: ['error', 'tail', 'clear'],
  usage: ['today', 'history', 'reset'],
  history: ['list', 'resume', 'clear'],
  train: ['start', 'cloud', 'distill', 'status', 'list', 'export', 'upload', 'data'],
  growth: ['export', 'import', 'snapshot', 'snapshots', 'restore', 'reset'],
  agent: ['list', 'templates', 'run', 'spawn'],
  pr: ['create', 'help'],
  mr: ['create', 'help'],
  ci: ['status', 'watch', 'help'],
  forge: [
    'search',
    'find',
    'recon',
    'inspect',
    'explore',
    'commits',
    'log',
    'history',
    'code',
    'code-search',
    'grep',
    'ratelimit',
    'rate-limit',
    'rate',
    'quota',
    'clone',
    'get',
    'pull',
    'update',
    'help',
  ],
  verdict: ['show', 'check', 'watch', 'emit', 'help'],
  evolve: ['status', 'rules', 'safety', 'classify', 'check', 'cascades', 'help'],
  evolution: ['status', 'rules', 'safety', 'classify', 'check', 'cascades', 'help'],
  deps: ['list', 'ls', 'versions', 'version', 'check', 'probe', 'install', 'add', 'help'],
  dep: ['list', 'ls', 'versions', 'version', 'check', 'probe', 'install', 'add', 'help'],
  dependency: ['list', 'ls', 'versions', 'version', 'check', 'probe', 'install', 'add', 'help'],
  devenv: ['scan', 'missing', 'install', 'export', 'import', 'help'],
  workflow: [
    'import',
    'add',
    'list',
    'ls',
    'show',
    'view',
    'validate',
    'check',
    'run',
    'exec',
    'rm',
    'delete',
    'remove',
    'del',
    'stats',
    'metrics',
    'help',
  ],
  wf: [
    'import',
    'add',
    'list',
    'ls',
    'show',
    'view',
    'validate',
    'check',
    'run',
    'exec',
    'rm',
    'delete',
    'remove',
    'del',
    'stats',
    'metrics',
    'help',
  ],
  prompt: [
    'save',
    'list',
    'use',
    'delete',
    'search',
    'folder',
    'dir',
    'compose',
    'write',
    'edit',
    'normalize',
    'optimize',
  ],
  knowledge: ['search', 'stats', 'sync', 'self'],
  khyos: ['run', 'build', 'build-kernel', 'rebuild', 'provision', 'doctor'],
  effort: ['low', 'medium', 'high', 'max', 'status'],
  habit: ['predict'],
  security: ['scan', 'monitor', 'status', 'integrity', 'profile', 'audit', 'permissions'],
  monitor: ['status', 'tail', 'clear', 'dashboard', 'tools', 'selfcheck', 'slow', 'profile'],
  search: ['web'],
  session: [
    'list',
    'ls',
    'show',
    'view',
    'resume',
    'load',
    'open',
    'rename',
    'title',
    'delete',
    'rm',
    'remove',
    'export',
    'analyze',
    'search',
    'stats',
    'help',
  ],
  services: ['list', 'health'],
  app: [
    'list',
    'register',
    'install',
    'uninstall',
    'start',
    'stop',
    'run',
    'ipc',
    'exports',
    'status',
    'cli-gen',
    'cli-search',
    'cli-install',
    'cli-uninstall',
    'cli-list',
    'cli-sync',
    'cli-import',
    'cli-invoke',
    'khy-add',
    'khy-remove',
    'khy-proxies',
    'khy-run',
    'khy-search',
    'khy-install',
    'khy-uninstall',
    'khy-list',
    'khy-sync',
    'khy-import',
    'khy-invoke',
    'khy-gen',
  ],
  models: ['list', 'pull', 'import', 'delete', 'set'],
  device: ['list', 'search', 'install', 'uninstall', 'download'],
  runtime: ['install', 'status', 'verify'],
  resource: ['status', 'list', 'fetch', 'prefetch', 'verify', 'rollback', 'gc', 'path'],
  trace: ['list', 'show', 'verify'],
  replay: ['list', 'export', 'verify', 'run'],
  guide: ['map', 'export', 'list'],
  cleanup: ['status'],
  // 分面条目与 services/selfProfile.SELF_FACETS 逐元素一致(parity 由
  // tests/tools/khySelfAlignment.test.js 锁死)。此处保留为元数据而非 require 合并:
  // selfProfile 已 require 本文件,反向 require 会成环。见 [DESIGN-ARCH-153] §2.1/§4.2。
  self: [
    'identity',
    'capabilities',
    'boundaries',
    'runtime',
    'location',
    'commands',
    'self_audit',
    'self_audit_verify',
  ],
  linux: ['status', 'net', 'run', 'help'],
  shell: ['run', 'help'],
  verify: ['node', 'python', 'wasm', 'docker', 'workflow', 'wf', 'tasks', 'pipeline'],
  channels: ['status', 'order', 'reset'],
  sync: ['start', 'stop', 'status', 'once'],
  portable: ['sync', 'status', 'help'],
  workspace: ['save', 'restore', 'list', 'diff', 'delete', 'cleanup', 'stats'],
  repo: [
    'status',
    'workspace',
    'ws',
    'save',
    'commit',
    'history',
    'log',
    'branch',
    'publish',
    'push',
    'audit',
    'risk',
    'check',
    'charter',
    'rules',
    'discipline',
    'help',
  ],
  gitignore: [
    'generate',
    'gen',
    'add',
    'review',
    'list',
    'ls',
    'approve',
    'discard',
    'clear',
    'help',
  ],
  deploy: ['list', 'status', 'stop', 'logs', 'help'],
  storage: ['status', 'migrate', 'help'],
  clean: ['help'],
  cleandisk: ['help'],
  // 数据备份与恢复。注意 restore 是 backup 的**子命令** —— 顶层 `restore` 另有其主
  // (加密源码包恢复,handlers/publish),两者不可混用。
  backup: ['create', 'list', 'status', 'verify', 'restore', 'prune', 'help'],
  metadata: ['gen', 'refresh', 'check', 'show', 'link', 'hook'],
  meta: ['gen', 'refresh', 'check', 'show', 'link', 'hook'],
  capability: ['list', 'show', 'toggles', 'on', 'off', 'set'],
  // 外部 agent 资产(记忆/工具/技能)的发现与迁移。import/export/sync 默认干跑,
  // 必须显式 --apply 才落盘(见 cli/handlers/agentAssets.js)。
  'agent-assets': [
    'discover',
    'caps',
    'capabilities',
    'list',
    'plan',
    'import',
    'export',
    'sync',
    'help',
  ],
  rtk: ['gain', 'status', 'install', 'on', 'off'],
  '20x': ['status', 'on', 'off'],
  lazy: ['ladder', 'show', 'debt', 'ledger', 'level', 'on', 'off', 'help'],
  goal: [
    'show',
    'status',
    'set',
    'add',
    'clear',
    'done',
    'reset',
    'list',
    'ls',
    'endurance',
    'stamina',
    'endure',
    'on',
    'off',
    'help',
  ],
  insights: ['show', 'report', 'list', 'ls', 'on', 'off', 'help'],
  vault: [
    'list',
    'ls',
    'set',
    'add',
    'put',
    'get',
    'show',
    'rm',
    'remove',
    'del',
    'delete',
    'unset',
    'on',
    'off',
    'help',
  ],
  mesh: [
    'peers',
    'list',
    'ls',
    'register',
    'join',
    'send',
    'msg',
    'tell',
    'inbox',
    'recv',
    'read',
    'attach',
    'detach',
    'on',
    'off',
    'help',
  ],
  notify: [
    'status',
    'show',
    'set',
    'config',
    'test',
    'send',
    'push',
    'clear',
    'rm',
    'remove',
    'unset',
    'on',
    'off',
    'help',
  ],
  msg: [
    'status',
    'show',
    'list',
    'platforms',
    'providers',
    'set',
    'config',
    'send',
    'push',
    'test',
    'clear',
    'rm',
    'remove',
    'unset',
    'on',
    'off',
    'help',
  ],
  feishu: [
    'status',
    'show',
    'list',
    'config',
    'doctor',
    'set',
    'send',
    'push',
    'test',
    'connect',
    'start',
    'on',
    'stop',
    'off',
    'clear',
    'rm',
    'remove',
    'unset',
    'help',
  ],
  wx: [
    'status',
    'show',
    'list',
    'use',
    'select',
    'switch',
    'scope',
    'dmscope',
    'login',
    'bind',
    'bindings',
    'qr',
    'scan',
    'logout',
    'unbind',
    'clear',
    'rm',
    'start',
    'up',
    'connect',
    'stop',
    'down',
    'disconnect',
    'help',
  ],
  doc: ['title'],
  maintain: [
    'status',
    'health',
    'doctor',
    'audit',
    'freshness',
    'gen',
    'refresh',
    'check',
    'show',
    'link',
    'hook',
  ],
  receipts: ['list', 'show', 'search'],
  rewind: ['list'],
  'turn-rollback': ['list'],
  publish: [
    'check',
    'build',
    'pypi',
    'testpypi',
    'docker-bundle',
    'bundle-docker',
    'docker',
    'pip-dir-bundle',
    'bundle-pip',
    'pip-bundle',
    'pipdir',
    'npm-dir-bundle',
    'bundle-npm',
    'npm-bundle',
    'npmdir',
    'origin-code',
    'restore-origin',
    'origin',
    'git-push',
    'push-git',
    'push',
    'self-fix',
    'self-bugfix',
    'autofix',
    'self-pypi',
    'self-testpypi',
    'self-release',
    'help',
  ],
  buddy: ['hatch', 'pet', 'card', 'mute', 'unmute'],
  assistant: ['on', 'off', 'status', 'dream', 'log', 'brief'],
  ultraplan: ['status', 'list'],
  bridge: ['start', 'stop', 'status', 'token'],
  daemon: ['start', 'stop', 'status', 'restart', 'logs', 'sessions'],
  cron: ['list', 'add', 'remove', 'enable', 'disable', 'status'],
  job: ['list', 'new', 'jobs', 'ls', 'status', 'reply', 'help'],
  skin: ['set', 'list'],
  remote: ['hosts', 'connect', 'exec', 'sessions', 'disconnect'],
  remotedev: ['connect', 'attach', 'status', 'logs', 'stop', 'help'],
  rdev: ['connect', 'attach', 'status', 'logs', 'stop', 'help'],
  config: ['set', 'get', 'list', 'show', 'layers', 'openclaw', 'opencode'],
  coordinator: ['on', 'off', 'status', 'workers', 'spawn', 'kill', 'log', 'board'],
  orchestrate: ['run', 'status', 'list', 'pause', 'resume', 'replay', 'cancel', 'help'],
  orch: ['run', 'status', 'list', 'pause', 'resume', 'replay', 'cancel', 'help'],
  learn: [
    'progress',
    'rank',
    'roadmap',
    'export',
    'import',
    'reset',
    'next',
    'done',
    'bugs',
    'note',
    'memory',
    'edit',
    'check',
    'sync',
    'refresh',
    'level',
    'improve',
  ],
  // Sub-commands are the manageable resource ids. The authoritative list lives
  // in services/management (managementRegistry); parityGuard asserts this stays
  // in sync. Kept static here so this constants module has no DB dependency.
  manage: [
    'list',
    'users',
    'api-keys',
    'dependencies',
    'custom-providers',
    'vision-config',
    'model-overrides',
    'model-config',
    'cron',
  ],
  statusline: [
    'show',
    'status',
    'render',
    'preview',
    'set',
    'off',
    'disable',
    'clear',
    'on',
    'enable',
    'setup',
    'help',
  ],
  mcp: [
    'governance',
    'gov',
    'add',
    'remove',
    'rm',
    'presets',
    'preset',
    'serve',
    'export',
    'doctor',
    'diag',
    'list',
    'show',
    'test',
    'enable',
    'disable',
    'eco',
    'ecosystem',
    '生态',
  ],
  user: ['rename'],
};

const CATEGORY_BY_COMMAND = {
  model: 'model',
  models: 'model',
  runtime: 'model',
  gateway: 'model',
  channels: 'model',
  max: 'model',
  high: 'model',
  medium: 'model',
  low: 'model',

  cost: 'data',
  history: 'data',
  prompt: 'data',
  knowledge: 'data',
  growth: 'data',
  backup: 'data',

  permissions: 'security',
  security: 'security',
  scan: 'security',
  login: 'security',
  register: 'security',
  logout: 'security',
  whoami: 'security',
  passwd: 'security',
  forgot: 'security',
  user: 'security',

  review: 'dev',
  doctor: 'dev',
  hardware: 'dev',
  clipboard: 'dev',
  websearch: 'dev',
  image: 'dev',
  paste: 'dev',
  image2web: 'dev',
  publish: 'dev',
  repo: 'dev',
  forge: 'dev',
  state: 'dev',
  khyos: 'dev',
  mobile: 'system',
  phone: 'system',
  amoo: 'system',
  shell: 'system',

  agent: 'workflow',
  'agent-assets': 'workflow',
  skill: 'workflow',
  extension: 'workflow',
  ext: 'workflow',
  plan: 'workflow',
  'ulw-loop': 'workflow',
  profile: 'workflow',
  habit: 'workflow',
  resume: 'workflow',
  goal: 'workflow',
  insights: 'analysis',
  vault: 'security',
  mesh: 'system',
  notify: 'system',
  msg: 'system',
  wx: 'system',
  feishu: 'system',
  memory: 'workflow',
  project: 'analysis',
  proj: 'analysis',
  proxy: 'workflow',
  subscribe: 'workflow',

  linux: 'system',
  cron: 'workflow',
  job: 'workflow',
  skin: 'system',
  remote: 'system',
  help: 'system',
  clear: 'system',
  exit: 'system',
  update: 'system',
  cleanup: 'system',
  cleandisk: 'system',
  self: 'system',
};

const BUILTIN_SLASH_COMMANDS = [
  {
    cmd: '/model',
    label: '切换 AI 模型',
    desc: '选择 AI 服务提供商和模型',
    route: 'gateway model',
  },
  {
    cmd: '/memory',
    label: '记忆管理',
    desc: '管理 khy.md 指令文件；`/memory distill` 蒸馏记忆（归档陈旧/重复/空记忆，可恢复）',
    route: 'memory',
  },
  {
    cmd: '/remember',
    label: '记住一条',
    desc: '追加一条记忆到 khy.md（等同输入 # 开头的行）',
    route: 'remember',
    category: 'workflow',
  },
  {
    cmd: '/instructions',
    label: '指令文件审核',
    desc: '审核 khy 主动写 khy.md/agent.md 的待审核候选：`list` 列出、`approve <id>` 批准写入、`discard <id>` 丢弃、`clear` 清空',
    route: 'instructions',
    category: 'dev',
  },
  {
    cmd: '/gitignore',
    label: '忽略清单',
    desc: '生成/维护 .gitignore：`generate` 按技术栈生成、`add <pattern>` 追加、`review` 看待审核、`approve <id>` 批准写入、`discard <id>` 丢弃、`clear` 清空',
    route: 'gitignore',
    category: 'dev',
  },
  { cmd: '/add-dir', label: '添加工作目录', desc: '授权会话访问额外的工作目录', route: 'add-dir', category: 'dev' },
  {
    cmd: '/agents',
    label: '代理类型',
    desc: '列出可用的代理类型（内置 + .khy/agents/、.claude/agents/ 自定义）',
    route: 'agents',
    category: 'workflow',
  },
  {
    cmd: '/output-style',
    label: '输出风格',
    desc: '查看或切换 AI 输出风格（senior-engineer/concise/verbose/code-only/off）',
    route: 'output-style',
    category: 'dev',
  },
  {
    cmd: '/lang',
    label: '输出语言',
    desc: '查看/设置输出语言偏好（zh/en/auto，对齐 Claude Code /lang）',
    route: 'lang',
    category: 'dev',
  },
  {
    cmd: '/release-notes',
    label: '发布说明',
    desc: '显示本地 CHANGELOG.md 的发布说明（可按版本/数量，对齐 Claude Code /release-notes）',
    route: 'release-notes',
    category: 'dev',
  },
  {
    cmd: '/terminal-setup',
    label: '终端配置',
    desc: '检测当前终端并给出 Shift+Enter 换行配置方案（对齐 Claude Code terminalSetup）',
    route: 'terminal-setup',
    category: 'dev',
  },
  {
    cmd: '/keybindings',
    label: '键盘快捷键',
    desc: '按上下文列出所有键盘快捷键（可按上下文/关键词过滤，对齐 Claude Code keybindings）',
    route: 'keybindings',
    category: 'dev',
  },
  {
    cmd: '/perf-issue',
    label: '性能报告',
    desc: '生成本会话 token/成本/回合/墙钟性能报告到本地（md/json/csv，离线，对齐 Claude Code perf-issue）',
    route: 'perf-issue',
    category: 'dev',
  },
  {
    cmd: '/issue',
    label: '上报问题',
    desc: '从会话上下文创建 GitHub issue（gh 可用即创建，否则给浏览器链接/本地草稿，对齐 Claude Code /issue）',
    route: 'issue',
    category: 'workflow',
  },
  {
    cmd: '/feedback',
    label: '提交反馈',
    desc: '对 khy 工具本身提反馈/报 bug（--category bug|idea|praise|other <内容>，落本地草稿并指向上游 issues，绝不静默上传，对齐 Claude Code /feedback）',
    route: 'feedback',
    category: 'workflow',
  },
  {
    cmd: '/bug',
    label: '报告缺陷',
    desc: '把 khy 的问题记为反馈草稿（/feedback 的别名，落本地并指向上游，绝不静默上传，对齐 Claude Code /bug）',
    route: 'bug',
    category: 'workflow',
  },
  {
    cmd: '/sandbox-toggle',
    label: 'OS 沙箱开关',
    desc: '查看/切换 OS 级命令沙箱（bwrap/Seatbelt/Job Object）on|off|auto|toggle，持久化到 .env，对齐 Claude Code sandbox-toggle',
    route: 'sandbox-toggle',
    category: 'security',
  },
  {
    cmd: '/init-verifiers',
    label: '创建校验器',
    desc: '引导创建功能校验器技能（Web/CLI/API，脚手架到 .khy/skills），对齐 Claude Code init-verifiers',
    route: 'init-verifiers',
    category: 'dev',
  },
  {
    cmd: '/fork',
    label: '分叉会话',
    desc: '把当前对话复制成一份独立副本并切过去探索岔路（原会话不动），对齐 Claude Code /fork',
    route: 'fork',
    category: 'workflow',
  },
  {
    cmd: '/topology',
    label: '会话拓扑',
    desc: '把历次 /fork 分叉组织成一张「会话拓扑网」并可视化（view 树视图 / digest 各分支摘要），学自 Stello 把线性对话炸开成一张网',
    route: 'topology',
    category: 'workflow',
  },
  {
    cmd: '/btw',
    label: '补充提示',
    desc: '不打断当前请求地排队一条补充提示，下一回合并入用户输入一起发给模型，对齐 Claude Code by-the-way',
    route: 'btw',
    category: 'workflow',
  },
  {
    cmd: '/autonomy',
    label: '自治巡检',
    desc: '只读巡检 khy 的自治活动（编排运行/受管 flow/cron 计划/proactive tick/远端会话/权限模式），并可对单个 flow 查看/取消/恢复，对齐 Claude Code /autonomy',
    route: 'autonomy',
    category: 'workflow',
  },
  {
    cmd: '/proactive',
    label: '主动模式',
    desc: '开/关主动 idle-tick 模式（on|off|toggle|status），开启后后台周期性驱动记忆 dream 整理，对齐 Claude Code /proactive',
    route: 'proactive',
    category: 'workflow',
  },
  {
    cmd: '/onboarding',
    label: '重跑引导',
    desc: '重跑首次引导的某个步骤（full|theme|trust|model|mcp|status；trust 委托真实文件夹信任 workspace-trust，显示当前信任状态并可当场信任本目录），对齐 Claude Code /onboarding',
    route: 'onboarding',
    category: 'workflow',
  },
  {
    cmd: '/debug-tool-call',
    label: '工具调用回看',
    desc: '从当前会话 transcript 配对展示最近 N 个工具调用(tool_use)及其结果，对齐 Claude Code /debug-tool-call(khy transcript 未存结果时如实标注,绝不编造)',
    route: 'debug-tool-call',
    category: 'dev',
  },
  {
    cmd: '/recap',
    label: '会话回顾',
    desc: '回顾当前会话发生了什么(主题/决策/改动文件/命令/未决问题/洞见)，对齐 Claude Code /recap(khy 用确定性抽取,无模型也可用,绝不阻塞等模型)；子命令 narrative 生成任务叙事(热奈特话语层 DESIGN-ARCH-130，句句带证据锚点)',
    route: 'recap',
    category: 'workflow',
  },
  {
    cmd: '/thinkback',
    label: '使用回顾',
    desc: '对本地使用数据做周期回顾(token/请求/成本/活跃天/会话/常用模型/高频话题，--days N 默认30，确定性离线，对齐 Claude Code /thinkback；khy 不复刻其云端/动画层，数据不足如实提示)',
    route: 'thinkback',
    category: 'workflow',
  },
  {
    cmd: '/project',
    label: '项目分析',
    desc: '分析大项目结构：map 查看地图、analyze AI 分析、structure 详细结构、index 紧凑索引、scan 文件扫描',
    route: 'project',
  },
  {
    cmd: '/copy',
    label: '复制回复',
    desc: '把最近(或第 N 条)助手回复 / 其中代码块复制到系统剪贴板(/copy · /copy N · /copy code [N])，对齐 Claude Code /copy(khy 走 pbcopy/xclip/wl-copy/Set-Clipboard,无内容时如实告知绝不假装成功)',
    route: 'copy',
    category: 'workflow',
  },
  {
    cmd: '/rename',
    label: '重命名会话',
    desc: '重命名当前会话标题(/rename <新标题>)，对齐 Claude Code /rename(khy 不在此命令偷起模型,无参时提示需显式给名绝不伪造)',
    route: 'rename',
    category: 'workflow',
  },
  {
    cmd: '/tag',
    label: '会话标签',
    desc: '给当前会话打/去可搜索标签(/tag 列出 · /tag <名...> 打或去,逗号/空格分隔,同名再打=移除)，对齐 Claude Code /tag',
    route: 'tag',
    category: 'workflow',
  },
  {
    cmd: '/heapdump',
    label: '堆快照',
    desc: '落一份 V8 堆快照(.heapsnapshot,供 Chrome DevTools 内存分析)+ 内存诊断 JSON(含原生内存指标,快照不含),对齐 Claude Code /heapdump',
    route: 'heapdump',
    category: 'dev',
  },
  {
    cmd: '/break-cache',
    label: '击穿缓存',
    desc: '击穿 Anthropic 前缀提示缓存(once 一次性 · always 持久 · off 关闭 · status 查看),往系统提示前缀注入 nonce 强制下次/每次调用重算上下文,对齐 Claude Code /break-cache',
    route: 'break-cache',
    category: 'dev',
  },
  {
    cmd: '/color',
    label: '会话颜色',
    desc: '给当前会话设/重置显示强调色(/color 列出 · /color <色> 设 · /color default 重置),应用到 TUI 输入框边框与 ❯ 标记并随会话持久化,对齐 Claude Code /color',
    route: 'color',
    category: 'workflow',
  },
  // ── CC 名别名(EQUIVALENT·菜单补齐)—— route 指向 khy 既有 canonical,绝不另起 case。账本 [IMPL-RPT-040] ──
  {
    cmd: '/mode',
    label: '行为模式',
    desc: '切换行为预设/人格(对齐 Claude Code /mode → khy persona)',
    route: 'persona',
    category: 'model',
  },
  {
    cmd: '/security-review',
    label: '安全审查',
    desc: '对工作树跑安全扫描(对齐 Claude Code /security-review → khy security scan)',
    route: 'security scan',
    category: 'security',
  },
  {
    cmd: '/force-snip',
    label: '强制裁剪',
    desc: '手动裁剪近期消息以省上下文(对齐 Claude Code /force-snip → khy snip)',
    route: 'snip',
    category: 'workflow',
  },
  {
    cmd: '/skills',
    label: '技能列表',
    desc: '列出可用技能(对齐 Claude Code /skills → khy skill list)',
    route: 'skill list',
    category: 'workflow',
  },
  {
    cmd: '/skill-learning',
    label: '技能学习',
    desc: '从近期会话学习/沉淀技能(对齐 Claude Code /skill-learning → khy skill learn)',
    route: 'skill learn',
    category: 'workflow',
  },
  {
    cmd: '/skill-search',
    label: '技能搜索',
    desc: '按关键词搜索技能(对齐 Claude Code /skill-search → khy skill search)',
    route: 'skill search',
    category: 'workflow',
  },
  {
    cmd: '/learn-skill',
    label: '提炼技能',
    desc: '把一个目录或网页提炼成可复用技能:/learn-skill dir <目录> · /learn-skill url <网页>(对齐 Hermes /learn → khy skill learn dir|url;顶层别名不撞 /learn 课程,尾参 dir/url 经 router 展开为 skill learn dir/url)',
    route: 'skill learn',
    category: 'workflow',
  },
  {
    cmd: '/agent-assets',
    label: '外部 agent 资产',
    desc: '盘点/迁移外部 agent 工具的记忆·工具·技能(opencode、Claude Code 等);import/export/sync 默认干跑,加 --apply 才落盘',
    route: 'agent-assets',
  },
  {
    cmd: '/local-vault',
    label: '本地密钥库',
    desc: '管理本地密钥库(对齐 Claude Code /local-vault → khy vault)',
    route: 'vault',
    category: 'security',
  },
  {
    cmd: '/local-memory',
    label: '本地记忆',
    desc: '查看/管理本地记忆(对齐 Claude Code /local-memory → khy memory)',
    route: 'memory',
    category: 'workflow',
  },
  {
    cmd: '/provider',
    label: 'AI 服务商',
    desc: '配置 AI 服务商/端点(对齐 Claude Code /provider → khy gateway config)',
    route: 'gateway config',
    category: 'model',
  },
  {
    cmd: '/reload-plugins',
    label: '重载插件',
    desc: '重新加载插件(对齐 Claude Code /reload-plugins → khy plugin reload)',
    route: 'plugin reload',
    category: 'dev',
  },
  {
    cmd: '/commit-push-pr',
    label: '提交并开 PR',
    desc: '编排 git 提交/推送并开 PR(对齐 Claude Code /commit-push-pr → khy pr create)',
    route: 'pr create',
    category: 'dev',
  },
  {
    cmd: '/poor',
    label: '省钱档',
    desc: '切到低 token 努力档(对齐 Claude Code /poor → khy effort low)',
    route: 'effort low',
    category: 'model',
  },
  {
    cmd: '/workflows',
    label: '工作流',
    desc: '工作流编排 CLI(对齐 Claude Code /workflows → khy workflow)',
    route: 'workflow',
    category: 'workflow',
  },
  {
    cmd: '/sandbox',
    label: '沙箱开关',
    desc: '切换沙箱执行模式(对齐 Claude Code /sandbox → khy sandbox-toggle)',
    route: 'sandbox-toggle',
    category: 'security',
  },
  {
    cmd: '/advisor',
    label: '模型顾问',
    desc: '基于实测表现(成功率×速度·多臂老虎机)推荐当前最佳可执行模型(recommend|status)，对齐 Claude Code /advisor',
    route: 'advisor',
    category: 'model',
  },
  {
    cmd: '/autofix-pr',
    label: '修复CI',
    desc: '读当前分支 CI;失败则在本地工作树跑审计修复闭环(status|run|stop)，对齐 Claude Code /autofix-pr(khy 本地修复而非云端 teleport)',
    route: 'autofix-pr',
    category: 'dev',
  },
  {
    cmd: '/claim-main',
    label: '认领主角色',
    desc: '在同机多 khy 实例间认领唯一「主」角色(claim|status|release)，对齐 Claude Code /claim-main(khy 用 getDataDir 指针+PID 存活而非 socket/pipe IPC)',
    route: 'claim-main',
  },
  {
    cmd: '/ide',
    label: 'IDE集成状态',
    desc: '查看本机已探测 IDE + khy bridge 通道状态(status|list)，对齐 Claude Code /ide(khy 只读探测+bridge,不伪造 IDE 扩展握手)',
    route: 'ide',
    category: 'dev',
  },
  {
    cmd: '/subscribe-pr',
    label: '订阅PR CI',
    desc: '订阅 PR/分支 CI(<ref>|list|check|unsubscribe);check 时本地轮询并在变终态时推送，对齐 Claude Code /subscribe-pr(khy 本地轮询+既有推送而非云端 OAuth 回推)',
    route: 'subscribe-pr',
    category: 'workflow',
  },
  {
    cmd: '/pr-comments',
    label: 'PR评论',
    desc: '把当前(或指定 <PR号>)GitHub PR 的讨论/评审/行内评论拉进会话，对齐 Claude Code /pr_comments(khy shell gh 只读抓取，仅 GitHub)',
    route: 'pr-comments',
    category: 'workflow',
  },
  {
    cmd: '/web-tools',
    label: '搜索引擎配置',
    desc: '查看当前联网搜索后端(Kiro MCP)与运行期动态引擎(search_engines.json / KHY_SEARCH_EXTRA_ENGINES)配置并给出编辑指引，对齐 Claude Code /web-tools(khy 只读浮现现状，写入式配置暂不移植)',
    route: 'web-tools',
    category: 'dev',
  },
  {
    cmd: '/statusline',
    label: '状态栏配置',
    desc: '查看/预览/设置终端状态栏(show|preview|set|off|setup…，对齐 Claude Code /statusline → khy statusline，handler 早已存在,仅补菜单入口)',
    route: 'statusline',
    category: 'dev',
  },
  {
    cmd: '/rewind',
    label: '回溯检查点',
    desc: '列出/恢复会话·版本检查点,或把文件回退到某个快照(list|<checkpointId>|file <path>，对齐 Claude Code /rewind → khy rewind)',
    route: 'rewind',
    category: 'workflow',
  },
  {
    cmd: '/undo',
    label: '撤销改动',
    desc: '撤销最近一次(或指定文件)的文件编辑(patch 级,对齐 Claude Code /undo → khy undo)',
    route: 'undo',
    category: 'workflow',
  },
  {
    cmd: '/turn-rollback',
    label: '逐回合撤销',
    desc: '按回合原子回滚最近(或指定)AI 回合的全部文件改动,逐文件原子 + 冲突零写入(对齐 ycode turn_undo, DESIGN-ARCH-096 §2-A)',
    route: 'turn-rollback',
    category: 'workflow',
  },
  // ── 菜单补齐:可路由但此前从不出现在 /help 与 / 自动补全的 CC 对齐命令 ──
  // 这些命令键入即通过 router catch-all 正常执行(在 ROUTER_COMMANDS 中),缺的只是
  // 菜单登记(BUILTIN_SLASH_COMMANDS)→ 不可发现。此处仅补菜单入口,route 指向既有
  // canonical case,绝不新起 handler;菜单选中经 repl.js:4372 selected.route 路由,
  // 故一律指向只读子命令(status/card),避免菜单一点即触发副作用(如 bridge start)。
  {
    cmd: '/cron',
    label: '定时任务',
    desc: '持久化 cron 定时任务调度(list/add/remove/enable/disable/status,支持 --channel/--no-agent/--context-from/--timeout),对齐 Claude Code /schedule(khy 的 /cron 覆盖面更全)',
    route: 'cron',
    category: 'workflow',
  },
  {
    cmd: '/schedule',
    label: '定时任务(CC 名)',
    desc: 'Claude Code /schedule 的 khy 等价入口 → khy cron(持久化 cron 调度器)',
    route: 'cron',
    category: 'workflow',
  },
  {
    cmd: '/monitor',
    label: 'AI 监控',
    desc: '查看 AI 请求监控(总数/成功率/延迟/缓冲;status/tail/dashboard/tools/selfcheck/slow/profile)，对齐 Claude Code /monitor',
    route: 'monitor status',
    category: 'dev',
  },
  {
    cmd: '/coordinator',
    label: '协调者模式',
    desc: '多代理协调者模式(on/off/status/workers/spawn/kill/log/board),对齐 Claude Code /coordinator',
    route: 'coordinator status',
    category: 'workflow',
  },
  {
    cmd: '/ultraplan',
    label: '深度规划',
    desc: '查看深度规划会话(status/list),对齐 Claude Code /ultraplan',
    route: 'ultraplan status',
    category: 'workflow',
  },
  {
    cmd: '/assistant',
    label: '助理模式',
    desc: '后台助理模式与每日简报(on/off/status/dream/log/brief),对齐 Claude Code /assistant',
    route: 'assistant status',
    category: 'workflow',
  },
  {
    cmd: '/brief',
    label: '每日简报',
    desc: '生成当前会话/工作的简报,对齐 Claude Code /brief',
    route: 'brief',
    category: 'workflow',
  },
  {
    cmd: '/buddy',
    label: '伙伴',
    desc: '查看伙伴/宠物卡片(hatch/pet/card/mute)，对齐 Claude Code /buddy',
    route: 'buddy card',
    category: 'workflow',
  },
  {
    cmd: '/bridge',
    label: 'IDE 桥接',
    desc: '查看 IDE 桥接服务状态(start/stop/status/token),对齐 Claude Code /bridge(只读默认,菜单不自动 start)',
    route: 'bridge status',
    category: 'dev',
  },
  {
    cmd: '/init',
    label: '初始化项目',
    // 2026-11-22 订正（[DESIGN-ARCH-223] §6.2 仲裁）：原 desc 写的是
    // 「为当前项目生成/刷新项目记忆与元数据脚手架,对齐 Claude Code /init」——
    // 那描述的是 init-project **技能**的职责，不是本命令的。本命令的 route 命中
    // handlers/init.js 的 khy OS 初始化向导（数据库/端口/.env/种子/khy.md/AI 网关）。
    // 另注：环境检测无 issue 且未传 --force 时它只打印一行「无需初始化」，一个提问都不出。
    desc: 'khy OS 初始化向导：数据库类型与端口、.env、种子数据、khy.md、AI 网关配置（环境无 issue 时需 --force）',
    route: 'init',
    category: 'dev',
  },
  {
    cmd: '/local',
    label: '本地模式',
    desc: '强制使用本地能力，不调用 AI 模型',
    route: null,
    flag: 'local',
    category: 'model',
  },
  { cmd: '/plan', label: '计划模式', desc: 'AI 制定执行计划后再操作', route: null, flag: 'plan' },
  {
    cmd: '/ulw-loop',
    label: 'ULW 循环',
    desc: '以 ultrawork 高强度模式执行任务',
    route: 'ulw-loop',
  },
  { cmd: '/cost', label: '查看费用', desc: '查看 Token 用量和费用统计', route: 'cost' },
  {
    cmd: '/permissions',
    label: '权限策略',
    desc: '查看/编辑细粒度权限策略（auto/confirm/deny、白名单、敏感操作）',
    route: 'permissions',
  },
  { cmd: '/history', label: '对话历史', desc: '查看和恢复历史对话', route: 'history list' },
  { cmd: '/profile', label: '用户画像', desc: '查看使用习惯和用户画像', route: 'profile' },
  { cmd: '/growth', label: '成长档案', desc: '查看量化学习成长进度', route: 'growth' },
  { cmd: '/knowledge', label: '知识库', desc: '搜索和管理量化知识', route: 'knowledge' },
  { cmd: '/skill', label: '技能管理', desc: '查看、安装和管理 Skills', route: 'skill list' },
  {
    cmd: '/ext',
    label: '扩展市场',
    desc: '查看、搜索、安装和管理扩展（extension marketplace）',
    route: 'ext list',
    category: 'workflow',
  },
  { cmd: '/resume', label: '恢复对话', desc: '恢复上次的 AI 对话上下文', route: 'resume' },
  {
    cmd: '/goal',
    label: '持久目标',
    desc: '设定/查看/清除持久目标(每轮提醒模型朝它推进,直到清除——对齐 Claude Code /goal)；`/goal set <文本>`、`/goal clear`',
    route: 'goal',
    category: 'workflow',
  },
  {
    cmd: '/insights',
    label: '会话洞见',
    desc: '回顾本次会话:轮次、最常用工具、话题关键词、耗时(对齐 Claude Code /insights)；`/insights`、`/insights list`',
    route: 'insights',
    category: 'analysis',
  },
  {
    cmd: '/vault',
    label: '密钥保险库',
    desc: '本地存放 API token 等机密(0600),模型用 {{vault:NAME}} 引用、真值服务端注入绝不进入上下文(对齐 Claude Code)；`/vault set <名称> <值>`、`/vault list`',
    route: 'vault list',
    category: 'security',
  },
  {
    cmd: '/mesh',
    label: '多实例协作',
    desc: '同机多个 khy 实例彼此发现、attach/detach、跨进程互发消息(对齐 Claude Code 多实例协作)；`/mesh peers`、`/mesh send <id> <消息>`',
    route: 'mesh peers',
    category: 'workflow',
  },
  {
    cmd: '/notify',
    label: '推送通知',
    desc: '把消息推到终端之外(手机/桌面 —— ntfy/Bark/Discord/Slack/webhook,对齐 Claude Code 推送);长任务完成或阻塞点主动提醒；`/notify set <provider> <目标>`、`/notify test`',
    route: 'notify status',
    category: 'workflow',
  },
  {
    cmd: '/msg',
    label: '多平台消息',
    desc: '向钉钉/飞书/企业微信群机器人收发消息:填入群机器人 webhook(及可选加签/收信密钥)即可发送;把 /webhooks/<平台> 配到平台后台可接收;`/msg set <平台> webhook=<url>`、`/msg send <平台> <文本>`',
    route: 'msg status',
    category: 'workflow',
  },
  {
    cmd: '/wx',
    label: '微信(个人号)',
    desc: '扫码把 khy 接进微信个人号(走微信官方 ilink bot API,与 ClawBot 同一套后端):扫完 khy 会作为联系人出现在微信里,发消息即可驱动完整 agent;需微信已灰度到 ClawBot；`/wx`看状态、`/wx scan`扫码绑定、`/wx connect`启动收信',
    route: 'wx',
    category: 'workflow',
  },
  {
    cmd: '/feishu',
    label: '飞书',
    desc: '把 khy 接进飞书,两种传输任选:① 群机器人+事件订阅(填 webhook 即用,需公网入口把 /webhooks/feishu 配到飞书后台);② 长连接(不需公网入口,要 app 凭据,掉线按指数退避自动重连)。两条路的入站消息都进同一套 AI 应答回路;`/feishu`看状态、`/feishu set`配凭据、`/feishu connect`开长连接',
    // route 必须是**裸命令**:router 对带 route 的斜杠命令是 [...routeParts, ...用户参数],
    // 写成 'feishu status' 会让 `/feishu set webhook=…` 变成 `feishu status set …` ——
    // 子命令位被 status 占死,set 沦为位置参数被静默忽略(同 /wx 的既有守卫)。
    route: 'feishu',
    category: 'workflow',
  },
  {
    cmd: '/wxscan',
    label: '微信扫码绑定',
    desc: '当场调出微信登录二维码:终端里渲染出来,用微信扫 → 手机确认 → 自动拉起守护进程接管收信。等价于 `/wx scan` 或 `khy wx login`;二维码过期会自动换一张',
    route: 'wx scan',
    category: 'workflow',
  },
  { cmd: '/gateway', label: 'AI 网关', desc: '管理 AI 网关和适配器', route: 'gateway status' },
  {
    cmd: '/route',
    label: '路由票据',
    desc: '查看最近一张路由票据、P0 指标与 replay 审计：`/route` 报告、`/route explain` 最近一张票、`/route replay` 审计',
    route: 'gateway route',
    category: 'dev',
  },
  {
    cmd: '/channels',
    label: '通道健康',
    desc: '查看通道熔断/冷却/错误率，管理故障转移顺序',
    route: 'channels status',
    category: 'dev',
  },
  {
    cmd: '/apikey',
    label: 'API 密钥配置',
    desc: '引导配置 API Key、URL 与模型',
    route: 'gateway config',
    category: 'model',
  },
  { cmd: '/prompt', label: '提示词库', desc: '管理保存的提示词模板', route: 'prompt list' },
  {
    cmd: '/prompt compose',
    label: '撰写长提示词',
    desc: '在编辑器里从容撰写多行长提示词后发送',
    route: 'prompt compose',
    category: 'data',
  },
  {
    cmd: '/prompt normalize',
    label: '提示词体检',
    desc: '静态检查愿望词/条件分支/反幻觉/收口四项，只报不改',
    route: 'prompt normalize',
    category: 'data',
  },
  {
    cmd: '/prompt optimize',
    label: '提示词优化',
    desc: '按超级提示词方法论 LLM 改写为资产级提示词（单次调用）',
    route: 'prompt optimize',
    category: 'data',
  },
  { cmd: '/cleanup', label: '清理存储', desc: '清理历史数据释放磁盘空间', route: 'cleanup status', category: 'dev' },
  {
    cmd: '/cleandisk',
    label: '磁盘清理',
    desc: 'C 盘大规模清理：自动清安全垃圾 + 大文件分组确认',
    route: 'cleandisk',
    category: 'dev',
  },
  {
    cmd: '/self',
    label: '自我画像',
    desc: '查看 khy OS 完整能力、边界与运行时状态',
    route: 'self',
    category: 'dev',
  },
  {
    cmd: '/proxy',
    label: '代理设置',
    desc: '配置 Clash/HTTP/SOCKS5 代理',
    route: null,
    flag: 'proxy',
    category: 'dev',
  },
  {
    cmd: '/models',
    label: '模型管理',
    desc: 'Ollama/NVIDIA 模型下载管理',
    route: null,
    flag: 'models',
    category: 'model',
  },
  {
    cmd: '/runtime',
    label: '推理运行时',
    desc: '查看/按需安装本地推理运行时 (ollama/llama.cpp)',
    route: 'runtime status',
    category: 'model',
  },
  {
    cmd: '/image',
    label: '图片分析',
    desc: '加载图片文件进行视觉分析或网页还原',
    route: null,
    flag: 'image',
    category: 'dev',
  },
  {
    cmd: '/image2web',
    label: '网页还原',
    desc: '将网页截图转为可运行 HTML 并可自动保存',
    route: 'image2web',
  },
  {
    cmd: '/paste',
    label: '粘贴图片',
    desc: '从剪贴板粘贴图片进行分析',
    route: null,
    flag: 'paste',
    category: 'dev',
  },
  { cmd: '/doctor', label: '系统诊断', desc: '检查依赖、数据库、网络状态', route: 'doctor' },
  {
    cmd: '/state',
    label: '状态机诊断',
    desc: '查看启动/REPL/工具循环状态机的当前状态与最近转移历史',
    route: 'state',
    category: 'dev',
  },
  {
    cmd: '/health',
    label: '健康体检',
    desc: '统一自助诊断：运行时/数据目录/认证/网络/模型通道/外部后端/磁盘/内存 一条命令聚合，支持 --json',
    route: 'health',
    category: 'dev',
  },
  {
    cmd: '/maintain',
    label: '维护驾驶舱',
    desc: '单人维护者健康总览：元数据/架构债/基建裸奔/版本 一条命令看全 + 唯一下一步',
    route: 'maintain',
    category: 'dev',
  },
  {
    cmd: '/maintainer',
    label: '维护入口',
    desc: '查看维护地图、入口文档与分层验证命令',
    route: 'docs maintainer',
    category: 'dev',
  },
  {
    cmd: '/docs-check',
    label: '文档过时检查',
    desc: '改源码后哪些文档可能过时(过时提醒 + 产物重生成 + 内嵌值同步),--fix 修复 · --ai 出改稿建议',
    route: 'docs check',
    category: 'dev',
  },
  {
    cmd: '/publish',
    label: '发布工具',
    desc: '构建/发布 Python 包、导出 Docker/pip/npm 包、还原 origin code、自修复与自发布、推送 Git 远程',
    route: 'publish check',
  },
  {
    cmd: '/repo',
    label: '版本管理',
    desc: '小白安全版版本管理：看状态 / 保存版本 / 看历史 / 切分支 / 发布',
    route: 'repo status',
    category: 'dev',
  },
  {
    cmd: '/git',
    label: '工作区全貌',
    desc: '看当前工作区：位置 / 分支 / 远端 / 领先落后 / 待保存改动',
    route: 'repo workspace',
    category: 'dev',
  },
  {
    cmd: '/commit',
    label: '保存版本',
    desc: '保存一个版本快照（= git commit）：khy repo save "说明"',
    route: 'repo save',
    category: 'dev',
  },
  {
    cmd: '/push',
    label: '发布到远程',
    desc: '把保存的版本发布到远程仓库（= git push）',
    route: 'repo publish',
    category: 'dev',
  },
  {
    cmd: '/forge',
    label: '查找/侦察/拉取项目',
    desc: '在 GitHub/Gitee/GitLab 上搜索、侦察(元数据/结构/构建·部署提示)并克隆项目（search / recon / clone / pull）',
    route: 'forge help',
    category: 'dev',
  },
  {
    cmd: '/mobile',
    label: '手机扫码访问',
    desc: '生成二维码，手机扫描即可在同一局域网访问 Web 界面',
    route: 'mobile',
    category: 'dev',
  },
  { cmd: '/scan', label: '病毒扫描', desc: 'ClamAV 病毒扫描项目文件', route: null, flag: 'scan', category: 'security' },
  {
    cmd: '/security',
    label: '安全状态',
    desc: '安全状态、完整性校验、威胁扫描',
    route: null,
    flag: 'security-full',
    category: 'security',
  },
  {
    cmd: '/hardware',
    label: '硬件信息',
    desc: '查看硬件配置和本地模型推荐',
    route: null,
    flag: 'hardware',
    category: 'dev',
  },
  { cmd: '/review', label: '代码审查', desc: 'AI 审查当前 Git 改动', route: null, flag: 'review', category: 'dev' },
  {
    cmd: '/clipboard',
    label: '剪贴板',
    desc: 'Web AI 剪贴板中继 + Windows 图片粘贴桥接',
    route: null,
    flag: 'clipboard',
    category: 'dev',
  },
  {
    cmd: '/websearch',
    label: '联网搜索',
    desc: '通过 Kiro 搜索网页获取最新信息',
    route: null,
    flag: 'websearch',
    category: 'dev',
  },
  {
    cmd: '/linux',
    label: 'Linux 能力',
    desc: '网络诊断与基础 Linux 命令执行',
    route: 'linux help',
    category: 'dev',
  },
  {
    cmd: '/khyos',
    label: 'KHY OS 内核',
    desc: '进入裸机内核终端 (QEMU shell + KhyFS 磁盘)',
    route: 'khyos',
  },
  {
    cmd: '/shell',
    label: 'Shell 命令',
    desc: '执行 shell 命令（支持 --cwd/--timeout）',
    route: 'shell help',
    category: 'dev',
  },
  {
    cmd: '/deploy',
    label: '项目部署',
    desc: '把项目部署到指定位置并启动 (list/status/stop/logs)',
    route: 'deploy help',
    category: 'dev',
  },
  {
    cmd: '/portable',
    label: '便携版同步',
    desc: '把开发版最新代码增量同步到便携版 (sync/status)',
    route: 'portable help',
    category: 'dev',
  },
  {
    cmd: '/clean',
    label: '分级清理',
    desc: '清点并回收构建产物/可重装依赖/运行时状态 (--build/--deps/--runtime)',
    route: 'clean',
    category: 'dev',
  },
  {
    cmd: '/storage',
    label: '存储位置',
    desc: '查看磁盘/数据家位置，迁移到非系统盘防止系统盘崩溃 (status/migrate)',
    route: 'storage status',
    category: 'dev',
  },
  {
    cmd: '/backup',
    label: '数据备份',
    desc: '备份/恢复数据库与状态文件，SQLite 热备不停机 (create/list/verify/restore/prune)',
    route: 'backup status',
    category: 'data',
  },
  {
    cmd: '/uninstall',
    label: '完整卸载',
    desc: '预览并清理所有历史数据家/运行时残留 (默认仅预览，--yes 执行)',
    route: 'uninstall',
    category: 'dev',
  },
  {
    cmd: '/features',
    label: '功能索引',
    desc: '按类别浏览全部可用命令 (可 /features <关键字> 过滤)',
    route: 'features',
    category: 'dev',
  },
  {
    cmd: '/toollist',
    label: '工具清单',
    desc: '按类别浏览 khy 拥有的全部 AI 工具 (可 /toollist <关键字> 过滤)',
    route: 'toollist',
    category: 'dev',
  },
  {
    cmd: '/toolcheck',
    label: '工具体检',
    desc: '审计 khy 工具契约与命名冲突，保证工具精准可用 (可 --json)',
    route: 'toolcheck',
    category: 'dev',
  },
  {
    cmd: '/heal',
    label: '源码自愈',
    desc: '检查并修复缺失/损坏的运行时源码文件 (默认 dry-run；--apply 真修复)',
    route: 'heal',
    category: 'dev',
  },
  {
    cmd: '/job',
    label: '模板任务',
    desc: '从 markdown 模板实例化可复现任务 (list/new/jobs/status/reply)，对齐 Claude Code /job',
    route: 'job',
    category: 'workflow',
  },
  { cmd: '/update', label: '检查更新', desc: '检查并安装最新版本', route: 'update', category: 'dev' },
  {
    cmd: '/subscribe',
    label: '订阅指引',
    desc: 'AI 模型订阅与获取指南 (含国内方案)',
    route: null,
    flag: 'subscribe',
    category: 'workflow',
  },
  { cmd: '/arena', label: 'Arena 对比', desc: '多模型并行对比 (含排行榜)', route: 'arena', category: 'model' },
  { cmd: '/moa', label: 'MoA 合成', desc: '多模型并行 + aggregator 合成最终答案', route: 'moa', category: 'model' },
  {
    cmd: '/daemon',
    label: '守护进程',
    desc: '管理后台守护进程 (start/stop/status)',
    route: 'daemon status',
    category: 'dev',
  },
  { cmd: '/help', label: '帮助', desc: '显示所有可用命令', route: 'help' },
  { cmd: '/clear', label: '清屏', desc: '清除终端内容', route: 'clear' },
  {
    cmd: '/max',
    label: '最高精度',
    desc: '切换 AI 到最高精度模式',
    route: null,
    flag: 'effort-max',
  },
  {
    cmd: '/20x',
    label: '20 倍模式',
    desc: '满负荷档开关（effort=max + 扩展思考 + 更高工具迭代/并行子代理上限，对齐 CC Max 20x 体感）：`/20x on|off|status`',
    route: '20x',
    category: 'model',
  },
  { cmd: '/high', label: '高精度', desc: '切换 AI 到高精度模式', route: null, flag: 'effort-high' },
  {
    cmd: '/medium',
    label: '标准精度',
    desc: '切换 AI 到标准精度模式',
    route: null,
    flag: 'effort-medium',
  },
  {
    cmd: '/low',
    label: '快速模式',
    desc: '切换 AI 到快速响应模式',
    route: null,
    flag: 'effort-low',
  },
  {
    cmd: '/thinking',
    label: 'Thinking',
    desc: '切换扩展思考显示（on/off）',
    route: null,
    flag: 'thinking',
    category: 'model',
  },
  { cmd: '/vim', label: 'Vim Mode', desc: '切换 Vim 按键模式', route: null, flag: 'vim', category: 'dev' },
  {
    cmd: '/voice',
    label: 'Voice Mode',
    desc: '切换语音输入/输出',
    route: null,
    flag: 'voice',
    category: 'model',
  },
  {
    cmd: '/desktop',
    label: '桌面操控',
    desc: '开关鼠标/键盘/窗口自动化 (on/ask/strict/off)',
    route: null,
    flag: 'desktop',
    category: 'system',
  },
  { cmd: '/exit', label: '退出', desc: '保存对话并退出 khy OS', route: 'exit' },

  // Claude Code aligned slash commands
  {
    cmd: '/compact',
    label: 'Compact',
    desc: '压缩对话以节省上下文',
    route: null,
    flag: 'compact',
    category: 'workflow',
  },
  {
    cmd: '/snip',
    label: 'Snip',
    desc: '手动裁剪近期消息以释放上下文',
    route: null,
    flag: 'snip',
    category: 'workflow',
  },
  { cmd: '/config', label: 'Config', desc: '查看/编辑配置', route: null, flag: 'config', category: 'system' },
  {
    cmd: '/context',
    label: 'Context',
    desc: '查看当前上下文窗口占用',
    route: null,
    flag: 'context',
    category: 'workflow',
  },
  {
    cmd: '/diff',
    label: 'Diff',
    desc: '查看近期改动的 git diff',
    route: null,
    flag: 'diff',
    category: 'dev',
  },
  {
    cmd: '/effort',
    label: 'Effort',
    desc: '设置投入档位（low/medium/high）',
    route: null,
    flag: 'effort',
    category: 'model',
  },
  {
    cmd: '/env',
    label: 'Environment',
    desc: '查看环境信息',
    route: null,
    flag: 'env',
    category: 'system',
  },
  {
    cmd: '/export',
    label: 'Export',
    desc: '导出对话到文件',
    route: null,
    flag: 'export',
    category: 'data',
  },
  {
    cmd: '/fast',
    label: 'Fast Mode',
    desc: '切换快速响应模式',
    route: null,
    flag: 'fast',
    category: 'model',
  },
  { cmd: '/files', label: 'Files', desc: '列出上下文中的文件', route: null, flag: 'files', category: 'system' },
  { cmd: '/hooks', label: 'Hooks', desc: '管理生命周期钩子', route: null, flag: 'hooks', category: 'dev' },
  { cmd: '/login', label: 'Login', desc: 'API 认证登录', route: 'login' },
  { cmd: '/logout', label: 'Logout', desc: '清除认证信息', route: 'logout' },
  {
    cmd: '/user',
    label: '账号改名',
    desc: '重命名当前登录账号，旧名保留为登录别名(/user rename <新账号名>)',
    route: 'user rename',
    category: 'security',
  },
  { cmd: '/mcp', label: 'MCP', desc: '管理 MCP 服务器', route: null, flag: 'mcp', category: 'dev' },
  { cmd: '/plugin', label: 'Plugins', desc: '管理插件', route: 'plugin list', category: 'dev' },
  { cmd: '/session', label: 'Session', desc: '会话管理', route: null, flag: 'session', category: 'workflow' },
  {
    cmd: '/sessions',
    label: '历史会话',
    desc: '浏览/恢复/重命名/删除历史会话（list|show|resume|rename|delete）',
    route: 'session',
    category: 'workflow',
  },
  { cmd: '/share', label: 'Share', desc: '分享当前对话', route: null, flag: 'share', category: 'workflow' },
  { cmd: '/stats', label: 'Stats', desc: '查看会话统计', route: null, flag: 'stats', category: 'data' },
  { cmd: '/status', label: 'Status', desc: '查看当前状态', route: null, flag: 'status', category: 'system' },
  {
    cmd: '/summary',
    label: 'Summary',
    desc: '总结当前对话',
    route: null,
    flag: 'summary',
    category: 'workflow',
  },
  {
    cmd: '/tasks',
    label: 'Tasks',
    desc: '查看与控制运行时任务',
    route: null,
    flag: 'tasks',
    category: 'workflow',
  },
  { cmd: '/theme', label: 'Theme', desc: '切换配色主题', route: null, flag: 'theme', category: 'dev' },
  { cmd: '/upgrade', label: 'Upgrade', desc: '检查并安装更新', route: 'update', category: 'dev' },
  { cmd: '/usage', label: 'Usage', desc: '查看用量统计', route: 'usage', category: 'data' },
  { cmd: '/version', label: 'Version', desc: '查看版本信息', route: 'version', category: 'system' },
  {
    cmd: '/branch',
    label: 'Branch',
    desc: '创建/切换 git 分支',
    route: null,
    flag: 'branch',
    category: 'dev',
  },
  {
    cmd: '/worktree',
    label: '工作区隔离',
    desc: '开/退隔离 git worktree（enter [名称] | exit [keep|remove] | list | status）',
    route: null,
    flag: 'worktree',
    category: 'dev',
  },
  { cmd: '/debug', label: 'Debug', desc: '调试工具调用', route: null, flag: 'debug', category: 'dev' },
  { cmd: '/stickers', label: 'Stickers', desc: '趣味贴纸', route: null, flag: 'stickers', category: 'system' },
  {
    cmd: '/learn',
    label: '学习课程',
    desc: '从零学习 KHY OS 交互式课程 (10 层递进)',
    route: 'learn',
    category: 'workflow',
  },
  {
    cmd: '/checkpoint',
    label: '保存检查点',
    desc: '手动保存当前项目状态（可通过 /rollback 恢复）',
    route: null,
    flag: 'checkpoint',
    category: 'workflow',
  },
  {
    cmd: '/rollback',
    label: '回滚项目',
    desc: '回滚到最近的自动或手动检查点',
    route: null,
    flag: 'rollback',
    category: 'workflow',
  },
  // ── 补齐: ROUTER_COMMANDS 中有但此前从不出现在 / 菜单的命令 ──
  { cmd: '/docs', label: '文档中心', desc: '查看和维护项目文档', route: 'docs quickstart', category: 'dev' },
  { cmd: '/cloud', label: '云服务', desc: '管理云服务配置', route: 'cloud status', category: 'workflow' },
  { cmd: '/persona', label: '人格预设', desc: '切换 AI 人格预设', route: 'persona', category: 'model' },
  { cmd: '/log', label: '日志查看', desc: '查看系统日志', route: 'log tail', category: 'dev' },
  { cmd: '/train', label: '模型训练', desc: '管理模型训练', route: 'train status', category: 'workflow' },
  { cmd: '/compute', label: '计算资源', desc: '管理计算资源', route: 'compute status', category: 'workflow' },
  { cmd: '/agent', label: '代理管理', desc: '管理 AI 代理', route: 'agent list', category: 'workflow' },
  { cmd: '/admin', label: '系统管理', desc: '系统管理面板', route: 'admin status', category: 'dev' },
  { cmd: '/habit', label: '习惯分析', desc: '查看使用习惯分析', route: 'habit predict', category: 'analysis' },
  { cmd: '/services', label: '服务状态', desc: '查看外部服务状态', route: 'services list', category: 'dev' },
  { cmd: '/khymodel', label: 'KHY 模型', desc: '查看 KHY/Ollama/本地模型', route: 'khymodel list', category: 'model' },
  { cmd: '/convert', label: '格式转换', desc: '文档格式转换', route: 'convert', category: 'dev' },
  { cmd: '/sync', label: '数据同步', desc: '同步数据到云端', route: 'sync status', category: 'workflow' },
  { cmd: '/manage', label: '维护管理', desc: '系统维护管理', route: 'manage', category: 'dev' },
  { cmd: '/skin', label: '皮肤主题', desc: '切换界面皮肤', route: 'skin', category: 'dev' },
  { cmd: '/workflow', label: '工作流', desc: '工作流编排管理', route: 'workflow list', category: 'workflow' },
  { cmd: '/remote', label: '远程开发', desc: '远程开发管理', route: 'remote connect', category: 'dev' },
  { cmd: '/pr', label: 'PR 管理', desc: '管理 Pull Request', route: 'pr create', category: 'workflow' },
  { cmd: '/ci', label: 'CI 状态', desc: '查看 CI 状态', route: 'ci status', category: 'dev' },
  { cmd: '/extension', label: '扩展管理', desc: '管理扩展插件', route: 'extension list', category: 'workflow' },
];

// ── 声明式命令别名 SSOT(收敛「命令过载」的编译期机制)──────────────────────────
// 背景(khyos 自审 #7「命令过载·173 命令重叠·/schedule vs /cron、/push vs /repo publish、
// /sandbox vs /sandbox-toggle」)。这些重叠**几乎全是有意的**——多为 Claude Code 名别名,
// route 指向 khy 既有 canonical(见各 BUILTIN_SLASH_COMMANDS 条目 desc「对齐 Claude Code …
// → khy …」)。但「有意」只写在自由文本 desc 里,**从无机器可判的声明**:于是「这条 /cmd
// 是那条的别名」只能靠人肉读注释发现,新加一条撞了别人 route 也无人察觉——正是报告说的
// 「叠加式无收敛」。本表把「哪些 slash 命令是有意别名、别名指向哪个 canonical route」变成
// **单一声明式真源**:commandOverlapAudit 据此把 route 碰撞分成 declared(有意别名,放行)与
// undeclared(未声明漂移,守卫失败)。未来再撞 route 而不在此登记 → 守卫拦下。
//   key = 别名 slash 命令(含前导 /);value = 它有意共享的 canonical route。
const COMMAND_ALIASES = {
  '/schedule': 'cron', // CC /schedule → khy /cron
  '/apikey': 'gateway config', // /apikey → /provider 的 gateway config
  '/local-memory': 'memory', // CC /local-memory → khy /memory
  '/sandbox': 'sandbox-toggle', // CC /sandbox → khy /sandbox-toggle
  '/skills': 'skill list', // CC /skills → khy /skill list
  '/upgrade': 'update', // CC /upgrade → khy /update
  '/mode': 'persona', // CC /mode → khy /persona(见该条目 desc)
  '/commit-push-pr': 'pr create', // CC /commit-push-pr → khy /pr create
  '/learn-skill': 'skill learn', // Hermes /learn → khy /skill learn
};

function inferCategory(commandName = '') {
  return CATEGORY_BY_COMMAND[String(commandName || '').trim()] || 'system';
}

function _cloneArray(values) {
  return Array.isArray(values) ? [...values] : [];
}

/**
 * The LAZY accessor for the self-registering command list (P1-2 startup perf).
 *
 * Why it must be lazy: consumers of this module call the two functions below
 * during their OWN module load — `cli/featureCapabilityMap.js:4` builds
 * KNOWN_COMMANDS from `getRouterCommandNames()`, and `cli/replSession.js:170`
 * puts featureCapabilityMap on the startup graph. Triggering commandAutoRegistry's
 * full handlers/ prescan from here would charge the pre-login startup graph
 * 100-290ms (measured `require('./featureCapabilityMap')` line item; almost all
 * of it is commandAutoRegistry's readFileSync over 157 sources).
 *
 * How: try `peekCachedCommandNames()` first — it only reads the prescan cache and
 * does NOT touch registry state (a hit does not even run init()); only a miss or
 * a disabled cache (KHY_COMMAND_REGISTRY_CACHE=0) falls back to
 * `getCommandNames()`, i.e. the historical behaviour (full prescan, with the
 * registry writing the cache back). Both paths yield a byte-identical command
 * set (the cache IS the result of the previous full prescan).
 *
 * Correctness never rests on the cache: commandAutoRegistry.dispatch() force-
 * rescans and refreshes the cache whenever a command cannot be found, so a stale
 * cache can at worst delay one command by a single miss — it can never lose it.
 *
 * @returns {string[]} self-registered command names; registry unavailable → []
 *                     (falls back to the static list)
 */
function _autoRegistryCommandNames() {
  try {
    const autoRegistry = require('../cli/commandAutoRegistry');
    if (typeof autoRegistry.peekCachedCommandNames === 'function') {
      const cached = autoRegistry.peekCachedCommandNames();
      if (cached) {
        return cached;
      }
    }
    return autoRegistry.getCommandNames();
  } catch {
    /* best-effort; auto-registry unavailable → fall back to static list */
    return [];
  }
}

function getRouterCommandNames() {
  const names = [...ROUTER_COMMANDS];
  // Auto-supplement from self-registering command manifests.
  // Handlers that export a manifest don't need manual entries above.
  for (const name of _autoRegistryCommandNames()) {
    if (!names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

function getRouterSubCommands() {
  const out = {};
  for (const [name, values] of Object.entries(ROUTER_SUB_COMMANDS)) {
    out[name] = _cloneArray(values);
  }
  // Auto-subCommand declarations from self-registering command manifests.
  // Same lazy accessor: consumers reach this function during their module load
  // (see _autoRegistryCommandNames).
  try {
    const autoRegistry = require('../cli/commandAutoRegistry');
    const completions =
      typeof autoRegistry.peekCachedCompletions === 'function'
        ? autoRegistry.peekCachedCompletions()
        : null;
    const defs = completions || autoRegistry.getCompletions();
    for (const def of defs) {
      if (def.subCommands && def.subCommands.length > 0 && !out[def.name]) {
        out[def.name] = [...def.subCommands];
      }
    }
  } catch {
    /* best-effort */
  }
  return out;
}

// 斜杠菜单二级的「flag 参数建议」——取值由菜单直接给出(非 router 逐参数解析)的
// 命令档位,如 /lang 的语言档、/sandbox-toggle 的开关档。既有优先:同名命令若
// ROUTER_SUB_COMMANDS 已声明,以 router 真源为准,此处仅补位。
const MENU_SUB_SUGGESTIONS = {
  'sandbox-toggle': ['on', 'off', 'auto', 'toggle', 'status'],
  lang: ['zh', 'en', 'auto'],
};

/**
 * Slash-menu second-level entries: ROUTER_SUB_COMMANDS ∪ MENU_SUB_SUGGESTIONS.
 * Single source of truth for both the Ink TUI (useCompletions.computeSlash)
 * and the classic REPL submenu. Always returns fresh clones — callers may
 * mutate the result without polluting the schema.
 */
function getMenuSubCommands() {
  const out = getRouterSubCommands();
  for (const [name, values] of Object.entries(MENU_SUB_SUGGESTIONS)) {
    if (!out[name]) {
      out[name] = _cloneArray(values);
    }
  }
  return out;
}

/* ── 命令面板元数据 ────────────────────────────────────────────────────────
 * 「/」菜单从「模糊匹配候选列表」升级成「命令面板」所需的三张表。放在本文件
 * 是因为命令注册表的语义真源就在这里 —— 类目、关键字、快捷键、弃用标记都是
 * **命令自身的属性**，不该由渲染层去猜。
 *
 * 与既有 `category` **并存**而非替换：`category`（model/data/security/dev/
 * workflow/system/analysis）是**着色**用的词表，别的调用方按它取色；面板里
 * 命令名一律用主题前景色，类目只用来分组。于是另立一套 `panelCategory`，
 * `inferCategory` 的既有语义一个字没动（改它会外溢到别的调用方）。
 */

/** 面板的 7 个类目与组头文案。顺序 = 面板里的组顺序。 */
const PANEL_CATEGORY_GROUPS = Object.freeze([
  Object.freeze({ key: 'session', header: '会话' }),
  Object.freeze({ key: 'model', header: '模型与通道' }),
  Object.freeze({ key: 'gateway', header: '网关' }),
  Object.freeze({ key: 'security', header: '权限与模式' }),
  Object.freeze({ key: 'tool', header: '工具与扩展' }),
  Object.freeze({ key: 'system', header: '系统' }),
  Object.freeze({ key: 'help', header: '帮助' }),
]);

/** 旧类目 → 面板类目的粗映射。逐条纠偏在 PANEL_CATEGORY_MEMBERS 里。 */
const PANEL_CATEGORY_BY_OLD = Object.freeze({
  model: 'model',
  data: 'session',
  security: 'security',
  dev: 'tool',
  workflow: 'tool',
  system: 'system',
  analysis: 'session',
  default: 'tool',
});

/**
 * 逐命令的类目归属（空格分隔的命令名清单，按面板类目分桶）。
 *
 * 为什么用清单而不是 200 行 key:value：面板的类目**会变**（用户反馈一次就改
 * 一组），清单一桶一行、改一桶不动别的，比散落的 key:value 好读也好改。
 * 未列出的命令走 PANEL_CATEGORY_BY_OLD 的粗映射。
 */
const PANEL_CATEGORY_MEMBERS = Object.freeze({
  session: [
    'clear', 'new', 'reset', 'folded', 'trace', 'history', 'compact', 'resume',
    'context', 'session', 'sessions', 'checkpoint', 'rollback', 'turn-rollback',
    'memory', 'local-memory', 'knowledge', 'prompt', 'prompt compose',
    'prompt normalize', 'prompt optimize', 'growth', 'export', 'backup',
    'recap', 'thinkback', 'summary', 'share', 'snip', 'force-snip', 'rewind',
    'copy', 'rename', 'tag', 'feedback', 'bug', 'issue', 'sync', 'claim-main',
  ],
  model: [
    'model', 'models', 'runtime', 'khymodel', 'arena', 'moa', '20x', 'max',
    'high', 'medium', 'low', 'thinking', 'voice', 'effort', 'fast', 'poor',
    'persona', 'role', 'mode', 'mind', 'study', 'advisor', '20x',
  ],
  gateway: [
    'gateway', 'provider', 'apikey', 'local', 'pool', 'cost', 'stats', 'usage',
    'channels', 'route', 'bridge', 'proxy', 'cloud', 'compute', 'train',
    'model-catalog', 'upgrade',
  ],
  security: [
    'sandbox', 'sandbox-toggle', 'vault', 'local-vault', 'permissions',
    'security-review', 'scan', 'security', 'login', 'logout', 'user', 'intent',
    'autonomy', 'proactive', 'vim', 'instructions', 'hooks',
  ],
  tool: [
    'commit', 'debug', 'gitignore', 'add-dir', 'perf-issue', 'init-verifiers',
    'debug-tool-call', 'heapdump', 'break-cache', 'reload-plugins',
    'commit-push-pr', 'autofix-pr', 'ide', 'web-tools', 'monitor', 'init',
    'cleanup', 'self', 'image', 'image2web', 'paste', 'doctor', 'state',
    'docs-check', 'publish', 'repo', 'git', 'push', 'forge', 'shell', 'diff',
    'mcp', 'plugin', 'branch', 'worktree', 'ci', 'remember', 'agents',
    'agent-assets', 'skill', 'skills', 'skill-learning', 'skill-search',
    'learn-skill', 'workflows', 'workflow', 'subscribe-pr', 'pr-comments',
    'undo', 'cron', 'schedule', 'coordinator', 'ultraplan', 'assistant',
    'brief', 'buddy', 'plan', 'ulw-loop', 'profile', 'ext', 'goal', 'mesh',
    'notify', 'msg', 'wx', 'feishu', 'wxscan', 'job', 'subscribe', 'tasks',
    'learn', 'agent', 'extension', 'pr', 'btw', 'onboarding', 'toollist',
    'toolcheck', 'heal', 'features', 'storage',
    // 内建技能（英文技能包）——它们是「工具与扩展」而不是「系统」。
    'api-and-interface-design', 'batch', 'browser-testing-with-devtools',
    'ci-cd-and-automation', 'claude-api', 'code-review-and-quality',
    'code-simplification', 'context-engineering', 'create-mcp-server',
    'create-skill', 'debugging-and-error-recovery', 'deprecation-and-migration',
    'documentation-and-adrs', 'doubt-driven-development', 'dream',
    'frontend-beautify', 'frontend-ui-engineering', 'git-workflow-and-versioning',
    'hunter', 'idea-refine', 'incremental-implementation', 'init-project',
    'interview-me', 'loop', 'pdf', 'performance-optimization',
    'planning-and-task-breakdown', 'review-pr', 'security-and-hardening',
    'shipping-and-launch', 'simplify', 'skillify', 'source-driven-development',
    'spec-driven-development', 'stuck', 'test-driven-development',
    'update-config', 'using-agent-skills', 'verify',
  ],
  system: [
    'config', 'env', 'files', 'desktop', 'exit', 'deploy', 'portable',
    'uninstall', 'daemon', 'admin', 'services', 'log', 'linux', 'hardware',
    'mobile', 'khyos', 'theme', 'color', 'lang', 'output-style', 'skin',
    'statusline', 'terminal-setup', 'release-notes', 'add-dir', 'gitignore',
    'maintain', 'maintainer', 'clean', 'cleandisk', 'update', 'version',
    'status', 'convert', 'manage', 'remote', 'clipboard', 'websearch',
    'storage', 'stickers',
  ],
  help: ['help', 'keybindings', 'docs'],
});

/**
 * 命令面板的逐命令附加元数据。
 *
 * - keywords —— 额外检索词。命令名分段之外的中文/别名说法（「模型」「记忆」
 *   之类），让用户用**中文**也能搜到命令。
 * - shortcut —— 面板快捷键列里显示的键位。**只登记在真实输入处理器里确实
 *   存在的绑定**（App.js 全局链 / chatChords），否则就是假承诺。
 *   显示为紧凑写法：M = Meta（Windows 键 / macOS ⌘），^ = Ctrl。
 * - deprecated —— 已弃用命令。面板默认不显示它，只有用户打出全名才露出来
 *   并标 [已弃用]。当前仓里**没有**真正废弃的命令，故本表暂空 —— 机制
 *   建好、有单测兜着，等真有命令下架时往里加一行即可。
 */
const PANEL_COMMAND_META = Object.freeze({
  model: { keywords: ['模型', '切换模型', '换模型'], shortcut: 'M-P' },
  thinking: { keywords: ['思考', '扩展思考'] },
  fast: { keywords: ['快速', '快速模式'], shortcut: 'M-O' },
  tasks: { keywords: ['任务', '任务清单'], shortcut: '^T' },
  keybindings: { keywords: ['快捷键', '按键', '键位'], shortcut: '?' },
  help: { keywords: ['帮助', '命令列表', '能用什么'] },
  memory: { keywords: ['记忆', 'khy.md'] },
  'local-memory': { keywords: ['本地记忆'] },
  permissions: { keywords: ['权限', '授权'] },
  provider: { keywords: ['服务商', '供应商', '端点'] },
  gateway: { keywords: ['网关', '通道'] },
  vault: { keywords: ['密钥', '机密', 'token'] },
  'sandbox-toggle': { keywords: ['沙箱'] },
  effort: { keywords: ['努力档', '推理强度'] },
  persona: { keywords: ['人格', '行为预设'] },
  mode: { keywords: ['预设'] },
  cost: { keywords: ['花费', '费用'] },
  usage: { keywords: ['用量', '统计'] },
  new: { keywords: ['新建', '开新会话'] },
  clear: { keywords: ['清屏', '清除'] },
  compact: { keywords: ['压缩', '省上下文'] },
  history: { keywords: ['历史', '过往对话'] },
  resume: { keywords: ['恢复', '接上次'] },
  exit: { keywords: ['退出', '离开'] },
  docs: { keywords: ['文档'] },
});

/** 面板类目 → 组头文案的查表（PANEL_CATEGORY_GROUPS 的反向索引）。 */
const PANEL_CATEGORY_HEADER = Object.freeze(
  PANEL_CATEGORY_GROUPS.reduce((acc, g) => {
    acc[g.key] = g.header;
    return acc;
  }, {})
);

/** 命令名 → 面板类目。逐条纠偏优先，其余走旧类目的粗映射。 */
const PANEL_CATEGORY_INDEX = (() => {
  const idx = new Map();
  for (const [key, names] of Object.entries(PANEL_CATEGORY_MEMBERS)) {
    for (const n of names) idx.set(n, key);
  }
  return idx;
})();

/**
 * 一条命令在面板里的类目。
 * @param {string} commandName 命令名（可带或不带前导 /）
 * @param {string} [legacyCategory] 旧类目（inferCategory 的结果），缺省自己算
 * @returns {string} 面板类目 key
 */
function getPanelCategory(commandName = '', legacyCategory = '') {
  const name = String(commandName || '').trim().replace(/^\/+/, '');
  if (!name) return 'tool';
  const override = PANEL_CATEGORY_INDEX.get(name);
  if (override) return override;
  const old = legacyCategory || inferCategory(name);
  return PANEL_CATEGORY_BY_OLD[old] || 'tool';
}

/**
 * 一条命令的面板元数据（关键字 / 快捷键 / 弃用标记）。
 * @param {string} commandName 命令名（可带或不带前导 /）
 * @returns {{keywords: string[], shortcut: string, deprecated: boolean}}
 */
function getPanelMeta(commandName = '') {
  const name = String(commandName || '').trim().replace(/^\/+/, '');
  const meta = PANEL_COMMAND_META[name] || null;
  return {
    keywords: meta && meta.keywords ? [...meta.keywords] : [],
    shortcut: (meta && meta.shortcut) || '',
    deprecated: !!(meta && meta.deprecated),
  };
}

function getBuiltinSlashCommands() {
  return BUILTIN_SLASH_COMMANDS.map((item) => {
    const cmd = String(item.cmd || '').trim();
    const name = cmd.replace(/^\/+/, '');
    const meta = PANEL_COMMAND_META[name] || null;
    return {
      ...item,
      category: item.category || inferCategory(name),
      // 面板自有的那套元数据（与上面的 category 并存：category 给着色用，
      // panelCategory 给分组用 —— 面板里命令名一律用主题前景色，不着色）。
      panelCategory: getPanelCategory(name),
      keywords: meta && meta.keywords ? [...meta.keywords] : [],
      shortcut: (meta && meta.shortcut) || '',
      deprecated: !!(meta && meta.deprecated),
    };
  });
}

function getStaticSlashCommands() {
  return getBuiltinSlashCommands();
}

/**
 * Full canonical command schema for lint/test/introspection use.
 *
 * Shape:
 * - name: string
 * - subCommands: string[]
 * - slash: { cmd, label, desc, route, flag, category } | null
 * - aliases: string[]
 * - flags: string[]
 * - category: string
 */
function getCommandSchema() {
  const ordered = [];
  const byName = new Map();

  for (const name of ROUTER_COMMANDS) {
    const entry = {
      name,
      subCommands: _cloneArray(ROUTER_SUB_COMMANDS[name]),
      slash: null,
      aliases: [],
      flags: [],
      category: inferCategory(name),
    };
    ordered.push(name);
    byName.set(name, entry);
  }

  for (const slash of getBuiltinSlashCommands()) {
    const name = String(slash.cmd || '').replace(/^\/+/, '');
    if (!name) {
      continue;
    }

    let entry = byName.get(name);
    if (!entry) {
      entry = {
        name,
        subCommands: [],
        slash: null,
        aliases: [],
        flags: [],
        category: slash.category || inferCategory(name),
      };
      byName.set(name, entry);
      ordered.push(name);
    }

    entry.slash = {
      cmd: slash.cmd,
      label: slash.label,
      desc: slash.desc,
      route: slash.route ?? null,
      flag: slash.flag ?? null,
      category: slash.category || entry.category,
    };

    if (slash.flag) {
      entry.flags = [...new Set([...entry.flags, slash.flag])];
    }

    if (!entry.category || entry.category === 'system') {
      entry.category = slash.category || inferCategory(name);
    }
  }

  return ordered.map((name) => {
    const entry = byName.get(name);
    return {
      ...entry,
      subCommands: _cloneArray(entry.subCommands),
      aliases: _cloneArray(entry.aliases),
      flags: _cloneArray(entry.flags),
      slash: entry.slash ? { ...entry.slash } : null,
    };
  });
}

function getCommandAliases() {
  const out = {};
  for (const [alias, route] of Object.entries(COMMAND_ALIASES)) {
    out[alias] = route;
  }
  return out;
}

module.exports = {
  getCommandSchema,
  getRouterCommandNames,
  getRouterSubCommands,
  getMenuSubCommands,
  MENU_SUB_SUGGESTIONS,
  getBuiltinSlashCommands,
  getStaticSlashCommands,
  getCommandAliases,
  inferCategory,
  getPanelCategory,
  getPanelMeta,
  PANEL_CATEGORY_GROUPS,
  PANEL_CATEGORY_HEADER,
  PANEL_COMMAND_META,
};
