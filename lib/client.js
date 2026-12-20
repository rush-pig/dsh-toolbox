window.__ModuleLoader__.load({
	id: "dsh-toolbox",
	factory: (require) => {
	/**
	 * dsh-toolbox browser half —— 工具箱的可视化配置面板（settings.section 与
	 * plugins.bundle.config 两个槽位共用同一个面板组件）。
	 *
	 * 本文件只是模块体：scripts/build-client.mjs 把它包进 window.__ModuleLoader__
	 * 的 load 包装，产物是单文件 lib/client.js。改完这里必须重新构建，宿主只服务
	 * 构建产物。
	 *
	 * 面板只有一个标题、基本设置和一张「可用工具」卡。列表每行左侧是工具名与
	 * 原工具描述摘要，右侧是「可见 / 收起 / 禁用」三态选择；顶部可按宿主预设
	 * 或全局兜底（"*"）选择「禁用作用域」。收起配置走 rules/keep（可经
	 * toolbox_open 取回），禁用配置走 disabled buckets（按作用域硬禁用）。
	 * 两者共用一个草稿，所有修改都只在显式「保存并生效」时提交；刷新/重新加载
	 * 会同时拉取 /toolbox-api/state 与 /toolbox-api/disable/state。
	 *
	 * 数据来源（同源、带 cookie）：
	 *   GET  /toolbox-api/state          → { ok, config, catalog, matchedCount, warnings }
	 *   POST /toolbox-api/config         { enabled, mode, rules, keep } → { ok, config }
	 *   GET  /toolbox-api/disable/state  → { ok, enabled, presets, fallback, warnings }
	 *   POST /toolbox-api/config         可附带 disabled: { <presetId|"*">: string[] }
	 *
	 * 面板不 import 任何 Host 文件：通配匹配、keep 拆分与配置规范化都按
	 * src/rules.js 的语义在这里重写了一份（`*` 匹配任意字符、区分大小写；keep
	 * 优先于 rules；保留名永远可见）。
	 *
	 * 样式只用 --dsw-alias-* 主题变量，类名全部以 .tbx- 开头；注入的 style 标签
	 * 带 data-plugin-css 去重键，不读取也不修改宿主自己的 DOM。
	 */
	var module = { exports: {} };
	var exports = module.exports;
	const React = require("react");
	const e = React.createElement;

	/* --------------------------------------------------------------- 常量 -- */

	const NS = "dsh-toolbox";
	const STYLE_KEY = "dsh-toolbox/settings";
	const STATE_PATH = "/toolbox-api/state";
	const CONFIG_PATH = "/toolbox-api/config";
	const DISABLE_STATE_PATH = "/toolbox-api/disable/state";

	const MODES = ["auto", "lazy", "proxy"];
	const RESERVED_NAMES = new Set(["toolbox_open", "toolbox_call", "run_code"]);

	const MAX_MATCH_LENGTH = 200;
	const MAX_SUMMARY_LENGTH = 500;
	const MAX_RULES = 100;
	const MAX_KEEP = 100;

	const IDLE_SAVE = { kind: "idle", message: "" };

	/* ------------------------------------------------------------- 文案字典 -- */

	const zh = {
		nav: "工具箱",
		title: "工具箱",
		desc: "把不用的工具收起来：模型只看到名字与一句话摘要，需要时用 toolbox_open 取完整用法。lazy 打开后下一步直接调用；proxy 用 toolbox_call 间接调用。",
		save: "保存并生效",
		reload: "重新加载",
		loading: "加载中…",
		retry: "重试",
		loadFailed: "加载失败：{error}",
		reloadFailed: "重新加载失败：{error}（当前仍显示之前的数据）",
		refreshFailed: "配置已保存并生效，但刷新工具目录失败：{error}。可点「重新加载」重试。",
		dirty: "有未保存的修改",
		saving: "保存中…",
		saved: "已保存并生效",
		saveFailed: "保存失败：{error}",
		invalidDraft: "有 {n} 处需要修正，修正后才能保存。",
		disabledBanner: "工具箱已停用：收起配置仍保留并在行中显示，但当前暂停收起，所有工具保持可见；重新启用后恢复。",
		basicTitle: "基本设置",
		enableLabel: "启用工具箱",
		enableDesc: "关闭后暂停收起；收起配置仍显示并保留在行中，当前所有工具可见，重新启用后恢复。",
		enabled: "已启用",
		disabled: "已停用",
		modeLabel: "默认模式",
		modeDescAuto: "auto：按当前模型路由自动选择 lazy 或 proxy。",
		modeDescLazy: "lazy：打开后下一步直接调用该工具。",
		modeDescProxy: "proxy：通过 toolbox_call 调用该工具。",
		modeHint: "同一会话可为不同工具设置不同模式。",
		modeInvalid: "默认模式不合法。",
		catalogTitle: "可用工具",
		catalogStats: "共 {n} 个 · 可见 {v} · 收起 {s} · 禁用 {d}",
		searchPlaceholder: "按名称或描述搜索",
		refresh: "刷新",
		refreshTitle: "重新读取配置与工具目录（会放弃未保存的修改）",
		discardConfirm: "有未保存的修改，确定放弃并重新加载？",
		scopeLabel: "禁用作用域",
		scopeFallback: "全局兜底（所有预设）",
		triVisible: "可见",
		triStowed: "收起",
		triDisabled: "禁用",
		triGroupLabel: "切换 {name} 的状态",
		triClearGlobalConfirm: "「{name}」同时被全局兜底禁用。继续会从全局兜底中移除它，影响所有预设，确定继续？",
		disableOffBanner: "工具禁用功能已关闭：禁用配置仍保留并在行中显示，但当前暂不生效。",
		charsCount: "{n} 字符",
		charsHint: "模型可见定义：名称 + 描述 + 参数；tokens 按约 4 字符/token 粗估",
		limitRules: "规则数已达上限 {n}，未做修改。",
		limitKeep: "保持可见数已达上限 {n}，未做修改。",
		noSearchResult: "没有匹配的工具",
		noSummary: "（无描述）",
		catalogEmpty: "没有读取到当前可用工具，请先打开一个会话后刷新。",
		errNetwork: "网络请求失败：{error}",
		errBadJson: "响应不是合法 JSON",
		errRequest: "请求失败",
	};

	const en = {
		nav: "Toolbox",
		title: "Toolbox",
		desc: "Tuck away tools you are not using: the model sees only a name and a one-line summary, and calls toolbox_open for the full usage when it needs one. With lazy it calls the tool directly on the next step; with proxy it calls through toolbox_call.",
		save: "Save and apply",
		reload: "Reload",
		loading: "Loading…",
		retry: "Retry",
		loadFailed: "Failed to load: {error}",
		reloadFailed: "Reload failed: {error} (still showing the previous data)",
		refreshFailed: "The configuration was saved and applied, but refreshing the tool catalog failed: {error}. Use Reload to try again.",
		dirty: "Unsaved changes",
		saving: "Saving…",
		saved: "Saved and applied",
		saveFailed: "Save failed: {error}",
		invalidDraft: "{n} problem(s) must be fixed before saving.",
		disabledBanner: "The toolbox is disabled: stow settings are kept and still shown in the list, but stowing is paused and every tool stays visible; it resumes when you re-enable it.",
		basicTitle: "Basic settings",
		enableLabel: "Enable toolbox",
		enableDesc: "When off, stowing is paused; stow settings are kept and still shown in the list, every tool is visible now, and stowing resumes when you re-enable the toolbox.",
		enabled: "Enabled",
		disabled: "Disabled",
		modeLabel: "Default mode",
		modeDescAuto: "auto: pick lazy or proxy automatically for the current model route.",
		modeDescLazy: "lazy: call the tool directly on the next step after opening it.",
		modeDescProxy: "proxy: call the tool through toolbox_call.",
		modeHint: "Different tools can use different modes in the same session.",
		modeInvalid: "The default mode is invalid.",
		catalogTitle: "Available tools",
		catalogStats: "{n} total · {v} visible · {s} stowed · {d} disabled",
		searchPlaceholder: "Search by name or description",
		refresh: "Refresh",
		refreshTitle: "Reload the configuration and tool catalog (discards unsaved changes)",
		discardConfirm: "You have unsaved changes. Discard them and reload?",
		scopeLabel: "Disable scope",
		scopeFallback: "Global fallback (all presets)",
		triVisible: "Visible",
		triStowed: "Stowed",
		triDisabled: "Disabled",
		triGroupLabel: "Set the state of {name}",
		triClearGlobalConfirm: "“{name}” is also disabled by the global fallback. Continuing removes it from the global fallback and affects every preset. Continue?",
		disableOffBanner: "Tool disabling is off: disable settings are kept and still shown in the list, but they are not active right now.",
		charsCount: "{n} chars",
		charsHint: "Model-visible definition: name + description + parameters; tokens estimated at about 4 chars/token",
		limitRules: "The rule limit ({n}) is reached; nothing was changed.",
		limitKeep: "The always-visible limit ({n}) is reached; nothing was changed.",
		noSearchResult: "No matching tools",
		noSummary: "(no description)",
		catalogEmpty: "No available tools were read; open a session first, then refresh.",
		errNetwork: "Network request failed: {error}",
		errBadJson: "The response is not valid JSON",
		errRequest: "The request failed",
	};

	/** 替换 `{name}` 占位符；未知占位符原样保留。 */
	function interpolate(template, params) {
		if (params === undefined || params === null) return template;
		return String(template).replace(/\{(\w+)\}/g, (match, name) =>
			(Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match));
	}

	/** locale 服务缺失时的内置中文回退；键不存在时回退 key。 */
	function fallbackTranslate(key, params) {
		const value = Object.prototype.hasOwnProperty.call(zh, key) ? zh[key] : en[key];
		return typeof value === "string" ? interpolate(value, params) : key;
	}

	/** 包一层 locale.bind 的结果：缺失的键回退到内置字典，再回退 key。 */
	function createTranslate(bound) {
		if (typeof bound !== "function") return fallbackTranslate;
		return function t(key, params) {
			let value;
			try {
				value = bound(key);
			} catch (_) {
				value = undefined;
			}
			if (typeof value === "string" && value.length > 0 && value !== key) return interpolate(value, params);
			return fallbackTranslate(key, params);
		};
	}

	/* --------------------------------------------------------------- 样式 -- */

	const css = [
		".tbx-root{display:flex;flex-direction:column;gap:12px;max-width:880px;min-width:0;padding-bottom:12px;}",
		".tbx-root *{box-sizing:border-box;}",
		".tbx-head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:8px 16px;min-width:0;}",
		".tbx-head-main{display:flex;flex-direction:column;gap:4px;flex:1 1 320px;min-width:0;}",
		".tbx-title{font-size:16px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary);}",
		".tbx-desc{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);}",
		".tbx-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;min-width:0;}",
		".tbx-foot{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding-top:4px;}",
		".tbx-btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 12px;font-size:13px;line-height:1.4;cursor:pointer;font-family:inherit;}",
		".tbx-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}",
		".tbx-btn:disabled{opacity:.5;cursor:default;}",
		".tbx-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground);}",
		".tbx-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);}",
		".tbx-status{font-size:12px;line-height:1.5;}",
		".tbx-status-dirty{color:var(--dsw-alias-state-warn-label);}",
		".tbx-status-busy{color:var(--dsw-alias-label-secondary);}",
		".tbx-status-ok{color:var(--dsw-alias-state-success-primary);}",
		".tbx-status-error{color:var(--dsw-alias-state-error-primary);}",
		".tbx-hint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary);}",
		".tbx-text{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);}",
		".tbx-error{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);}",
		".tbx-alert{border:1px solid var(--dsw-alias-state-warn-primary);border-radius:8px;padding:8px 10px;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-warn-label);display:flex;flex-direction:column;gap:4px;overflow-wrap:anywhere;}",
		".tbx-alert-error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);}",
		".tbx-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:10px;min-width:0;}",
		".tbx-card-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;min-width:0;}",
		".tbx-card-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);}",
		".tbx-card-meta{font-size:12px;color:var(--dsw-alias-label-secondary);}",
		".tbx-spacer{flex:1 1 auto;}",
		".tbx-field{display:flex;flex-direction:column;gap:4px;min-width:0;}",
		".tbx-field-narrow{max-width:260px;}",
		".tbx-field-label{font-size:12px;color:var(--dsw-alias-label-secondary);}",
		".tbx-input,.tbx-select{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 10px;font-size:13px;outline:none;min-width:0;width:100%;font-family:inherit;}",
		".tbx-input:focus,.tbx-select:focus{border-color:var(--dsw-alias-state-business-primary);}",
		".tbx-input:focus-visible,.tbx-select:focus-visible,.tbx-btn:focus-visible,.tbx-switch:focus-visible,.tbx-tristate-option:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px;}",
		".tbx-input::placeholder{color:var(--dsw-alias-label-tertiary);}",
		".tbx-input:disabled,.tbx-select:disabled{opacity:.6;cursor:default;}",
		".tbx-switch-row{display:flex;align-items:flex-start;gap:10px;min-width:0;}",
		".tbx-switch{position:relative;flex:0 0 auto;width:36px;height:20px;margin-top:1px;padding:0;border:none;border-radius:999px;background:var(--dsw-alias-border-l2);cursor:pointer;transition:background .15s;}",
		".tbx-switch-on{background:var(--dsw-alias-state-business-primary);}",
		".tbx-switch:disabled{opacity:.5;cursor:default;}",
		".tbx-switch-thumb{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground);transition:transform .15s;}",
		".tbx-switch-on .tbx-switch-thumb{transform:translateX(16px);}",
		".tbx-switch-body{display:flex;flex-direction:column;gap:2px;min-width:0;}",
		".tbx-switch-label{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);}",
		".tbx-switch-state{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;}",
		".tbx-empty{font-size:13px;line-height:1.6;color:var(--dsw-alias-label-tertiary);padding:10px 2px;}",
		".tbx-center{display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;padding:18px 0;}",
		".tbx-tools{display:flex;flex-direction:column;gap:6px;max-height:480px;overflow:auto;min-width:0;}",
		".tbx-tool{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;min-width:0;}",
		".tbx-tool-main{display:flex;flex-direction:column;gap:2px;flex:1 1 240px;min-width:0;}",
		".tbx-tool-name-row{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;min-width:0;}",
		".tbx-tool-name{flex:0 1 auto;min-width:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere;}",
		".tbx-tool-chars{flex:none;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary);white-space:nowrap;}",
		".tbx-tool-summary{font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;}",
		".tbx-tristate{display:flex;flex-wrap:wrap;align-items:center;gap:2px;padding:2px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);flex:0 0 auto;max-width:100%;}",
		".tbx-tristate-option{border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:1.4;padding:4px 9px;cursor:pointer;white-space:nowrap;}",
		".tbx-tristate-option:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
		".tbx-tristate-on,.tbx-tristate-on:hover:not(:disabled){background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground);}",
		".tbx-tristate-option:disabled{opacity:.5;cursor:default;}",
		".tbx-search{flex:1 1 180px;max-width:260px;}",
	].join("\n");

	// 每个模块实例一个所有者标记：HMR 重入时新实例接管已有节点，旧实例的清理
	// 函数不能把新实例刚更新过的 style 拆掉。
	const STYLE_OWNER = "tbx-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);

	/** 安装（或接管并更新）本插件唯一的 style 标签；返回清理函数。 */
	function installStyles() {
		if (typeof document === "undefined" || document === null) return () => {};
		let node = null;
		try {
			node = document.querySelector('style[data-plugin-css="' + STYLE_KEY + '"]');
		} catch (_) {
			node = null;
		}
		const created = node === null || node === undefined;
		try {
			if (created) {
				node = document.createElement("style");
				node.setAttribute("data-plugin-css", STYLE_KEY);
				const host = document.head || document.documentElement;
				if (host) host.appendChild(node);
			}
			node.setAttribute("data-tbx-owner", STYLE_OWNER);
			node.textContent = css;
		} catch (err) {
			warn("injecting styles failed", err);
			return () => {};
		}
		return () => {
			try {
				if (node && node.getAttribute("data-tbx-owner") === STYLE_OWNER && node.parentNode) {
					node.parentNode.removeChild(node);
				}
			} catch (err) {
				warn("removing styles failed", err);
			}
		};
	}

	/* ------------------------------------------------------------- 小工具 -- */

	function messageOf(err) {
		if (err !== null && typeof err === "object" && typeof err.message === "string" && err.message.length > 0) {
			return err.message;
		}
		try {
			return String(err);
		} catch (_) {
			return "unknown error";
		}
	}

	function warn(message, err) {
		try {
			if (err === undefined) console.warn("[toolbox] " + message);
			else console.warn("[toolbox] " + message, err);
		} catch (_) {
			/* console 不可用时也不能让插件崩掉 */
		}
	}

	function readService(ctx, name) {
		try {
			if (ctx && typeof ctx.get === "function") {
				const found = ctx.get(name);
				if (found !== undefined && found !== null) return found;
			}
		} catch (err) {
			warn("reading service " + name + " failed", err);
		}
		try {
			return ctx ? ctx[name] : undefined;
		} catch (_) {
			return undefined;
		}
	}

	/** 用 ctx.effect 托管安装/卸载；宿主没有 effect 时退化成直接执行。 */
	function runEffect(ctx, fn, label) {
		try {
			if (ctx && typeof ctx.effect === "function") return ctx.effect(fn, label);
		} catch (err) {
			warn("effect " + label + " failed", err);
			return undefined;
		}
		try {
			return fn();
		} catch (err) {
			warn("running " + label + " failed", err);
		}
		return undefined;
	}

	/* --------------------------------------------- 匹配 / 规范化（纯函数） -- */

	// 与 src/rules.js 相同的语义：`*` 匹配任意字符（含换行），其余按字面量、区分大小写。
	const patternCache = new Map();

	function patternRegExp(pattern) {
		if (typeof pattern !== "string") return null;
		const cached = patternCache.get(pattern);
		if (cached !== undefined) return cached;
		const body = pattern
			.split("*")
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join("[\\s\\S]*");
		let compiled = null;
		try {
			compiled = new RegExp("^" + body + "$");
		} catch (_) {
			compiled = null;
		}
		if (patternCache.size > 400) patternCache.clear();
		patternCache.set(pattern, compiled);
		return compiled;
	}

	function matchesPattern(pattern, name) {
		if (typeof pattern !== "string" || typeof name !== "string") return false;
		const compiled = patternRegExp(pattern);
		return compiled !== null && compiled.test(name);
	}

	function readText(value) {
		return typeof value === "string" ? value.trim() : "";
	}

	function readMode(value) {
		const mode = readText(value);
		return MODES.indexOf(mode) === -1 ? "" : mode;
	}

	/** keep 文本 → 数组：按行拆分、trim、去空行、去重（保持顺序）。 */
	function parseKeep(text) {
		const result = [];
		const seen = new Set();
		if (typeof text !== "string") return result;
		for (const rawLine of text.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (line.length === 0 || seen.has(line)) continue;
			seen.add(line);
			result.push(line);
		}
		return result;
	}

	/** 把任意配置（服务端返回或待发送的载荷）整理成键顺序固定的规范形状。 */
	function normalizeConfig(raw) {
		const source = raw !== null && typeof raw === "object" ? raw : {};
		const rules = [];
		if (Array.isArray(source.rules)) {
			for (const candidate of source.rules) {
				if (candidate === null || typeof candidate !== "object") continue;
				const match = readText(candidate.match);
				if (match.length === 0) continue;
				const rule = { match };
				const summary = readText(candidate.summary);
				if (summary.length > 0) rule.summary = summary;
				const mode = readMode(candidate.mode);
				if (mode.length > 0) rule.mode = mode;
				rules.push(rule);
			}
		}
		return {
			enabled: typeof source.enabled === "boolean" ? source.enabled : true,
			mode: readMode(source.mode) || "auto",
			rules,
			keep: parseKeep(Array.isArray(source.keep) ? source.keep.join("\n") : ""),
		};
	}

	/** 草稿 → POST 载荷：只保留 match、非空 summary 与显式 mode，keep 干净去重；id 不上送。 */
	function buildConfig(draft) {
		const rules = [];
		for (const rule of draft.rules) {
			const match = readText(rule.match);
			if (match.length === 0) continue;
			const item = { match };
			const summary = readText(rule.summary);
			if (summary.length > 0) item.summary = summary;
			const mode = readMode(rule.mode);
			if (mode.length > 0) item.mode = mode;
			rules.push(item);
		}
		return {
			enabled: draft.enabled === true,
			mode: draft.mode,
			rules,
			keep: keepOfDraft(draft),
		};
	}

	/** 草稿的 keep 数组（去空、trim、去重）；兼容缺字段的草稿。 */
	function keepOfDraft(draft) {
		return parseKeep((Array.isArray(draft.keep) ? draft.keep : []).join("\n"));
	}

	function rulesOfDraft(draft) {
		return Array.isArray(draft.rules) ? draft.rules : [];
	}

	function isReservedName(name) {
		return RESERVED_NAMES.has(name);
	}

	let ruleIdSeq = 0;

	/** 规范配置 → 草稿；每条规则带一个稳定 id，只用作 React key，保存时会丢弃。 */
	function draftFromConfig(config) {
		return {
			enabled: config.enabled === true,
			mode: config.mode,
			rules: config.rules.map((rule) => ({
				id: ++ruleIdSeq,
				match: rule.match,
				summary: typeof rule.summary === "string" ? rule.summary : "",
				mode: typeof rule.mode === "string" ? rule.mode : "",
			})),
			keep: Array.isArray(config.keep) ? config.keep.slice() : [],
		};
	}

	/**
	 * 客户端保存前校验：规则/keep 的长度与条数、默认模式。规则在面板里不可编辑，
	 * 正常的 GET 数据都能通过；保留它只是为了不把 Host 会拒绝的载荷送出去。
	 */
	function validateDraft(draft) {
		if (draft === null || typeof draft !== "object") return { count: 1, valid: false, modeError: "" };
		let count = 0;
		for (const rule of rulesOfDraft(draft)) {
			const match = readText(rule.match);
			if (match.length === 0 || match.length > MAX_MATCH_LENGTH) count += 1;
			if (readText(rule.summary).length > MAX_SUMMARY_LENGTH) count += 1;
		}
		for (const pattern of Array.isArray(draft.keep) ? draft.keep : []) {
			if (readText(pattern).length > MAX_MATCH_LENGTH) count += 1;
		}
		if (rulesOfDraft(draft).length > MAX_RULES) count += 1;
		if (keepOfDraft(draft).length > MAX_KEEP) count += 1;
		const modeError = MODES.indexOf(draft.mode) === -1 ? "modeInvalid" : "";
		if (modeError.length > 0) count += 1;
		return { count, valid: count === 0, modeError };
	}

	/** 一个工具在当前草稿下是否被收起（只看 rules / keep，不看 enabled）。 */
	function isStowedByDraft(draft, name) {
		if (isReservedName(name)) return false;
		for (const pattern of keepOfDraft(draft)) {
			if (matchesPattern(pattern, name)) return false;
		}
		for (const rule of rulesOfDraft(draft)) {
			if (matchesPattern(rule.match, name)) return true;
		}
		return false;
	}

	/** 草稿的 disabled buckets；始终返回对象。 */
	function disabledBucketsOf(draft) {
		return draft !== null && typeof draft === "object" && draft.disabled !== null
			&& typeof draft.disabled === "object" && !Array.isArray(draft.disabled) ? draft.disabled : {};
	}

	/** 某作用域下，该工具是否因禁用 bucket 而被配置为禁用（实际 preset 继承 "*"）。 */
	function isDisabledByDraft(draft, scopeKey, name) {
		const buckets = disabledBucketsOf(draft);
		const own = Array.isArray(buckets[scopeKey]) ? buckets[scopeKey] : [];
		if (own.indexOf(name) !== -1) return true;
		if (scopeKey !== "*") {
			const global = Array.isArray(buckets["*"]) ? buckets["*"] : [];
			if (global.indexOf(name) !== -1) return true;
		}
		return false;
	}

	/**
	 * 三态配置意图：禁用优先于收起，否则可见。master 开关（draft.enabled /
	 * disableEnabled）只决定实际是否生效，不影响这里的显示与编辑。
	 */
	function triStateOfDraft(draft, scopeKey, name) {
		if (isDisabledByDraft(draft, scopeKey, name)) return "disabled";
		if (isStowedByDraft(draft, name)) return "stowed";
		return "visible";
	}

	/** 当前作用域的全部行及三态计数（不按搜索过滤）；三者互斥相加为 total。 */
	function deriveTriStateRows(draft, scopeKey, tools) {
		const list = Array.isArray(tools) ? tools : [];
		const counts = { visible: 0, stowed: 0, disabled: 0 };
		const rows = list.map((tool) => {
			const state = triStateOfDraft(draft, scopeKey, tool.name);
			counts[state] += 1;
			return { tool, state };
		});
		return { rows, counts, total: rows.length };
	}

	/** 三态列表搜索：匹配当前作用域行的工具名/摘要/原始描述，不区分大小写。 */
	function filterTriStateRows(rows, query) {
		const list = Array.isArray(rows) ? rows : [];
		const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
		if (needle.length === 0) return list.slice();
		return list.filter((row) => {
			const tool = row !== null && typeof row === "object" && row.tool !== null && typeof row.tool === "object" ? row.tool : {};
			return [tool.name, tool.summary, tool.description].some((text) =>
				typeof text === "string" && text.toLowerCase().indexOf(needle) !== -1);
		});
	}

	/** 记住的预设/作用域失效时退回第一个预设；没有预设时用全局兜底 "*"。 */
	function pickDisableScope(preferred, presets) {
		const list = Array.isArray(presets) ? presets : [];
		if (preferred === "*") return "*";
		for (const preset of list) if (preset.id === preferred) return preset.id;
		return list.length > 0 ? list[0].id : "*";
	}

	/**
	 * 当前作用域的行目录：实际 preset 用该预设自己的 tools；全局兜底 "*" 用
	 * fallback.tools ∪ 全部 preset.tools，按 name 去重，重复项优先保留非空的
	 * summary / description / chars（以第一次出现的顺序为准）。
	 */
	function disableScopeTools(presets, fallback, scopeKey) {
		const list = Array.isArray(presets) ? presets : [];
		if (scopeKey !== "*") {
			const preset = list.find((item) => item.id === scopeKey);
			return preset && Array.isArray(preset.tools) ? preset.tools : [];
		}
		const byName = new Map();
		const add = (tool) => {
			if (tool === null || typeof tool !== "object" || typeof tool.name !== "string" || tool.name.length === 0) return;
			const existing = byName.get(tool.name);
			const toolSummary = typeof tool.summary === "string" ? tool.summary : "";
			const toolDescription = typeof tool.description === "string" ? tool.description : "";
			const toolChars = typeof tool.chars === "number" && isFinite(tool.chars) && tool.chars >= 0 ? tool.chars : 0;
			if (existing === undefined) {
				byName.set(tool.name, { name: tool.name, summary: toolSummary, description: toolDescription, chars: toolChars });
				return;
			}
			if (existing.summary.length === 0 && toolSummary.length > 0) existing.summary = toolSummary;
			if (existing.description.length === 0 && toolDescription.length > 0) existing.description = toolDescription;
			if (!(existing.chars > 0) && toolChars > 0) existing.chars = toolChars;
		};
		const fallbackTools = fallback && Array.isArray(fallback.tools) ? fallback.tools : [];
		for (const item of fallbackTools) add(item);
		for (const preset of list) for (const item of (Array.isArray(preset.tools) ? preset.tools : [])) add(item);
		return [...byName.values()];
	}

	/**
	 * 字符数显示格式化：仅有限正数才统计。四舍五入为整数后按 en-US 固定千分位
	 * 分组；0/负数/NaN/Infinity/非数字/四舍五入到 0 都返回空串（调用方不渲染）。
	 */
	function formatToolChars(chars) {
		if (typeof chars !== "number" || !isFinite(chars) || chars <= 0) return "";
		const rounded = Math.round(chars);
		if (!(rounded > 0)) return "";
		return rounded.toLocaleString("en-US");
	}

	/** 简单精确规则：match 恰为工具名，且没有非空 summary 或规则级 mode。 */
	function isSimpleExactRule(rule, name) {
		return readText(rule.match) === name && readText(rule.summary).length === 0 && readMode(rule.mode).length === 0;
	}

	/**
	 * 把普通工具的可见性设为 visible（三态切换里负责 stow 目标的基础操作）。返回
	 * { ok, changed, draft, error }：已是目标状态或不可操作时原样返回草稿；触及上限
	 * 时 ok=false、error={ key, params } 且绝不改草稿；成功时 draft 是新草稿。
	 *
	 * 收起 → 可见：只由「简单精确规则」收起时删掉这些规则，普通开关隐藏→显示
	 * 往返后回到干净配置；被通配规则或带 summary/mode 的精确规则收起时，规则
	 * 保留，把精确工具名追加进 keep。
	 * 可见 → 收起：先删掉命中该工具的全部 keep 项；被删的通配 keep 项会把当前
	 * catalog 中其他被它匹配、非保留名的工具补成精确 keep 项，避免误伤。被删的
	 * 通配项不再保护未来出现的新工具——逐工具开关就是对当前工具的显式选择。
	 * 此后若已有规则仍命中则完成，否则追加一条简单精确规则。
	 */
	function setToolVisible(draft, catalog, name, visible) {
		if (draft === null || typeof draft !== "object") return { ok: true, changed: false, draft, error: null };
		const unchanged = { ok: true, changed: false, draft, error: null };
		if (typeof name !== "string" || name.length === 0 || isReservedName(name) || name.indexOf("*") !== -1) return unchanged;

		const rules = rulesOfDraft(draft);
		const targetVisible = visible === true;
		const stowed = isStowedByDraft(draft, name);
		// stowed=true 时目标必须是可见，stowed=false 时目标必须是收起，否则已满足。
		if (stowed === !targetVisible) return unchanged;
		const fail = (key, n) => ({ ok: false, changed: false, draft, error: { key, params: { n } } });

		if (targetVisible) {
			const matched = rules.filter((rule) => matchesPattern(rule.match, name));
			if (matched.length > 0 && matched.every((rule) => isSimpleExactRule(rule, name))) {
				// 这些规则只可能让这个工具被收起（keep 没有命中它），直接删除即可。
				const nextRules = rules.filter((rule) => !isSimpleExactRule(rule, name));
				return { ok: true, changed: true, draft: Object.assign({}, draft, { rules: nextRules }), error: null };
			}
			// 通配规则或带 summary/mode 的精确规则不能被开关改坏：用 keep 让它可见。
			const keep = keepOfDraft(draft);
			if (keep.indexOf(name) === -1) {
				if (keep.length >= MAX_KEEP) return fail("limitKeep", MAX_KEEP);
				keep.push(name);
			}
			return { ok: true, changed: true, draft: Object.assign({}, draft, { keep }), error: null };
		}

		const keep = keepOfDraft(draft);
		const removed = keep.filter((pattern) => matchesPattern(pattern, name));
		let nextKeep = keep.filter((pattern) => !matchesPattern(pattern, name));
		if (removed.length > 0) {
			const tools = Array.isArray(catalog) ? catalog : [];
			for (const pattern of removed) {
				if (pattern.indexOf("*") === -1) continue;
				for (const tool of tools) {
					const other = tool !== null && typeof tool === "object" && typeof tool.name === "string" ? tool.name : "";
					if (other.length === 0 || other === name || isReservedName(other)) continue;
					if (!matchesPattern(pattern, other)) continue;
					// 剩余 keep（包括前面通配项已经补过的精确名）覆盖了就不重复添加。
					if (nextKeep.some((item) => matchesPattern(item, other))) continue;
					nextKeep.push(other);
				}
			}
			if (nextKeep.length > MAX_KEEP) return fail("limitKeep", MAX_KEEP);
		}

		let nextRules = rules;
		if (!rules.some((rule) => matchesPattern(rule.match, name))) {
			if (nextRules.length >= MAX_RULES) return fail("limitRules", MAX_RULES);
			nextRules = nextRules.concat([{ id: ++ruleIdSeq, match: name, summary: "", mode: "" }]);
		}
		return {
			ok: true,
			changed: true,
			draft: Object.assign({}, draft, { rules: nextRules, keep: nextKeep }),
			error: null,
		};
	}

	/* ----------------------------------------------------------------- API -- */

	function errorText(data, fallback) {
		try {
			if (data !== null && typeof data === "object") {
				const error = data.error;
				if (typeof error === "string" && error.length > 0) return error;
				if (error !== null && typeof error === "object" && typeof error.message === "string" && error.message.length > 0) {
					return error.message;
				}
				if (typeof data.message === "string" && data.message.length > 0) return data.message;
			}
		} catch (_) {
			/* 不是可读的错误结构 */
		}
		return fallback;
	}

	/**
	 * 同源 JSON 请求。永远 resolve：网络错误、非 JSON、非 2xx 与 { ok:false } 都
	 * 变成 { ok:false, error }，error 是可以直接显示的一行文本。
	 */
	async function requestJson(path, method, body) {
		let response;
		try {
			const init = { method, credentials: "same-origin", headers: { accept: "application/json" } };
			if (method !== "GET") {
				init.headers["content-type"] = "application/json";
				init.body = JSON.stringify(body === undefined ? {} : body);
			}
			response = await fetch(path, init);
		} catch (err) {
			return { ok: false, error: tr("errNetwork", { error: messageOf(err) }) };
		}
		let text = "";
		try {
			text = await response.text();
		} catch (_) {
			text = "";
		}
		let data = null;
		if (typeof text === "string" && text.length > 0) {
			try {
				data = JSON.parse(text);
			} catch (_) {
				data = null;
			}
		}
		if (response.ok !== true) return { ok: false, error: errorText(data, "HTTP " + response.status) };
		if (data === null || typeof data !== "object") return { ok: false, error: tr("errBadJson") };
		if (data.ok === false) return { ok: false, error: errorText(data, tr("errRequest")) };
		return data;
	}

	/** 把 state 文档摊平成界面只读的结构；任何缺字段、错类型都落成空值。 */
	function normalizeState(raw) {
		const source = raw !== null && typeof raw === "object" ? raw : {};
		const catalog = [];
		const seen = new Set();
		if (Array.isArray(source.catalog)) {
			for (const item of source.catalog) {
				if (item === null || typeof item !== "object") continue;
				const name = typeof item.name === "string" ? item.name : "";
				if (name.length === 0 || seen.has(name)) continue;
				seen.add(name);
				// description / summary 都来自 Host：summary 是 Host 由工具原始描述自动
				// 生成的模型侧摘要，不是规则里的自定义摘要；列表优先展示它。
				catalog.push({
					name,
					description: typeof item.description === "string" ? item.description : "",
					summary: typeof item.summary === "string" ? item.summary : "",
				});
			}
		}
		const warnings = [];
		if (Array.isArray(source.warnings)) {
			for (const text of source.warnings) {
				if (typeof text === "string" && text.length > 0) warnings.push(text);
			}
		}
		return {
			config: normalizeConfig(source.config),
			catalog,
			warnings,
		};
	}

	/* ------------------------------------------- 三态列表：禁用作用域模型 -- */

	// 与旧 dsh-tool-disable 共用同一个 localStorage key，升级后保留上次作用域选择。
	const DISABLE_PRESET_STORAGE_KEY = "dsh-tool-disable:selected-preset";

	/** localStorage 只用来记住上次选择；隐私模式/配额报错一律吞掉。 */
	function readStoredDisablePreset() {
		try {
			const raw = window.localStorage.getItem(DISABLE_PRESET_STORAGE_KEY);
			return typeof raw === "string" ? raw : "";
		} catch (_) {
			return "";
		}
	}

	function storeDisablePreset(scopeKey) {
		try {
			if (typeof scopeKey === "string" && scopeKey.length > 0) window.localStorage.setItem(DISABLE_PRESET_STORAGE_KEY, scopeKey);
			else window.localStorage.removeItem(DISABLE_PRESET_STORAGE_KEY);
		} catch (_) {
			/* 记住选择只是锦上添花 */
		}
	}

	/** 只保留结构完整的工具项：缺 name 的条目无法寻址，直接丢弃。 */
	function asDisableTools(value) {
		const tools = [];
		if (!Array.isArray(value)) return tools;
		for (const item of value) {
			if (item === null || typeof item !== "object") continue;
			if (typeof item.name !== "string" || item.name.length === 0) continue;
			const chars = typeof item.chars === "number" && isFinite(item.chars) && item.chars >= 0 ? item.chars : 0;
			tools.push({
				name: item.name,
				summary: typeof item.summary === "string" ? item.summary : "",
				description: typeof item.description === "string" ? item.description : "",
				chars,
				disabled: item.disabled === true,
			});
		}
		return tools;
	}

	/** 一组禁用名单：trim、去空、去重（保持顺序）；非数组一律视为空。 */
	function normalizeDisabledNames(value) {
		const names = [];
		if (!Array.isArray(value)) return names;
		for (const raw of value) {
			if (typeof raw !== "string") continue;
			const name = raw.trim();
			if (name.length === 0 || names.indexOf(name) !== -1) continue;
			names.push(name);
		}
		return names;
	}

	/**
	 * 规范化 disabled buckets（scope key → 名单）。保留所有 key（包括空数组与
	 * 未知/旧 key），只清理每个名单的空白、空值与重复项。
	 */
	function normalizeDisabledBuckets(value) {
		const result = {};
		if (value === null || typeof value !== "object" || Array.isArray(value)) return result;
		for (const key of Object.keys(value)) result[key] = normalizeDisabledNames(value[key]);
		return result;
	}

	/** buckets 缺失时从旧字段推导：每个 preset 自己的 tools[].disabled + fallback.disabled。 */
	function deriveDisabledBuckets(presets, fallback) {
		const buckets = {};
		for (const preset of presets) buckets[preset.id] = presetDisabledNames(preset);
		buckets["*"] = normalizeDisabledNames(fallback && fallback.disabled);
		return buckets;
	}

	/** 把禁用 state 文档摊平成只读结构；保留 enabled、buckets、presets、fallback、warnings。 */
	function normalizeDisableState(raw) {
		const source = raw !== null && typeof raw === "object" ? raw : {};
		const presets = [];
		if (Array.isArray(source.presets)) {
			for (const item of source.presets) {
				if (item === null || typeof item !== "object") continue;
				const id = typeof item.id === "string" ? item.id : (item.id === null || item.id === undefined ? "" : String(item.id));
				if (id.length === 0) continue;
				presets.push({
					id,
					name: typeof item.name === "string" ? item.name : "",
					description: typeof item.description === "string" ? item.description : "",
					tools: asDisableTools(item.tools),
				});
			}
		}
		const fallbackSource = source.fallback !== null && typeof source.fallback === "object" ? source.fallback : {};
		const fallbackTools = asDisableTools(fallbackSource.tools);
		const fallbackDisabled = Array.isArray(fallbackSource.disabled)
			? normalizeDisabledNames(fallbackSource.disabled)
			: fallbackTools.filter((tool) => tool.disabled === true).map((tool) => tool.name);
		const warnings = [];
		if (Array.isArray(source.warnings)) {
			for (const text of source.warnings) {
				if (typeof text === "string" && text.length > 0) warnings.push(text);
			}
		}
		const hasBuckets = source.buckets !== null && typeof source.buckets === "object" && !Array.isArray(source.buckets);
		const buckets = hasBuckets
			? normalizeDisabledBuckets(source.buckets)
			: deriveDisabledBuckets(presets, { tools: fallbackTools, disabled: fallbackDisabled });
		// 补齐当前 presets 与 "*" 缺失的 key（空 bucket 也保留为 []）；未知旧 key 原样保留。
		for (const preset of presets) if (!Object.prototype.hasOwnProperty.call(buckets, preset.id)) buckets[preset.id] = presetDisabledNames(preset);
		if (!Object.prototype.hasOwnProperty.call(buckets, "*")) buckets["*"] = normalizeDisabledNames(fallbackDisabled);
		return {
			enabled: source.enabled !== false,
			presets,
			fallback: { tools: fallbackTools, disabled: fallbackDisabled },
			buckets,
			warnings,
		};
	}

	function presetDisabledNames(preset) {
		const names = [];
		if (!preset || !Array.isArray(preset.tools)) return names;
		for (const tool of preset.tools) {
			if (tool.disabled === true && names.indexOf(tool.name) === -1) names.push(tool.name);
		}
		return names;
	}

	/** 保存用：trim/去重/去空/去 run_code，并省略空 bucket；未知 key 仍保留。 */
	function cleanDisabledBuckets(buckets) {
		const source = normalizeDisabledBuckets(buckets);
		const result = {};
		for (const key of Object.keys(source)) {
			const names = source[key].filter((name) => name !== "run_code");
			if (names.length > 0) result[key] = names;
		}
		return result;
	}

	/** 供 JSON 比较的规范形式：排序 key 与名单；空 bucket / run_code 不算改动。 */
	function canonicalDisabledBucketsJson(buckets) {
		const clean = cleanDisabledBuckets(buckets);
		const sorted = {};
		for (const key of Object.keys(clean).sort()) sorted[key] = clean[key].slice().sort();
		return JSON.stringify(sorted);
	}

	/** 统一草稿 → POST /toolbox-api/config 载荷：stow 规范字段 + 清理后的 disabled buckets。 */
	function buildUnifiedPayload(draft) {
		const payload = buildConfig(draft);
		payload.disabled = cleanDisabledBuckets(disabledBucketsOf(draft));
		return payload;
	}

	/** 保存响应 → 新基线；响应里没有 disabled 时回退到本次提交的清理值。 */
	function normalizeSavedConfig(savedRaw, fallbackPayload) {
		const config = normalizeConfig(savedRaw);
		const source = savedRaw !== null && typeof savedRaw === "object" ? savedRaw : {};
		const disabled = source.disabled !== undefined
			? normalizeDisabledBuckets(source.disabled)
			: normalizeDisabledBuckets(fallbackPayload && fallbackPayload.disabled);
		return { config, disabled };
	}

	function withDisabledBucket(draft, key, names) {
		const copy = Object.assign({}, disabledBucketsOf(draft));
		copy[key] = names;
		return Object.assign({}, draft, { disabled: copy });
	}

	/**
	 * 三态切换（唯一入口）。返回 { ok, changed, draft, error, needsConfirm }：
	 * - 不原地修改 draft；失败（stow 规则/keep 上限）时返回原 draft 与原有错误对象；
	 * - 目标 "disabled"：把 name 加入 draft.disabled[scopeKey]；实际 preset 已从
	 *   "*" 继承禁用时视为已满足。底层 rules / keep 保持不动。
	 * - 目标 "stowed" / "visible"：先清除本作用域的禁用配置。实际 preset 若因 "*"
	 *   而禁用，需要同时从自己的 bucket 与 "*" 移除 name，返回 needsConfirm=true
	 *   供 UI 确认（scope 为 "*" 时只改 "*"、无需确认）。之后用 setToolVisible 的
	 *   rules/keep 语义保证收起或可见；若它失败（limitRules/limitKeep）则整个
	 *   三态切换失败，包括刚清掉的 disabled bucket 也不生效。
	 */
	function setToolTriState(draft, scopeKey, catalogTools, name, target) {
		if (draft === null || typeof draft !== "object") return { ok: true, changed: false, draft, error: null, needsConfirm: false };
		const unchanged = { ok: true, changed: false, draft, error: null, needsConfirm: false };
		if (typeof name !== "string" || name.length === 0) return unchanged;
		if (typeof scopeKey !== "string" || scopeKey.length === 0) return unchanged;
		if (target !== "visible" && target !== "stowed" && target !== "disabled") return unchanged;
		const current = triStateOfDraft(draft, scopeKey, name);
		if (current === target) return unchanged;

		if (target === "disabled") {
			const buckets = disabledBucketsOf(draft);
			const own = Array.isArray(buckets[scopeKey]) ? buckets[scopeKey] : [];
			if (own.indexOf(name) !== -1) return unchanged;
			return { ok: true, changed: true, draft: withDisabledBucket(draft, scopeKey, own.concat([name])), error: null, needsConfirm: false };
		}

		const buckets = disabledBucketsOf(draft);
		const own = Array.isArray(buckets[scopeKey]) ? buckets[scopeKey] : [];
		const global = Array.isArray(buckets["*"]) ? buckets["*"] : [];
		const ownHas = own.indexOf(name) !== -1;
		const globalHas = global.indexOf(name) !== -1;

		let base = draft;
		let needsConfirm = false;
		if (scopeKey === "*") {
			// 全局兜底作用域：只改 "*" 自己的 bucket；其他预设的 bucket 不动。
			if (ownHas) base = withDisabledBucket(base, "*", own.filter((item) => item !== name));
		} else if (globalHas) {
			// 实际 preset 通过 "*" 继承禁用：清除会全局影响所有预设，需要确认。
			needsConfirm = true;
			base = withDisabledBucket(base, "*", global.filter((item) => item !== name));
			if (ownHas) base = withDisabledBucket(base, scopeKey, own.filter((item) => item !== name));
		} else if (ownHas) {
			base = withDisabledBucket(base, scopeKey, own.filter((item) => item !== name));
		}

		const wantVisible = target === "visible";
		const stow = setToolVisible(base, catalogTools, name, wantVisible);
		if (stow.ok !== true) {
			// 原子失败：禁用 bucket 的清空也不能留下半截。
			return { ok: false, changed: false, draft, error: stow.error, needsConfirm: false };
		}
		if (stow.draft === draft) return unchanged;
		return { ok: true, changed: true, draft: stow.draft, error: null, needsConfirm };
	}

	// 跨挂载共享：上一个面板实例发出的保存还在途时，新挂载的面板等它落地再 GET，
	// 避免把保存前的旧配置当成最新状态显示。
	let pendingSave = null;

	/* ------------------------------------------------------------- 面板状态 -- */

	function createInitialState() {
		return {
			baseline: null,
			baselineDisabled: null,
			draft: null,
			presets: [],
			fallback: { tools: [], disabled: [] },
			disableEnabled: true,
			warnings: [],
			loading: true,
			loadError: "",
			refreshError: "",
			saving: false,
			saveStatus: IDLE_SAVE,
			query: "",
			scope: readStoredDisablePreset(),
			toggleError: null,
		};
	}

	/** 草稿被编辑：保存成功后留下的「已保存」提示随之作废。 */
	function edited(state, patch) {
		return Object.assign({}, state, patch, {
			saveStatus: state.saveStatus.kind === "saved" ? IDLE_SAVE : state.saveStatus,
		});
	}

	function reducer(state, action) {
		const draft = state.draft;
		switch (action.type) {
			case "load/start":
				return Object.assign({}, state, { loading: true, loadError: "", refreshError: "" });
			case "load/success": {
				const next = normalizeState(action.state);
				const disable = normalizeDisableState(action.disableState);
				const buckets = normalizeDisabledBuckets(disable.buckets);
				const nextDraft = draftFromConfig(next.config);
				nextDraft.disabled = normalizeDisabledBuckets(buckets);
				return Object.assign({}, state, {
					baseline: next.config,
					baselineDisabled: buckets,
					draft: nextDraft,
					presets: disable.presets,
					fallback: disable.fallback,
					disableEnabled: disable.enabled,
					warnings: next.warnings.concat(disable.warnings),
					loading: false,
					loadError: "",
					refreshError: "",
					saveStatus: action.keepSaveStatus === true ? state.saveStatus : IDLE_SAVE,
					toggleError: null,
				});
			}
			case "load/failure":
				return Object.assign({}, state, { loading: false, loadError: action.error });
			case "refresh/failure":
				return Object.assign({}, state, { refreshError: action.error, loading: false });
			case "save/start":
				return Object.assign({}, state, {
					saving: true,
					refreshError: "",
					saveStatus: { kind: "saving", message: "" },
					toggleError: null,
				});
			case "save/success": {
				const buckets = normalizeDisabledBuckets(action.disabled);
				const nextDraft = draftFromConfig(action.config);
				nextDraft.disabled = normalizeDisabledBuckets(buckets);
				return Object.assign({}, state, {
					saving: false,
					baseline: action.config,
					baselineDisabled: buckets,
					draft: nextDraft,
					saveStatus: { kind: "saved", message: "" },
					toggleError: null,
				});
			}
			case "save/failure":
				return Object.assign({}, state, {
					saving: false,
					saveStatus: { kind: "error", message: action.error },
				});
			case "draft/enabled":
				if (draft === null) return state;
				return edited(state, {
					draft: Object.assign({}, draft, { enabled: action.value === true }),
					toggleError: null,
				});
			case "draft/mode":
				if (draft === null) return state;
				return edited(state, {
					draft: Object.assign({}, draft, { mode: action.value }),
					toggleError: null,
				});
			case "scope/set":
				return Object.assign({}, state, { scope: action.key, toggleError: null });
			case "tool/tristate": {
				if (draft === null) return state;
				const scopeKey = pickDisableScope(state.scope, state.presets);
				const tools = disableScopeTools(state.presets, state.fallback, scopeKey);
				const result = setToolTriState(draft, scopeKey, tools, action.name, action.target);
				if (!result.ok) return Object.assign({}, state, { toggleError: result.error });
				if (result.needsConfirm && action.confirmed !== true) return state;
				if (!result.changed) return state.toggleError === null ? state : Object.assign({}, state, { toggleError: null });
				return edited(state, { draft: result.draft, toggleError: null });
			}
			case "query":
				return Object.assign({}, state, { query: action.text });
			default:
				return state;
		}
	}

	/* --------------------------------------------------------------- 组件 -- */

	function StatusText(props) {
		const { t, status, dirty } = props;
		if (status.kind === "saving") return e("span", { className: "tbx-status tbx-status-busy", role: "status" }, t("saving"));
		if (status.kind === "saved") return e("span", { className: "tbx-status tbx-status-ok", role: "status" }, t("saved"));
		if (status.kind === "error") {
			return e("span", { className: "tbx-status tbx-status-error", role: "alert" }, t("saveFailed", { error: status.message }));
		}
		if (dirty) return e("span", { className: "tbx-status tbx-status-dirty" }, t("dirty"));
		return null;
	}

	/** 操作栏：保存 / 重新加载 + 状态文本。底部操作栏复用它但不重复状态。 */
	function ActionBar(props) {
		const { t, busy, loading, canSave, dirty, status, showStatus, onSave, onReload } = props;
		return e("div", { className: "tbx-bar" },
			e("button", { className: "tbx-btn tbx-btn-primary", type: "button", disabled: !canSave, onClick: onSave }, t("save")),
			e("button", { className: "tbx-btn", type: "button", disabled: busy, onClick: onReload }, loading ? t("loading") : t("reload")),
			showStatus ? e(StatusText, { t, status, dirty }) : null);
	}

	function BasicCard(props) {
		const { t, draft, disabled, modeError, onToggle, onMode } = props;
		const modeDesc = draft.mode === "lazy" ? "modeDescLazy" : (draft.mode === "proxy" ? "modeDescProxy" : "modeDescAuto");
		return e("section", { className: "tbx-card" },
			e("div", { className: "tbx-card-head" }, e("span", { className: "tbx-card-title", role: "heading", "aria-level": 2 }, t("basicTitle"))),
			e("div", { className: "tbx-switch-row" },
				e("button", {
					type: "button",
					role: "switch",
					className: "tbx-switch" + (draft.enabled ? " tbx-switch-on" : ""),
					"aria-checked": draft.enabled,
					"aria-label": t("enableLabel"),
					disabled,
					onClick: onToggle,
				}, e("span", { className: "tbx-switch-thumb" })),
				e("div", { className: "tbx-switch-body" },
					e("span", { className: "tbx-switch-label" }, t("enableLabel")),
					e("span", { className: "tbx-switch-state" }, draft.enabled ? t("enabled") : t("disabled")),
					e("span", { className: "tbx-text" }, t("enableDesc")))),
			e("label", { className: "tbx-field tbx-field-narrow" },
				e("span", { className: "tbx-field-label" }, t("modeLabel")),
				e("select", {
					className: "tbx-select",
					value: draft.mode,
					disabled,
					onChange: (event) => onMode(event.target.value),
				}, MODES.map((mode) => e("option", { key: mode, value: mode }, mode)))),
			e("div", { className: "tbx-text" }, t(modeDesc)),
			e("div", { className: "tbx-hint" }, t("modeHint")),
			modeError.length > 0 ? e("div", { className: "tbx-error", role: "alert" }, t(modeError)) : null);
	}

	const TRI_OPTIONS = [
		{ value: "visible", labelKey: "triVisible" },
		{ value: "stowed", labelKey: "triStowed" },
		{ value: "disabled", labelKey: "triDisabled" },
	];

	// 工具行左侧是名字与原工具描述摘要（优先 summary，其次 description；两行
	// 截断），右侧是「可见 / 收起 / 禁用」三段式单选控件；不渲染规则自定义
	// 摘要，不提供任何描述编辑输入、额外状态字或第二个开关。
	const ToolRow = React.memo(function ToolRow(props) {
		const { t, row, disabled, onSetTriState } = props;
		const { tool, state } = row;
		const summary = typeof tool.summary === "string" ? tool.summary : "";
		const rawDescription = typeof tool.description === "string" ? tool.description : "";
		const description = summary.length > 0 ? summary : rawDescription;
		const formattedChars = formatToolChars(tool.chars);
		const charsText = formattedChars.length > 0 ? t("charsCount", { n: formattedChars }) : "";
		return e("div", { className: "tbx-tool" },
			e("div", { className: "tbx-tool-main" },
				e("div", { className: "tbx-tool-name-row" },
					e("span", { className: "tbx-tool-name" }, tool.name),
					charsText.length > 0
						? e("span", { className: "tbx-tool-chars", title: t("charsHint") + " · " + charsText }, charsText)
						: null),
				e("span", { className: "tbx-tool-summary", title: description.length > 0 ? description : undefined },
					description.length > 0 ? description : t("noSummary"))),
			e("div", { className: "tbx-tristate", role: "radiogroup", "aria-label": t("triGroupLabel", { name: tool.name }) },
				TRI_OPTIONS.map((option) => e("button", {
					key: option.value,
					type: "button",
					role: "radio",
					className: "tbx-tristate-option" + (state === option.value ? " tbx-tristate-on" : ""),
					"aria-checked": state === option.value,
					disabled: disabled === true,
					onClick: () => { if (typeof onSetTriState === "function") onSetTriState(tool.name, option.value); },
				}, t(option.labelKey)))));
	});

	function CatalogCard(props) {
		const { t, rows, counts, query, disabled, scope, scopeOptions, onScope, onQuery, onRefresh, onSetTriState } = props;
		const filtered = filterTriStateRows(rows, query);
		return e("section", { className: "tbx-card" },
			e("div", { className: "tbx-card-head" },
				e("span", { className: "tbx-card-title", role: "heading", "aria-level": 2 }, t("catalogTitle")),
				e("span", { className: "tbx-card-meta" },
					t("catalogStats", {
						n: counts.visible + counts.stowed + counts.disabled,
						v: counts.visible,
						s: counts.stowed,
						d: counts.disabled,
					})),
				e("span", { className: "tbx-spacer" }),
				e("input", {
					className: "tbx-input tbx-search",
					type: "search",
					value: query,
					placeholder: t("searchPlaceholder"),
					"aria-label": t("searchPlaceholder"),
					onChange: (event) => onQuery(event.target.value),
				}),
				e("button", { className: "tbx-btn", type: "button", disabled, title: t("refreshTitle"), onClick: onRefresh }, t("refresh"))),
			e("label", { className: "tbx-field tbx-field-narrow" },
				e("span", { className: "tbx-field-label" }, t("scopeLabel")),
				e("select", {
					className: "tbx-select",
					value: scope,
					disabled: disabled === true || scopeOptions.length === 0,
					"aria-label": t("scopeLabel"),
					onChange: (event) => onScope(event.target.value),
				}, scopeOptions.map((option) => e("option", { key: option.value, value: option.value }, option.label)))),
			rows.length === 0
				? e("div", { className: "tbx-empty" }, t("catalogEmpty"))
				: (filtered.length === 0
					? e("div", { className: "tbx-empty" }, t("noSearchResult"))
					: e("div", { className: "tbx-tools" },
						filtered.map((row) => e(ToolRow, {
							key: row.tool.name,
							t,
							row,
							disabled,
							onSetTriState,
						})))));
	}

	/* --------------------------------------------------------------- 主面板 -- */

	/** 面板：基本设置 + 同一个草稿里的三态「可用工具」列表；所有修改显式保存。 */
	function ToolboxSettingsPanel() {
		const [state, dispatch] = React.useReducer(reducer, undefined, createInitialState);
		const [, bumpLocale] = React.useState(0);
		const mountedRef = React.useRef(true);
		const busyRef = React.useRef(false);
		const seqRef = React.useRef(0);
		const t = (key, params) => panelTranslate(key, params);

		// 语言切换后重渲染；每次渲染新建 t 闭包，让 memo 化的 ToolRow 也更新。
		React.useEffect(() => subscribeLocale(panelLocale, () => bumpLocale((value) => value + 1)), []);

		// 卸载后不再 setState；重新挂载时恢复（兼容 StrictMode 的双次调用）。
		React.useEffect(() => {
			mountedRef.current = true;
			return () => { mountedRef.current = false; };
		}, []);

		/** 重新 GET：同时取 stow state 与 disable state，两者都成功才进入编辑。 */
		const load = React.useCallback(async () => {
			if (busyRef.current) return;
			busyRef.current = true;
			const seq = ++seqRef.current;
			dispatch({ type: "load/start" });
			try {
				if (pendingSave !== null) {
					try {
						await pendingSave;
					} catch (_) {
						/* 保存任务自身不抛 */
					}
				}
				const [stowResult, disableResult] = await Promise.all([
					requestJson(STATE_PATH, "GET"),
					requestJson(DISABLE_STATE_PATH, "GET"),
				]);
				if (!mountedRef.current || seq !== seqRef.current) return;
				if (stowResult.ok === false) {
					dispatch({ type: "load/failure", error: stowResult.error });
					return;
				}
				if (disableResult.ok === false) {
					dispatch({ type: "load/failure", error: disableResult.error });
					return;
				}
				dispatch({ type: "load/success", state: stowResult, disableState: disableResult });
			} finally {
				busyRef.current = false;
			}
		}, []);

		// 挂载即自动 GET 状态。
		React.useEffect(() => {
			void load();
		}, [load]);

		/** 保存：POST 统一载荷（stow 字段 + disabled buckets）→ 重置基线 → 重新 GET 两者。 */
		async function save() {
			if (busyRef.current || state.draft === null) return;
			if (!validateDraft(state.draft).valid) return;
			const payload = buildUnifiedPayload(state.draft);
			busyRef.current = true;
			const seq = ++seqRef.current;
			dispatch({ type: "save/start" });
			const run = (async () => {
				const result = await requestJson(CONFIG_PATH, "POST", payload);
				if (!mountedRef.current || seq !== seqRef.current) return;
				if (result.ok === false) {
					dispatch({ type: "save/failure", error: result.error });
					return;
				}
				const saved = result.config !== undefined && result.config !== null ? result.config : payload;
				const normalizedSaved = normalizeSavedConfig(saved, payload);
				dispatch({ type: "save/success", config: normalizedSaved.config, disabled: normalizedSaved.disabled });
				// 保存成功后的目录刷新期间继续保持 busy，避免新编辑被随后的 GET 覆盖。
				dispatch({ type: "load/start" });
				const [freshStow, freshDisable] = await Promise.all([
					requestJson(STATE_PATH, "GET"),
					requestJson(DISABLE_STATE_PATH, "GET"),
				]);
				if (!mountedRef.current || seq !== seqRef.current) return;
				if (freshStow.ok === false) {
					dispatch({ type: "refresh/failure", error: freshStow.error });
					return;
				}
				if (freshDisable.ok === false) {
					dispatch({ type: "refresh/failure", error: freshDisable.error });
					return;
				}
				dispatch({ type: "load/success", state: freshStow, disableState: freshDisable, keepSaveStatus: true });
			})();
			pendingSave = run;
			try {
				await run;
			} finally {
				busyRef.current = false;
				if (pendingSave === run) pendingSave = null;
			}
		}

		const scopeKey = pickDisableScope(state.scope, state.presets);
		const scopeTools = React.useMemo(
			() => disableScopeTools(state.presets, state.fallback, scopeKey),
			[state.presets, state.fallback, scopeKey],
		);
		const scopeOptions = React.useMemo(() => {
			const options = state.presets.map((preset) => ({ value: preset.id, label: preset.name.length > 0 ? preset.name : preset.id }));
			options.push({ value: "*", label: t("scopeFallback") });
			return options;
		}, [state.presets, t]);

		const draft = state.draft;
		const validation = React.useMemo(() => (draft === null ? null : validateDraft(draft)), [draft]);
		const derived = React.useMemo(
			() => (draft === null ? null : deriveTriStateRows(draft, scopeKey, scopeTools)),
			[draft, scopeKey, scopeTools],
		);
		const dirty = draft !== null && state.baseline !== null && state.baselineDisabled !== null
			&& (JSON.stringify(buildConfig(draft)) !== JSON.stringify(state.baseline)
				|| canonicalDisabledBucketsJson(draft.disabled) !== canonicalDisabledBucketsJson(state.baselineDisabled));

		const busy = state.loading || state.saving;
		const canSave = dirty && validation !== null && validation.valid && !busy;
		const onSave = () => { void save(); };
		const onReload = () => {
			if (dirty) {
				let confirmed = false;
				try {
					confirmed = typeof window !== "undefined" && typeof window.confirm === "function"
						&& window.confirm(t("discardConfirm"));
				} catch (_) {
					confirmed = false;
				}
				if (!confirmed) return;
			}
			void load();
		};
		const onSetTriState = (name, target) => {
			if (draft === null) return;
			const preview = setToolTriState(draft, scopeKey, scopeTools, name, target);
			if (!preview.ok) {
				dispatch({ type: "tool/tristate", name, target, confirmed: false });
				return;
			}
			if (!preview.changed) return;
			let confirmed = false;
			if (preview.needsConfirm) {
				try {
					confirmed = Boolean(typeof window !== "undefined" && typeof window.confirm === "function"
						&& window.confirm(t("triClearGlobalConfirm", { name })));
				} catch (_) {
					confirmed = false;
				}
				if (!confirmed) return;
			}
			dispatch({ type: "tool/tristate", name, target, confirmed });
		};
		const onScope = (value) => {
			if (typeof value !== "string" || value.length === 0) return;
			storeDisablePreset(value);
			dispatch({ type: "scope/set", key: value });
		};
		const header = e("div", { className: "tbx-head", key: "head" },
			e("div", { className: "tbx-head-main" },
				e("div", { className: "tbx-title", role: "heading", "aria-level": 1 }, t("title")),
				e("div", { className: "tbx-desc" }, t("desc"))),
			e(ActionBar, { t, busy, loading: state.loading, canSave, dirty, status: state.saveStatus, showStatus: true, onSave, onReload }));

		// 初次加载：只有加载中 / 失败两种形态（两个 GET 都成功才进入编辑）。
		if (draft === null || validation === null || derived === null) {
			return e("div", { className: "tbx-root" }, header,
				state.loadError.length > 0
					? e("div", { className: "tbx-center", key: "load-error" },
						e("div", { className: "tbx-error", role: "alert" }, t("loadFailed", { error: state.loadError })),
						e("button", {
							className: "tbx-btn",
							type: "button",
							disabled: state.loading,
							onClick: onReload,
						}, state.loading ? t("loading") : t("retry")))
					: e("div", { className: "tbx-center", key: "loading" },
						e("span", { className: "tbx-hint", role: "status" }, t("loading"))));
		}

		const children = [header];
		if (state.loadError.length > 0) {
			children.push(e("div", { className: "tbx-alert tbx-alert-error", role: "alert", key: "reload-error" },
				t("reloadFailed", { error: state.loadError })));
		}
		if (state.refreshError.length > 0) {
			children.push(e("div", { className: "tbx-alert tbx-alert-error", role: "alert", key: "refresh-error" },
				t("refreshFailed", { error: state.refreshError })));
		}
		if (!draft.enabled) {
			children.push(e("div", { className: "tbx-alert", role: "status", key: "stow-disabled" }, t("disabledBanner")));
		}
		if (state.disableEnabled === false) {
			children.push(e("div", { className: "tbx-alert", role: "status", key: "disable-disabled" }, t("disableOffBanner")));
		}
		if (state.warnings.length > 0) {
			children.push(e("div", { className: "tbx-alert", role: "status", key: "warnings" },
				state.warnings.map((text, index) => e("div", { key: "warning-" + index }, text))));
		}
		if (validation.count > 0) {
			children.push(e("div", { className: "tbx-alert tbx-alert-error", role: "status", key: "invalid" },
				t("invalidDraft", { n: validation.count })));
		}
		if (state.toggleError !== null) {
			children.push(e("div", { className: "tbx-alert tbx-alert-error", role: "alert", key: "toggle-error" },
				t(state.toggleError.key, state.toggleError.params)));
		}
		children.push(e(BasicCard, {
			key: "basic",
			t,
			draft,
			disabled: busy,
			modeError: validation.modeError,
			onToggle: () => { dispatch({ type: "draft/enabled", value: !draft.enabled }); },
			onMode: (value) => { dispatch({ type: "draft/mode", value }); },
		}));
		children.push(e(CatalogCard, {
			key: "catalog",
			t,
			rows: derived.rows,
			counts: derived.counts,
			query: state.query,
			disabled: busy,
			scope: scopeKey,
			scopeOptions,
			onScope,
			onQuery: (text) => { dispatch({ type: "query", text }); },
			onRefresh: onReload,
			onSetTriState,
		}));
		// 底部操作栏：只放按钮，方便长列表滚到底后直接保存。
		children.push(e("div", { className: "tbx-foot", key: "foot" },
			e(ActionBar, { t, busy, loading: state.loading, canSave, dirty, status: state.saveStatus, showStatus: true, onSave, onReload })));

		return e("div", { className: "tbx-root" }, children);
	}

	/* ---------------------------------------------------------- 插件入口 -- */

	let panelTranslate = fallbackTranslate;
	let panelLocale = null;

	/** 语言切换订阅（locale 服务没有 subscribe 时静默不订阅）。 */
	function subscribeLocale(locale, listener) {
		if (locale === null || locale === undefined || typeof locale.subscribe !== "function") return () => {};
		try {
			const off = locale.subscribe(listener);
			return typeof off === "function" ? off : () => {};
		} catch (err) {
			warn("subscribing to locale changes failed", err);
			return () => {};
		}
	}

	/** 模块级翻译入口（请求层与槽位 label 共用）。 */
	function tr(key, params) {
		return panelTranslate(key, params);
	}

	function apply(ctx) {
		const slots = readService(ctx, "slots");
		const locale = readService(ctx, "locale");

		if (locale !== null && locale !== undefined && typeof locale.bind === "function") {
			panelLocale = locale;
			runEffect(ctx, () => {
				try {
					if (typeof locale.register === "function") return locale.register(NS, { zh, en });
				} catch (_) {
					// HMR 重入或第二个实例：字典已经注册过，沿用即可。
				}
				return undefined;
			}, "toolbox: dictionaries");
			let bound = null;
			try {
				bound = locale.bind(NS);
			} catch (err) {
				warn("binding the locale namespace failed", err);
			}
			panelTranslate = createTranslate(bound);
		} else {
			panelLocale = null;
			panelTranslate = fallbackTranslate;
		}

		runEffect(ctx, () => installStyles(), "toolbox: styles");

		if (slots === null || slots === undefined || typeof slots.inject !== "function" || typeof slots.register !== "function") {
			warn("the slots service is unavailable; the toolbox panel is not registered");
			return;
		}
		const t = panelTranslate;

		// 设置页只在打开时声明 settings.section 槽位、关闭时收回，所以回调必须
		// 每次声明都跑一遍（slots.inject 的语义）；整个注册由 ctx.effect 持有。
		runEffect(ctx, () => slots.inject("settings.section", () => slots.register(
			{ name: "settings.section", id: "toolbox", order: 63, label: () => t("nav") },
			ToolboxSettingsPanel,
		)), "toolbox: settings section");

		// 插件详情页里的配置页（summary 视图不渲染）。
		runEffect(ctx, () => slots.inject("plugins.bundle.config", () => slots.register(
			{ name: "plugins.bundle.config", key: "dsh-toolbox" },
			(props) => (props && props.view === "summary" ? null : e(ToolboxSettingsPanel)),
		)), "toolbox: plugin config page");
	}

	exports.name = "toolbox-client";
	exports.inject = ["slots", "locale"];
	exports.apply = apply;

	module.exports = exports;

		return module.exports;
	},
});
