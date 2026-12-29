'use strict';

/**
 * desktopControl — Khyos 的「眼、耳、嘴、手」桌面操控子系统（DESIGN-ARCH-056）。
 *
 * 单一导入面 DesktopController：让 Khyos 能看屏幕、听语音、说话，并模拟真实鼠标/键盘
 * 操控电脑、填写表单。四感官统一在一个门面后：
 *
 *   眼 see()/screenshot()  截屏 → 可喂给 OCR/多模态「看懂」屏幕   （screenCapture）
 *   手 click/type/...      模拟鼠标键盘                          （inputController）
 *      fillForm()          原生/Web 表单自动填写                  （formFiller）
 *   嘴 speak()             文本朗读                              （voiceBridge→voiceService）
 *   耳 listen()            录音转写                              （voiceBridge→voiceService）
 *
 * 安全铁律：**所有 capture/actuate 操作必先过 safetyGate**（见 safetyGate.js）。
 * 门面是唯一对外入口，因此「先授权后操作」在此被结构性保证——绕过门面直接调底层
 * 模块等于绕过审批，仅限内部/测试。默认 KHY_DESKTOP_CONTROL=off → 一切操控被拒。
 */

const detector = require('./backendDetector');
const backgroundActuator = require('./backgroundActuator');
const elementModel = require('./elementModel');
const formFiller = require('./formFiller');
const inputController = require('./inputController');
const safetyGate = require('./safetyGate');
const screenCapture = require('./screenCapture');
const uiInspector = require('./uiInspector');
const voiceBridge = require('./voiceBridge');
const windowController = require('./windowController');
const { WorkflowRecorder } = require('./workflowRecorder');

/**
 * 统一授权包装：op 先过闸门，放行才执行 fn；actuate 成功后计入熔断预算。
 * @returns 闸门拒绝时返回 { success:false, denied:true, reason }。
 */
async function _guarded(op, ctx, fn) {
  const decision = await safetyGate.authorize(
    { op, sessionId: ctx.sessionId, params: ctx.params },
    ctx.io || {}
  );
  if (!decision.allow) {
    return { success: false, denied: true, op, reason: decision.reason, mode: decision.mode };
  }
  const result = await fn();
  if (result && result.success !== false && safetyGate.classifyOp(op) === 'actuate') {
    safetyGate.noteActuation(ctx.sessionId, op);
  }
  return result;
}

// Module-level shared recording sink used by CLI `workflow record` (shared:true):
// controllers created while the recording is active attach to the same WorkflowRecorder
// so tool-invoked DesktopControllers also feed the demo timeline.
let _sharedRecorder = null;

class DesktopController {
  /** @param {object} [opts] { sessionId, io } —— io 透传给 safetyGate（gatewayEvaluate/prompter/budget）。 */
  constructor(opts = {}) {
    this.sessionId = opts.sessionId || '__default__';
    this.io = opts.io || {};
    // 允许测试注入替身。
    this._detector = opts.detector || detector;
    this._capture = opts.screenCapture || screenCapture;
    this._input = opts.inputController || inputController;
    this._window = opts.windowController || windowController;
    this._form = opts.formFiller || formFiller;
    this._voice = opts.voiceBridge || voiceBridge;
    this._inspector = opts.uiInspector || uiInspector;
    this._background = opts.backgroundActuator || backgroundActuator;
    // 最近一次感知到的元素清单（供 clickElement / fillForm 按引用寻址）。
    this._lastElements = [];
    // 批次取消标志（runBatch 每步前检查；cancelBatch 供宿主/急停卡置位）。
    this._batchCancelled = false;
    // Workflow recording state (null when not recording).
    this._recorder = null;
    this._recorderGuard = 0;
    this._recordHooks = null;
    this._recorderIsShared = false;
    this._sharedRecorderOwner = false;
    if (_sharedRecorder && _sharedRecorder.active) {
      this._recorder = _sharedRecorder;
      this._recorderIsShared = true;
      this._sharedRecorderOwner = false;
      this._installRecordHooks();
    }
  }

  _ctx(params) {
    return { sessionId: this.sessionId, params, io: this.io };
  }

  // ── 能力探测（只读，无需授权）──────────────────────────────────
  capabilities() {
    const caps = this._detector.detect();
    const voice = this._voice.capabilities();
    const canBackgroundActuate =
      !!(this._background && typeof this._background.isSupported === 'function') &&
      this._background.isSupported(caps.platform);
    return {
      success: true,
      platform: caps.platform,
      eyes: caps.eyes,
      perception: caps.perception,
      hands: caps.hands,
      background: { supported: canBackgroundActuate },
      mouth: voice.mouth,
      ears: voice.ears,
      summary: {
        canSee: caps.summary.canSee,
        canPerceive: caps.summary.canPerceive,
        canActuate: caps.summary.canActuate,
        canBackgroundActuate: canBackgroundActuate,
        canSpeak: voice.mouth.available,
        canHear: voice.ears.available,
      },
      gate: safetyGate.inspect(this.sessionId),
    };
  }

  // ── 眼 ─────────────────────────────────────────────────────────
  screenshot(opts = {}) {
    return _guarded('screenshot', this._ctx(opts), () => this._capture.capture(opts));
  }

  /**
   * 目标窗口别名归一：调用方可以写 app / window / target / targetName，含义相同
   * ——「这次感知/操作针对哪个顶层窗口」。给了目标就必须定域，不给才回退旧行为。
   * @returns {{targetName?: string}}
   */
  _targetNameOf(opts = {}) {
    const raw = opts.targetName || opts.app || opts.window || opts.target;
    const name = raw == null ? '' : String(raw).trim();
    return name ? { targetName: name } : {};
  }

  /**
   * desktopIcons()：直接枚举桌面图标清单（Windows 用 SysListView32「FolderView」，
   * 无截图/OCR/视觉依赖），回答「桌面上有什么」比 OCR 截图更可靠。
   * 归 capture 类受闸门管辖。非 Windows 平台回退普通无障碍树。
   * @param {object} [opts] { clickableOnly }
   */
  desktopIcons(opts = {}) {
    return _guarded('inspect', this._ctx(opts), async () => {
      const r = await this._inspector.inspect({ ...opts, desktop: true }, {});
      if (r && r.success && Array.isArray(r.elements)) {
        this._lastElements = r.elements;
      }
      return r;
    });
  }

  /**
   * see()：截屏 + 可选 OCR + 可选结构化元素清单，合成一个 AI 可直接操控的「场景」。
   * 默认 elements:true → 附上可点击/可填写元素（让 AI 知道屏幕上有什么、怎么点）。
   * @param {object} opts { region, ocr:boolean, ocrFn, elements:boolean }
   */
  async see(opts = {}) {
    const shot = await this.screenshot(opts);
    if (!shot || shot.success === false) {
      return shot;
    }

    let out = { ...shot, recognized: null };
    if (opts.ocr) {
      try {
        const ocrFn = opts.ocrFn || _defaultOcr;
        const ocrOptions = opts.ocrOptions || {};
        out.recognized = await ocrFn(shot.path, ocrOptions);
      } catch (e) {
        out = { ...out, ocrError: (e && e.message) || String(e) };
      }
    }

    // 结构化感知：默认开（除非显式 elements:false）。失败不影响截图主路径。
    // 目标窗口透传：截图是全屏幕的，但元素清单必须定域到调用方点名的窗口。
    if (opts.elements !== false) {
      const scene = await this.inspect({
        region: opts.region,
        clickableOnly: opts.clickableOnly,
        ...this._targetNameOf(opts),
      });
      if (scene && scene.success) {
        out.elements = scene.elements;
        out.marks = scene.marks;
        out.clickable = scene.clickable;
        out.elementSource = scene.source;
      } else {
        out.elements = [];
        out.marks = [];
        out.clickable = [];
        out.perceptionError = scene && scene.error;
        out.perceptionHints = scene && scene.installHints;
      }
    }
    return out;
  }

  /**
   * inspect()：抓目标屏幕的结构化可操控元素清单（无障碍树）。归 capture 类，受闸门管辖。
   * 记住结果到会话，供随后 clickElement/fillForm 按 id/名称引用。
   * @param {object} opts { region, clickableOnly, app } — app 指定顶层窗口标题；
   *   不传则回退「当前焦点窗口」，此时读到的是焦点所在应用，不是你刚激活的窗口。
   */
  inspect(opts = {}) {
    return _guarded('inspect', this._ctx(opts), async () => {
      const r = await this._inspector.inspect({ ...opts, ...this._targetNameOf(opts) }, {});
      if (r && r.success && Array.isArray(r.elements)) {
        this._lastElements = r.elements;
      }
      return r;
    });
  }

  /**
   * observe()：一步到位的「看清现场」——截屏 + 结构化元素 +（可选）OCR，合成完整场景。
   * 这是给 AI 的主感知入口：拿到 screenshot 路径(给多模态看) + marks(可点击结构化数据)。
   */
  async observe(opts = {}) {
    return this.see({ ...opts, elements: true, ocr: !!opts.ocr });
  }

  /**
   * clickElement()：按引用（元素 id "e3" / 序号 / 名称「提交」）点击——「让 AI 知道怎么操控」。
   * 先在已知元素里寻址，未知则即时 inspect 一次再寻址；解析出中心点后走 guarded 点击。
   * @param {string|number} ref
   * @param {object} [opts] { elements:[…], kind:'click'|'doubleClick'|'rightClick', refresh:boolean }
   */
  async clickElement(ref, opts = {}) {
    const located = await this._locateElement(ref, opts);
    if (!located.ok) {
      return located.result;
    }
    const el = located.element;

    const kind = ['click', 'doubleClick', 'rightClick'].includes(opts.kind) ? opts.kind : 'click';

    // 后台元素级动作优先（不移动鼠标、不抢焦点）：仅 clickElement 引用带无障碍定位标识、
    // 且未显式 background:false 时尝试；不支持/失败则回退前台坐标点击并记录原因。
    let backgroundAttempt = null;
    if (kind === 'click' && opts.background !== false && elementModel.hasBackgroundLocator(el)) {
      const bg = await _guarded('clickElement', this._ctx({ ref, elementId: el.id, background: true }), () =>
        this._background.invoke(el, { ...opts, targetName: this._backgroundTargetName(el, opts) }, { platform: opts.platform })
      );
      if (bg && bg.success) {
        return {
          ...bg,
          target: { id: el.id, name: el.name, role: el.role, center: el.center },
          ambiguous: located.ambiguous,
          candidates: located.candidates,
        };
      }
      if (bg && bg.denied) {
        return bg;
      }
      backgroundAttempt = bg || { success: false, error: '后台元素激活失败' };
      if (opts.fallback === false || opts.background === true) {
        return {
          ...backgroundAttempt,
          success: false,
          target: { id: el.id, name: el.name, role: el.role, center: el.center },
          ambiguous: located.ambiguous,
          candidates: located.candidates,
        };
      }
    }

    const result = await this[kind](el.center.x, el.center.y);
    return {
      ...result,
      target: { id: el.id, name: el.name, role: el.role, center: el.center },
      background: false,
      method: 'foreground',
      ...(backgroundAttempt ? { backgroundAttempt } : {}),
      ambiguous: located.ambiguous,
      candidates: located.candidates,
    };
  }

  /** 后台动作的目标窗口名：显式 opts.app 优先，其次元素自带的 tree window 标题。 */
  _backgroundTargetName(el, opts = {}) {
    const explicit = this._targetNameOf(opts).targetName;
    if (explicit) {
      return explicit;
    }
    const loc = el && el.locator;
    return (loc && loc.window) || (el && el.window) || '';
  }

  /**
   * setElementValue()：按元素引用后台写入文本（UIA ValuePattern / AXValue），不聚焦不点击。
   * 平台不支持或元素缺定位时诚实返回失败，并提示回退 clickElement+type。
   */
  async setElementValue(ref, value, opts = {}) {
    if (typeof value !== 'string') {
      return { success: false, error: 'setElementValue 的 value 必须为字符串。' };
    }
    if (elementModel.hasBackgroundLocator(ref) && typeof ref === 'object') {
      // 内部快速路径：直接传元素对象（fillForm 已解析过一次）。
      return this._setElementValueByElement(ref, value, opts);
    }
    const located = await this._locateElement(ref, opts);
    if (!located.ok) {
      return located.result;
    }
    return this._setElementValueByElement(located.element, value, opts, located);
  }

  async _setElementValueByElement(el, value, opts = {}, located = {}) {
    if (!elementModel.hasBackgroundLocator(el)) {
      return {
        success: false,
        unsupported: true,
        background: true,
        error: '元素缺少无障碍定位标识，无法后台写值（回退前台点击+输入）。',
        fallback: 'clickElement+type',
      };
    }
    const res = await _guarded(
      'setElementValue',
      this._ctx({ ref: opts.ref, elementId: el.id, valueLen: String(value).length }),
      () =>
        this._background.setValue(el, String(value), { ...opts, targetName: this._backgroundTargetName(el, opts) }, { platform: opts.platform })
    );
    if (!res || res.success !== true) {
      return {
        ...(res || { success: false, error: '后台写值失败' }),
        fallback: 'clickElement+type',
      };
    }
    return {
      ...res,
      target: { id: el.id, name: el.name, role: el.role, center: el.center },
      ambiguous: located.ambiguous,
      candidates: located.candidates,
    };
  }

  /**
   * hoverElement()：把鼠标【移到】某元素上但不点击——「鼠标移到火狐键上」「移到 X 上」。
   * 与 clickElement 共用寻址（id/序号/名称），解析出中心点后只 move 不 click。
   * @param {string|number} ref
   * @param {object} [opts] { elements:[…], refresh:boolean }
   */
  async hoverElement(ref, opts = {}) {
    const located = await this._locateElement(ref, opts);
    if (!located.ok) {
      return located.result;
    }
    const el = located.element;
    const result = await this.move(el.center.x, el.center.y);
    return {
      ...result,
      target: { id: el.id, name: el.name, role: el.role, center: el.center },
      ambiguous: located.ambiguous,
      candidates: located.candidates,
    };
  }

  /**
   * selectText()：定位指定的词/元素后【双击选中】它——「选中我指定的某个词」。
   * 双击是各平台文本里选词的通用手势；定位走无障碍元素树（OCR 不提供词级包围盒，不可靠）。
   * 需要按住拖选整段时用 drag(起点→终点)。
   * @param {string|number} ref  目标词/元素的名称、id 或序号
   * @param {object} [opts] { elements:[…], refresh:boolean }
   */
  async selectText(ref, opts = {}) {
    const located = await this._locateElement(ref, opts);
    if (!located.ok) {
      return located.result;
    }
    const el = located.element;
    const result = await this.doubleClick(el.center.x, el.center.y);
    return {
      ...result,
      selected: el.name,
      target: { id: el.id, name: el.name, role: el.role, center: el.center },
      ambiguous: located.ambiguous,
      candidates: located.candidates,
    };
  }

  /**
   * 共享寻址：把元素引用 ref 解析为带中心点的元素。失败时返回可直接回传的结果对象。
   * @returns {Promise<{ok:true, element, ambiguous?, candidates?} | {ok:false, result}>}
   */
  async _locateElement(ref, opts = {}) {
    let elements =
      Array.isArray(opts.elements) && opts.elements.length ? opts.elements : this._lastElements;
    if (opts.refresh || !elements || elements.length === 0) {
      // 即时感知必须沿用同一目标窗口：否则解析出的坐标属于「焦点所在应用」，
      // 点击就会打到别处。
      const scene = await this.inspect(this._targetNameOf(opts));
      if (!scene || scene.success === false) {
        return {
          ok: false,
          result: {
            success: false,
            denied: scene && scene.denied,
            error: (scene && (scene.reason || scene.error)) || '无法感知屏幕元素。',
            installHints: scene && scene.installHints,
          },
        };
      }
      elements = scene.elements;
    }
    const hit = elementModel.resolveTarget(elements, ref);
    if (!hit.ok) {
      return { ok: false, result: { success: false, error: hit.reason, ref } };
    }
    const el = hit.element;
    if (!el.center) {
      return {
        ok: false,
        result: {
          success: false,
          error: `元素 ${el.id}「${el.name}」无包围盒，无法定位坐标。`,
          ref,
        },
      };
    }
    return { ok: true, element: el, ambiguous: hit.ambiguous, candidates: hit.candidates };
  }

  // ── 手：鼠标 ───────────────────────────────────────────────────
  move(x, y) {
    return _guarded('move', this._ctx({ x, y }), () => this._input.move(x, y));
  }
  click(x, y) {
    return _guarded('click', this._ctx({ x, y }), () => this._input.click(x, y));
  }
  doubleClick(x, y) {
    return _guarded('doubleClick', this._ctx({ x, y }), () => this._input.doubleClick(x, y));
  }
  rightClick(x, y) {
    return _guarded('rightClick', this._ctx({ x, y }), () => this._input.rightClick(x, y));
  }
  drag(x1, y1, x2, y2) {
    return _guarded('drag', this._ctx({ x1, y1, x2, y2 }), () => this._input.drag(x1, y1, x2, y2));
  }
  scroll(dx, dy) {
    return _guarded('scroll', this._ctx({ dx, dy }), () => this._input.scroll(dx, dy));
  }

  // ── 手：键盘 ───────────────────────────────────────────────────
  type(text) {
    return _guarded('type', this._ctx({ textLen: (text || '').length }), () =>
      this._input.type(text)
    );
  }
  // 逐键 / 输入法模式：像人手一样逐字符敲、带节奏延迟，走真实键盘事件路径（让输入法可介入）。
  typeKeystrokes(text, opts = {}) {
    return _guarded(
      'typeKeystrokes',
      this._ctx({ textLen: (text || '').length, delayMs: opts.delayMs }),
      () => this._input.typeKeystrokes(text, opts)
    );
  }
  key(keyName) {
    return _guarded('key', this._ctx({ keyName }), () => this._input.key(keyName));
  }
  hotkey(keys) {
    return _guarded('hotkey', this._ctx({ keys }), () => this._input.hotkey(keys));
  }

  // ── 手：窗口管理 ───────────────────────────────────────────────
  // 按应用/窗口名健壮操控窗口（无需先截屏点 X 像素）。归 actuate 类，计入熔断预算。
  activate(name) {
    return _guarded('activate', this._ctx({ name }), () => this._window.activate(name));
  }
  closeWindow(name) {
    return _guarded('closeWindow', this._ctx({ name }), () => this._window.closeWindow(name));
  }
  minimizeWindow(name) {
    return _guarded('minimizeWindow', this._ctx({ name }), () => this._window.minimizeWindow(name));
  }
  listWindows() {
    return _guarded('listWindows', this._ctx({}), () => this._window.listWindows());
  }

  // ── 手：填表 ───────────────────────────────────────────────────
  /**
   * fillForm()：每一步原子操作都各自过闸门（经包了 safetyGate 的 actuator），
   * 因此中途授权被吊销/超预算会立即停在那一步——不会出现「半放行」。
   * @param {object} spec { fields:[{selector|x,y, value, clearFirst?, tab?}], submit?, webExecute? }
   */
  async fillForm(spec = {}) {
    // 预检一次（拿到明确拒绝原因，避免逐步试探）。
    const pre = await safetyGate.authorize(
      { op: 'fillForm', sessionId: this.sessionId, params: { fields: (spec.fields || []).length } },
      this.io
    );
    if (!pre.allow) {
      return { success: false, denied: true, op: 'fillForm', reason: pre.reason, mode: pre.mode };
    }

    // 元素引用字段（{element|ref, value}）→ 即时感知一次并解析成 {x,y}。
    // 让 AI 可以「在『邮箱』框里填 a@b.c」而无需先知道坐标。
    const resolved = await this._resolveElementFields(spec);
    if (resolved.error) {
      return { success: false, op: 'fillForm', error: resolved.error };
    }
    spec = resolved.spec;

    // 元素引用字段优先后台写值（不聚焦不点击）；失败/不支持的字段保留坐标走前台。
    let effectiveSpec = spec;
    const backgroundResults = [];
    if (spec.background !== false) {
      const fields = Array.isArray(spec.fields) ? spec.fields : [];
      const remaining = [];
      for (let i = 0; i < fields.length; i += 1) {
        const f = fields[i];
        if (f && f._element && elementModel.hasBackgroundLocator(f._element) && typeof f.value === 'string' && f.background !== false) {
          const bgRes = await this._setElementValueByElement(f._element, f.value, {
            ...spec,
            ref: f._ref,
          });
          if (bgRes && bgRes.success) {
            backgroundResults.push({ field: i, method: bgRes.method, background: true });
            continue;
          }
          if (bgRes && bgRes.denied) {
            return bgRes;
          }
        }
        if (f) {
          const { _element, _ref, ...rest } = f;
          remaining.push(rest);
        } else {
          remaining.push(f);
        }
      }
      if (remaining.length === 0) {
        if (!spec.submit) {
          return {
            success: true,
            background: true,
            filled: backgroundResults.length,
            results: backgroundResults,
          };
        }
        const submitRes = await this._submitOnly(spec.submit, spec);
        return {
          success: !!(submitRes && submitRes.success),
          background: true,
          filled: backgroundResults.length,
          results: backgroundResults,
          submit: submitRes,
          ...(submitRes && submitRes.success === false
            ? { error: submitRes.error || '提交失败' }
            : {}),
        };
      }
      effectiveSpec = { ...spec, fields: remaining };
    }

    // 用「经闸门包装的注入器」驱动每一步，保证逐步授权与计数。
    const self = this;
    const guardedActuator = {
      click: (x, y) => self.click(x, y),
      type: (t) => self.type(t),
      key: (k) => self.key(k),
      hotkey: (ks) => self.hotkey(ks),
    };
    const execResult = await this._form.executeFill(effectiveSpec, {
      actuator: guardedActuator,
      webExecute: spec.webExecute,
      platform: this._detector.detect().platform,
      onStep: spec.onStep,
    });
    return backgroundResults.length ? { ...execResult, backgroundResults } : execResult;
  }

  /** 纯后台填完所有字段后的可选提交（不做坐标表单流程）。 */
  async _submitOnly(submit, spec = {}) {
    if (submit && typeof submit === 'object' && typeof submit.selector === 'string' && submit.selector.trim()) {
      if (typeof spec.webExecute === 'function') {
        try {
          return await spec.webExecute('click', { selector: submit.selector.trim() });
        } catch (e) {
          return { success: false, error: (e && e.message) || String(e) };
        }
      }
      return {
        success: false,
        error: '纯后台填表后提交 selector 需要 webExecute（或改用 background:false 走前台提交）。',
      };
    }
    if (submit && typeof submit === 'object' && Number.isFinite(submit.x) && Number.isFinite(submit.y)) {
      return this.click(Math.trunc(submit.x), Math.trunc(submit.y));
    }
    return this.key('enter');
  }

  /**
   * 把字段里的元素引用（{element|ref}）解析成原生坐标 {x,y}。
   * 仅当存在此类字段时才触发一次 inspect（避免无谓感知）。selector/x,y 字段原样透传。
   * @returns {Promise<{spec?:object, error?:string}>}
   */
  async _resolveElementFields(spec) {
    const fields = Array.isArray(spec.fields) ? spec.fields : [];
    const needs = fields.some(
      (f) =>
        f &&
        (f.element != null || f.ref != null) &&
        !(typeof f.selector === 'string' && f.selector.trim()) &&
        !(Number.isFinite(f.x) && Number.isFinite(f.y))
    );
    if (!needs) {
      return { spec };
    }

    let elements =
      Array.isArray(spec.elements) && spec.elements.length ? spec.elements : this._lastElements;
    if (!elements || elements.length === 0) {
      const scene = await this.inspect(this._targetNameOf(spec));
      if (!scene || scene.success === false) {
        return {
          error: `表单含元素引用字段，但无法感知屏幕元素：${(scene && (scene.reason || scene.error)) || '感知不可用'}。`,
        };
      }
      elements = scene.elements;
    }

    const newFields = [];
    for (let i = 0; i < fields.length; i += 1) {
      const f = fields[i];
      const ref = f && (f.element != null ? f.element : f.ref);
      const hasOther =
        (typeof f.selector === 'string' && f.selector.trim()) ||
        (Number.isFinite(f.x) && Number.isFinite(f.y));
      if (ref == null || hasOther) {
        newFields.push(f);
        continue;
      }
      const hit = elementModel.resolveTarget(elements, ref);
      if (!hit.ok || !hit.element.center) {
        return {
          error: `字段#${i} 的元素引用「${ref}」无法定位：${hit.reason || '该元素无包围盒'}。`,
        };
      }
      const { x, y } = hit.element.center;
      // 元素引用默认 clearFirst（聚焦后先清空），更贴近「填表」直觉；可被字段显式覆盖。
      // _element/_ref 仅供后台写值路径使用，planFill 会忽略未知字段。
      newFields.push({ ...f, x, y, clearFirst: f.clearFirst !== false, _element: hit.element, _ref: ref });
    }
    return { spec: { ...spec, fields: newFields } };
  }

  /**
   * runBatch()：顺序执行一批桌面动作（每一步仍各自过 safetyGate），支持急停取消。
   * 用于「批量 GUI 操作 + 急停卡」：宿主可保存本 controller 并随时调 cancelBatch()。
   * @param {Array<object>} steps [{action, ...params}]
   * @param {object} [opts] { maxSteps=50, stopOnError=true, signal }
   */
  async runBatch(steps, opts = {}) {
    const list = Array.isArray(steps) ? steps : [];
    if (!list.length) {
      return { success: false, error: 'batch 需要非空 steps 数组。' };
    }
    const maxSteps = Math.min(50, Math.max(1, Number(opts.maxSteps) || 50));
    if (list.length > maxSteps) {
      return { success: false, error: `batch 步骤数 ${list.length} 超过上限 ${maxSteps}。` };
    }
    this._batchCancelled = false;
    const stopOnError = opts.stopOnError !== false;
    const signal = opts.signal || null;
    const results = [];

    for (let i = 0; i < list.length; i += 1) {
      if (this._batchCancelled || (signal && signal.aborted)) {
        return {
          success: false,
          aborted: true,
          stoppedAt: i,
          results,
          error: '批次已被急停取消。',
        };
      }
      const step = list[i] && typeof list[i] === 'object' ? list[i] : {};
      const action = String(step.action || '').trim();
      let r;
      switch (action) {
        case 'clickElement':
          r = await this.clickElement(step.target, step);
          break;
        case 'setElementValue':
          r = await this.setElementValue(step.target, String(step.value == null ? '' : step.value), step);
          break;
        case 'hoverElement':
          r = await this.hoverElement(step.target, step);
          break;
        case 'selectText':
          r = await this.selectText(step.target, step);
          break;
        case 'click':
          r = await this.click(step.x, step.y);
          break;
        case 'move':
          r = await this.move(step.x, step.y);
          break;
        case 'doubleClick':
          r = await this.doubleClick(step.x, step.y);
          break;
        case 'rightClick':
          r = await this.rightClick(step.x, step.y);
          break;
        case 'type':
          r = await this.type(step.text || '');
          break;
        case 'typeKeystrokes':
          r = await this.typeKeystrokes(step.text || '', { delayMs: step.delayMs });
          break;
        case 'key':
          r = await this.key(step.key);
          break;
        case 'hotkey':
          r = await this.hotkey(step.keys);
          break;
        case 'activate':
          r = await this.activate(step.app || step.name || step.target);
          break;
        case 'closeWindow':
          r = await this.closeWindow(step.app || step.name || step.target);
          break;
        case 'minimizeWindow':
          r = await this.minimizeWindow(step.app || step.name || step.target);
          break;
        case 'fillForm':
          r = await this.fillForm(step);
          break;
        default:
          r = { success: false, error: `batch 未知 action: ${action || '(空)'}` };
      }
      results.push({ index: i, action, result: r });
      if (!r || r.success === false) {
        if (stopOnError) {
          return {
            success: false,
            failedAt: i,
            error: (r && r.error) || '步骤失败',
            results,
            ...(this._batchCancelled || (signal && signal.aborted) ? { aborted: true } : {}),
          };
        }
      }
    }
    return { success: true, steps: results.length, results };
  }

  /** 急停当前批次：下一个步骤边界即停（不会中断已在执行的单步动作）。 */
  cancelBatch() {
    this._batchCancelled = true;
    return { success: true, cancelled: true };
  }

  // ── 录制控制 ──────────────────────────────────────────────────

  /**
   * Start recording desktop actions into a WorkflowRecorder.
   * Instance methods in _RECORD_METHODS are wrapped with recording hooks so
   * that internal delegation (e.g. observe→see→screenshot) is depth-guarded
   * and only the outermost semantic call is recorded. Hooks are restored on
   * stopRecord().
   * @param {object} [opts] { name, params, stepDelay }
   */
  startRecord(opts = {}) {
    if (this._recorder) {
      if (this._recorder.active) {
        return this._recorder;
      }
      // A previously shared recorder may have been stopped by its owner.
      this._restoreRecordHooks();
      this._recorder = null;
      this._recorderIsShared = false;
      this._sharedRecorderOwner = false;
    }
    this._recorder = new WorkflowRecorder(this.sessionId, opts);
    this._recorder.start();
    this._recorderGuard = 0;
    this._installRecordHooks();
    this._recorderIsShared = opts.shared === true;
    this._sharedRecorderOwner = this._recorderIsShared;
    if (this._recorderIsShared) {
      _sharedRecorder = this._recorder;
    }
    return this._recorder;
  }

  /**
   * Stop recording and return the generated workflow graph.
   * Restores all wrapped methods to their originals.
   */
  stopRecord() {
    if (!this._recorder) {
      return null;
    }
    this._restoreRecordHooks();
    this._recorderGuard = 0;
    if (this._recorderIsShared && !this._sharedRecorderOwner) {
      // Attached follower: restore local hooks only; the owner stops the shared recorder.
      this._recorder = null;
      this._recorderIsShared = false;
      return null;
    }
    const recorder = this._recorder;
    this._recorder = null;
    this._recorderIsShared = false;
    this._sharedRecorderOwner = false;
    if (_sharedRecorder === recorder) {
      _sharedRecorder = null;
    }
    return recorder.stop();
  }

  /**
   * Feed a completed action into the active recorder.
   * @param {string} action
   * @param {object} params
   * @param {*} result
   * @param {Array} args  Original method arguments (used for text extraction).
   */
  _onActionForRecorder(action, params, result, args) {
    if (!this._recorder || !this._recorder.active) {
      return;
    }
    const recordParams = { ...params };
    const argv = Array.isArray(args) ? args : [];
    // Restore original text for type/typeKeystrokes (ctx only carries textLen).
    if ((action === 'type' || action === 'typeKeystrokes') && argv[0] != null) {
      recordParams.text = String(argv[0]);
    }
    if (action === 'key' && argv[0] != null) {
      recordParams.key = String(argv[0]);
    }
    if (action === 'hotkey' && argv[0] != null) {
      recordParams.keys = argv[0];
    }
    if (
      ['clickElement', 'hoverElement', 'selectText', 'setElementValue'].includes(action) &&
      argv[0] != null
    ) {
      // Element ref is positional, not an options bag — keep it for replay/drafts.
      recordParams.target = typeof argv[0] === 'string' ? argv[0] : (argv[0] && argv[0].id) || '';
      if (argv[1] && typeof argv[1] === 'object') {
        // Only small replay-relevant options; never copy `elements` arrays or signals.
        for (const k of ['kind', 'app', 'background', 'refresh', 'delayMs', 'targetName']) {
          if (argv[1][k] !== undefined) {
            recordParams[k] = argv[1][k];
          }
        }
      }
      if (action === 'setElementValue' && argv[1] != null) {
        recordParams.value = String(argv[1]);
      }
    }
    if (['move', 'click', 'doubleClick', 'rightClick'].includes(action)) {
      if (argv[0] != null) recordParams.x = argv[0];
      if (argv[1] != null) recordParams.y = argv[1];
    }
    if (action === 'drag') {
      [recordParams.x, recordParams.y, recordParams.x2, recordParams.y2] = argv;
    }
    if (action === 'scroll') {
      recordParams.dx = argv[0];
      recordParams.dy = argv[1];
    }
    if ((action === 'activate' || action === 'closeWindow' || action === 'minimizeWindow') && argv[0] != null) {
      recordParams.name = String(argv[0]);
    }
    this._recorder.onAction(action, recordParams, result || {});
  }

  /** Install recording hooks over _RECORD_METHODS; idempotent per recording session. */
  _installRecordHooks() {
    if (this._recordHooks) {
      return;
    }
    const self = this;
    this._recordHooks = new Map();
    for (const name of DesktopController._RECORD_METHODS) {
      if (typeof this[name] !== 'function') {
        continue;
      }
      const hadOwn = Object.prototype.hasOwnProperty.call(this, name);
      const prev = hadOwn ? this[name] : null;
      const orig = prev || this[name];
      this._recordHooks.set(name, { hadOwn, prev });
      this[name] = async function wrappedRecordedAction(...args) {
        self._recorderGuard++;
        let result;
        try {
          result = await orig.apply(self, args);
        } finally {
          self._recorderGuard--;
        }
        if (self._recorderGuard === 0) {
          const ctxParams =
            args.length === 1 && typeof args[0] === 'object' && args[0] !== null ? args[0] : {};
          self._onActionForRecorder(name, ctxParams, result, args);
        }
        return result;
      };
    }
  }

  _restoreRecordHooks() {
    if (!this._recordHooks) {
      return;
    }
    for (const [name, saved] of this._recordHooks.entries()) {
      if (saved.hadOwn) {
        this[name] = saved.prev;
      } else {
        delete this[name];
      }
    }
    this._recordHooks = null;
  }

  // ── 教学录屏（teach-by-demo）多模态采集 ──────────────────────────

  /** 录制中追加口述转写文本（可带音频路径）。 */
  narrateDemo(text, meta = {}) {
    if (!this._recorder || !this._recorder.active) {
      return { success: false, error: '未在录制中：请先调用 startRecord()。' };
    }
    const evt = this._recorder.onNarration(text, meta);
    if (!evt) {
      return { success: false, error: '口述文本为空。' };
    }
    return { success: true, event: evt };
  }

  /** 录制中追加画笔/圈注标注。 */
  annotateDemo(annotation = {}) {
    if (!this._recorder || !this._recorder.active) {
      return { success: false, error: '未在录制中：请先调用 startRecord()。' };
    }
    const evt = this._recorder.onAnnotation(annotation);
    if (!evt) {
      return { success: false, error: '标注为空（需要 kind/points/text/x,y 之一）。' };
    }
    return { success: true, event: evt };
  }

  /** 只登记一帧关键帧引用（不触发截屏）。 */
  markDemoFrame(frame = {}) {
    if (!this._recorder || !this._recorder.active) {
      return { success: false, error: '未在录制中：请先调用 startRecord()。' };
    }
    const evt = this._recorder.onFrame(frame);
    if (!evt) {
      return { success: false, error: '关键帧缺少 path。' };
    }
    return { success: true, event: evt };
  }

  /** 截一帧并登记为录屏关键帧（截屏动作本身不重复记成 action）。 */
  async captureDemoFrame(opts = {}) {
    if (!this._recorder || !this._recorder.active) {
      return { success: false, error: '未在录制中：请先调用 startRecord()。' };
    }
    this._recorderGuard++;
    let shot;
    try {
      shot = await this.screenshot(opts);
    } finally {
      this._recorderGuard--;
    }
    if (!shot || shot.success === false) {
      return shot;
    }
    const evt = this._recorder.onFrame({
      path: shot.path,
      width: shot.width,
      height: shot.height,
      note: opts.note,
    });
    return { ...shot, frameRecorded: !!evt, frameEvent: evt || null };
  }

  // ── 嘴 / 耳 ────────────────────────────────────────────────────
  speak(text, options = {}) {
    return _guarded('speak', this._ctx({ textLen: (text || '').length }), () =>
      this._voice.speak(text, options)
    );
  }
  stopSpeaking() {
    return this._voice.stopSpeaking();
  }
  listen(options = {}) {
    return _guarded('listen', this._ctx({}), () => this._voice.listen(options));
  }
}

// Methods whose calls are intercepted during recording.
DesktopController._RECORD_METHODS = [
  'screenshot',
  'see',
  'inspect',
  'observe',
  'clickElement',
  'hoverElement',
  'selectText',
  'move',
  'click',
  'doubleClick',
  'rightClick',
  'drag',
  'scroll',
  'type',
  'typeKeystrokes',
  'key',
  'hotkey',
  'activate',
  'closeWindow',
  'minimizeWindow',
  'listWindows',
  'speak',
  'listen',
];

/** 默认 OCR：复用既有 OCR 片段服务（如可用）。 */
async function _defaultOcr(imagePath, options = {}) {
  const svc = require('../../../ocrSnippetService');
  if (svc && typeof svc.extractImageOcrSnippetAsync === 'function') {
    const r = await svc.extractImageOcrSnippetAsync(imagePath, '', options);
    if (r && r.success) {
      return { text: r.text, engine: r.engine || 'tesseract', confidence: r.confidence || 0 };
    }
    // OCR 引擎不可用等底层原因 → 透传真实错误，避免误导性报错
    if (r && r.error) {
      throw new Error(`OCR 失败: ${r.error}`);
    }
  }
  throw new Error('未找到可用的 OCR 入口（ocrSnippetService.extractImageOcrSnippetAsync）。');
}

module.exports = {
  DesktopController,
  // 子模块再导出（便于高级集成 / 测试）。
  detector,
  screenCapture,
  inputController,
  backgroundActuator,
  windowController,
  formFiller,
  voiceBridge,
  safetyGate,
  uiInspector,
  elementModel,
  WorkflowRecorder,
  // 便捷工厂。
  create(opts) {
    return new DesktopController(opts);
  },
};
