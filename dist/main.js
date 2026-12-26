// src/main.ts
var { spawn } = reqnode("child_process");
var nodeFs = reqnode("fs");
var nodePath = reqnode("path");
var nodeOs = reqnode("os");
var { Plugin, PluginSettings, SettingTab, Notice } = window[Symbol.for("typora-plugin-core@v2")];
var DEFAULT_BRANCH = "main";
var DEFAULT_COMMIT_MESSAGE = "docs: update {datetime}";
var NET_TIMEOUT = 9e4;
var LOCAL_TIMEOUT = 3e4;
var DEFAULT_SETTINGS = {
  repoUrl: "",
  repoPath: "",
  branch: DEFAULT_BRANCH,
  syncPaths: "",
  ignorePaths: "",
  commitMessage: DEFAULT_COMMIT_MESSAGE,
  pullOnStart: true,
  pushOnSave: true,
  pushDelay: 1200,
  startDelay: 1500,
  showNotice: true
};
var GitSyncError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "GitSyncError";
  }
};
function clampInt(value, min, max, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  if (!isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function isDir(p) {
  try {
    return nodeFs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function isFile(p) {
  try {
    return nodeFs.statSync(p).isFile();
  } catch {
    return false;
  }
}
function ensureDir(p) {
  try {
    nodeFs.mkdirSync(p, { recursive: true });
  } catch {
  }
}
function normalizeLocalPath(input) {
  let p = (input || "").trim();
  if (!p) return "";
  if (p.startsWith('"') && p.endsWith('"') || p.startsWith("'") && p.endsWith("'")) {
    p = p.slice(1, -1).trim();
  }
  if (!p) return "";
  if (p === "~") {
    p = nodeOs.homedir();
  } else if (p.startsWith("~/") || p.startsWith("~\\")) {
    p = nodePath.join(nodeOs.homedir(), p.slice(2));
  }
  p = nodePath.normalize(p);
  const isRoot = /^[A-Za-z]:[\\/]?$/.test(p) || p === "/" || p === "\\";
  if (!isRoot && p.length > 1) {
    p = p.replace(/[\\/]+$/, "");
  }
  return p;
}
function redact(text) {
  return text.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1***@");
}
function briefGitText(text) {
  const lines = text.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^hint:/i.test(l) && !/^warning:/i.test(l));
  const fatal = lines.filter((l) => /fatal:|error:/i.test(l));
  const picked = fatal.length ? fatal[fatal.length - 1] : lines[lines.length - 1] || "";
  return redact(picked).slice(0, 240);
}
function isBranchNotFoundError(r) {
  const t = `${r.err}
${r.out}`;
  return /Remote branch .* not found in upstream|couldn't find remote ref|no such remote ref|Could not find remote branch|not found in upstream|Unable to find remote branch/i.test(t);
}
function isPushRejected(r) {
  const t = `${r.err}
${r.out}`;
  if (/Authentication failed|Permission denied|could not read Username|unable to access|Could not resolve host/i.test(t)) return false;
  return /\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(t);
}
function describeGitFailure(prefix, r) {
  if (r.timedOut) {
    return `${prefix}\uFF1A\u64CD\u4F5C\u8D85\u65F6\uFF08${Math.round((r.timeoutMs || NET_TIMEOUT) / 1e3)} \u79D2\uFF09\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u8FDC\u7A0B\u4ED3\u5E93\u662F\u5426\u53EF\u8BBF\u95EE`;
  }
  const text = `${r.err}
${r.out}`;
  const brief = briefGitText(text);
  if (/Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey|Invalid username or password|HTTP Basic: Access denied|Repository not found|returned error: 403/i.test(text)) {
    return `${prefix}\uFF1AGit \u8BA4\u8BC1\u5931\u8D25\u3002\u8BF7\u5148\u5728\u547D\u4EE4\u884C\u5BF9\u8BE5\u4ED3\u5E93\u6267\u884C\u4E00\u6B21 git pull / git push \u5B8C\u6210\u8D26\u53F7\u6216 SSH \u5BC6\u94A5\u914D\u7F6E\uFF08${brief}\uFF09`;
  }
  if (/Could not resolve host|Failed to connect|Connection timed out|Connection refused|unable to access|Network is unreachable|Could not resolve hostname|Operation timed out/i.test(text)) {
    return `${prefix}\uFF1A\u65E0\u6CD5\u8FDE\u63A5\u8FDC\u7A0B\u4ED3\u5E93\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u4EE3\u7406\uFF08${brief}\uFF09`;
  }
  if (/Please tell me who you are|unable to auto-detect email address|empty ident name|Author identity unknown/i.test(text)) {
    return `${prefix}\uFF1A\u672A\u914D\u7F6E Git \u63D0\u4EA4\u8005\u8EAB\u4EFD\uFF0C\u8BF7\u5148\u6267\u884C git config --global user.name "\u540D\u5B57" \u548C git config --global user.email "\u90AE\u7BB1"`;
  }
  if (/CONFLICT|Automatic merge failed|could not apply|Resolve all conflicts manually|needs merge|You have unmerged files/i.test(text)) {
    return `${prefix}\uFF1A\u5B58\u5728\u5408\u5E76/\u53D8\u57FA\u51B2\u7A81\uFF0C\u8BF7\u5728\u4ED3\u5E93\u76EE\u5F55\u7528\u547D\u4EE4\u884C\u624B\u52A8\u89E3\u51B3\u540E\u518D\u8BD5\uFF08${brief}\uFF09`;
  }
  if (/not a git repository/i.test(text)) {
    return `${prefix}\uFF1A\u76EE\u5F55\u4E0D\u662F Git \u4ED3\u5E93\uFF08${brief}\uFF09`;
  }
  if (/does not appear to be a git repository|Could not read from remote repository/i.test(text)) {
    return `${prefix}\uFF1A\u8FDC\u7A0B\u4ED3\u5E93\u5730\u5740\u65E0\u6548\u6216\u65E0\u6743\u8BBF\u95EE\uFF0C\u8BF7\u68C0\u67E5\u4ED3\u5E93\u5730\u5740\uFF08${brief}\uFF09`;
  }
  if (/detected dubious ownership/i.test(text)) {
    return `${prefix}\uFF1AGit \u8BA4\u4E3A\u4ED3\u5E93\u76EE\u5F55\u6240\u6709\u8005\u4E0D\u5B89\u5168\uFF0C\u8BF7\u6267\u884C git config --global --add safe.directory <\u4ED3\u5E93\u76EE\u5F55>\uFF08${brief}\uFF09`;
  }
  return `${prefix}\uFF1A${brief || `git \u9000\u51FA\u7801 ${r.code}`}`;
}
var IS_WIN = (() => {
  try {
    return globalThis.process?.platform === "win32";
  } catch {
    return false;
  }
})();
function splitScopeEntries(text) {
  return (text || "").split(/[\r\n;；]+/).map((line) => {
    let s = line.trim();
    if (s.startsWith('"') && s.endsWith('"') || s.startsWith("'") && s.endsWith("'")) {
      s = s.slice(1, -1).trim();
    }
    return s;
  }).filter(Boolean);
}
function toComparePath(p) {
  let s = nodePath.normalize(p || "").replace(/\\/g, "/");
  if (s.length > 1) s = s.replace(/\/+$/, "");
  return IS_WIN ? s.toLowerCase() : s;
}
function isPathInside(parent, child) {
  const a = toComparePath(parent);
  const b = toComparePath(child);
  if (!a || !b) return false;
  if (a === b) return true;
  return b.startsWith(a.endsWith("/") ? a : a + "/");
}
function resolveScopePath(entry, baseDir) {
  let e = entry;
  if (e === "~" || e.startsWith("~/") || e.startsWith("~\\")) e = normalizeLocalPath(e);
  const abs = nodePath.isAbsolute(e) ? e : nodePath.join(baseDir, e);
  return normalizeLocalPath(abs);
}
function validateBranch(branch) {
  if (!branch) return;
  const invalid = branch.startsWith("-") || /\s/.test(branch) || /[~^:?*[\\]/.test(branch) || branch.includes("..") || branch.includes("@{") || branch.includes("//") || branch === "@" || branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock");
  if (invalid) throw new GitSyncError(`\u5206\u652F\u540D\u4E0D\u5408\u6CD5\uFF1A\u300C${branch}\u300D`);
}
function runGit(args, cwd, options = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let out = "";
    let err = "";
    let child = null;
    const timeoutMs = options.timeoutMs || LOCAL_TIMEOUT;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const env = Object.assign(
      {},
      globalThis.process && globalThis.process.env || {},
      {
        // 禁止 git 弹出账号密码输入 / 凭据管理器窗口，避免在 Typora 里卡住
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        LC_ALL: "C",
        LANG: "C"
      }
    );
    try {
      child = spawn("git", args, { cwd, env, windowsHide: true });
    } catch (e) {
      finish({ code: -1, out: "", err: String(e && e.message || e) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
      }
      finish({ code: -2, out, err: err || "timeout", timedOut: true, timeoutMs });
    }, timeoutMs);
    if (child.stdout) child.stdout.on("data", (d) => {
      out += String(d);
    });
    if (child.stderr) child.stderr.on("data", (d) => {
      err += String(d);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      const msg = String(e && e.message || e);
      finish({
        code: -1,
        out,
        err: /ENOENT/.test(msg) ? "\u672A\u627E\u5230 git \u547D\u4EE4\uFF0C\u8BF7\u5148\u5B89\u88C5 Git \u5E76\u628A git \u52A0\u5165 PATH" : msg
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code: code == null ? -1 : code, out, err });
    });
  });
}
var GitAutoSyncSettingTab = class extends SettingTab {
  constructor(plugin) {
    super();
    this.plugin = plugin;
  }
  get name() {
    return "Git Auto Sync";
  }
  onshow() {
    this.containerEl.innerHTML = "";
    const p = this.plugin;
    this.addSettingTitle("\u4ED3\u5E93");
    this.addSetting((setting) => {
      setting.addName("\u8FDC\u7A0B\u4ED3\u5E93\u5730\u5740");
      setting.addDescription("\u4F8B\u5982 https://github.com/you/notes.git \u6216 git@github.com:you/notes.git\uFF1B\u7559\u7A7A\u5219\u4F7F\u7528\u672C\u5730\u4ED3\u5E93\u5DF2\u6709\u7684 origin");
      setting.addText((input) => {
        input.type = "text";
        input.value = p.getSettingText("repoUrl");
        input.placeholder = "https://github.com/user/notes.git";
        input.oninput = () => {
          p.settings.set("repoUrl", input.value);
        };
      });
    });
    this.addSetting((setting) => {
      setting.addName("\u672C\u5730\u4ED3\u5E93\u76EE\u5F55");
      setting.addDescription("\u7559\u7A7A\u8868\u793A\u76F4\u63A5\u4F7F\u7528\u5F53\u524D Typora \u6253\u5F00 / \u7B14\u8BB0\u6240\u5728\u7684\u6587\u4EF6\u5939\uFF1B\u76EE\u5F55\u4E0D\u5B58\u5728\u4E14\u586B\u4E86\u4ED3\u5E93\u5730\u5740\u65F6\u4F1A\u81EA\u52A8\u514B\u9686");
      setting.addText((input) => {
        input.type = "text";
        input.value = p.getSettingText("repoPath");
        input.placeholder = "\u7559\u7A7A = \u5F53\u524D\u7B14\u8BB0\u6587\u4EF6\u5939\uFF0C\u4F8B\u5982 D:\\Notes";
        input.oninput = () => {
          p.settings.set("repoPath", input.value);
        };
      });
    });
    this.addSetting((setting) => {
      setting.addName("\u63A8\u9001\u5206\u652F");
      setting.addDescription("\u62C9\u53D6\u548C\u63A8\u9001\u7684\u76EE\u6807\u5206\u652F\uFF1B\u7559\u7A7A\u5219\u4F7F\u7528\u5F53\u524D\u5206\u652F");
      setting.addText((input) => {
        input.type = "text";
        input.value = p.getSettingText("branch");
        input.placeholder = "main";
        input.oninput = () => {
          p.settings.set("branch", input.value);
        };
      });
    });
    this.addSettingTitle("\u540C\u6B65\u8303\u56F4\uFF08\u591A\u6587\u4EF6\u5939\u65F6\u53EA\u540C\u6B65\u5176\u4E2D\u4E00\u90E8\u5206\uFF09");
    this.addSetting((setting) => {
      setting.addName("\u4EC5\u540C\u6B65\u8FD9\u4E9B\u76EE\u5F55 / \u6587\u4EF6");
      setting.addDescription("\u6BCF\u884C\u4E00\u4E2A\uFF0C\u4E5F\u53EF\u7528\u5206\u53F7\u5206\u9694\uFF0C\u8DEF\u5F84\u76F8\u5BF9\u672C\u5730\u4ED3\u5E93\u76EE\u5F55\uFF08\u5982 study-notes\uFF09\uFF1B\u7559\u7A7A\u8868\u793A\u6574\u4E2A\u4ED3\u5E93\u90FD\u540C\u6B65\u3002\u586B\u5199\u540E\uFF0C\u5176\u4ED6\u76EE\u5F55\u4FDD\u5B58\u65F6\u4E0D\u4F1A\u89E6\u53D1\u63D0\u4EA4\u63A8\u9001\uFF0C\u4E5F\u4E0D\u4F1A\u88AB\u63D0\u4EA4");
      setting.addTextArea((el) => {
        el.value = p.getSettingText("syncPaths");
        el.placeholder = "study-notes";
        el.rows = 3;
        el.oninput = () => {
          p.settings.set("syncPaths", el.value);
        };
      });
    });
    this.addSetting((setting) => {
      setting.addName("\u4E0D\u540C\u6B65\u8FD9\u4E9B\u76EE\u5F55 / \u6587\u4EF6");
      setting.addDescription("\u6BCF\u884C\u4E00\u4E2A\uFF0C\u4E5F\u53EF\u7528\u5206\u53F7\u5206\u9694\uFF0C\u8DEF\u5F84\u76F8\u5BF9\u672C\u5730\u4ED3\u5E93\u76EE\u5F55\uFF08\u5982 work\uFF09\uFF1B\u4F18\u5148\u7EA7\u9AD8\u4E8E\u201C\u4EC5\u540C\u6B65\u8FD9\u4E9B\u76EE\u5F55\u201D\u3002\u8FD9\u4E9B\u76EE\u5F55\u4FDD\u5B58\u65F6\u4E0D\u4F1A\u89E6\u53D1\u63A8\u9001\uFF0C\u4E14\u63D0\u4EA4/\u63A8\u9001\u65F6\u4F1A\u88AB\u6392\u9664");
      setting.addTextArea((el) => {
        el.value = p.getSettingText("ignorePaths");
        el.placeholder = "work";
        el.rows = 3;
        el.oninput = () => {
          p.settings.set("ignorePaths", el.value);
        };
      });
    });
    this.addSettingTitle("\u81EA\u52A8\u540C\u6B65");
    this.addSetting((setting) => {
      setting.addName("\u542F\u52A8\u65F6\u81EA\u52A8\u62C9\u53D6");
      setting.addDescription("Typora \u542F\u52A8\u5E76\u52A0\u8F7D\u5B8C\u6210\u540E\uFF0C\u81EA\u52A8\u4ECE\u8FDC\u7A0B\u4ED3\u5E93\u62C9\u53D6\u5230\u76EE\u6807\u5206\u652F");
      setting.addCheckbox({ settings: p.settings, bindingKey: "pullOnStart" });
    });
    this.addSetting((setting) => {
      setting.addName("\u4FDD\u5B58\u65F6\u81EA\u52A8\u63A8\u9001");
      setting.addDescription("\u4FDD\u5B58\u6587\u4EF6\u540E\u81EA\u52A8\u6267\u884C git add / commit / push\uFF0C\u63D0\u4EA4\u4FE1\u606F\u4F7F\u7528\u4E0B\u65B9\u6A21\u677F");
      setting.addCheckbox({ settings: p.settings, bindingKey: "pushOnSave" });
    });
    this.addSetting((setting) => {
      setting.addName("\u63D0\u4EA4\u4FE1\u606F\u6A21\u677F");
      setting.addDescription("\u53EF\u7528\u5360\u4F4D\u7B26\uFF1A{date} {time} {datetime} {filename} {branch}");
      setting.addText((input) => {
        input.type = "text";
        input.value = p.getSettingText("commitMessage");
        input.placeholder = DEFAULT_COMMIT_MESSAGE;
        input.oninput = () => {
          p.settings.set("commitMessage", input.value);
        };
      });
    });
    this.addSetting((setting) => {
      setting.addName("\u4FDD\u5B58\u540E\u5EF6\u8FDF\uFF08\u6BEB\u79D2\uFF09");
      setting.addDescription("\u4FDD\u5B58\u4E8B\u4EF6\u89E6\u53D1\u65F6\u6587\u4EF6\u53EF\u80FD\u5C1A\u672A\u5199\u5B8C\uFF0C\u7B49\u5F85\u4E00\u6BB5\u65F6\u95F4\u518D\u63A8\u9001\uFF1B\u8303\u56F4 200 ~ 60000");
      setting.addInput("number", (input) => {
        input.min = "200";
        input.max = "60000";
        input.step = "100";
        input.value = String(p.settings.get("pushDelay") ?? DEFAULT_SETTINGS.pushDelay);
        input.oninput = () => {
          if (input.value === "") return;
          p.settings.set("pushDelay", clampInt(input.value, 200, 6e4, DEFAULT_SETTINGS.pushDelay));
        };
      });
    });
    this.addSetting((setting) => {
      setting.addName("\u542F\u52A8\u62C9\u53D6\u5EF6\u8FDF\uFF08\u6BEB\u79D2\uFF09");
      setting.addDescription("\u542F\u52A8\u540E\u7B49\u5F85\u591A\u4E45\u518D\u62C9\u53D6\uFF0C\u907F\u514D Typora \u8FD8\u6CA1\u6253\u5F00\u7B14\u8BB0\u6587\u4EF6\u5939\uFF1B\u8303\u56F4 0 ~ 60000");
      setting.addInput("number", (input) => {
        input.min = "0";
        input.max = "60000";
        input.step = "100";
        input.value = String(p.settings.get("startDelay") ?? DEFAULT_SETTINGS.startDelay);
        input.oninput = () => {
          if (input.value === "") return;
          p.settings.set("startDelay", clampInt(input.value, 0, 6e4, DEFAULT_SETTINGS.startDelay));
        };
      });
    });
    this.addSetting((setting) => {
      setting.addName("\u663E\u793A\u901A\u77E5");
      setting.addDescription("\u663E\u793A\u81EA\u52A8\u540C\u6B65\u6210\u529F / \u5DF2\u662F\u6700\u65B0\u7B49\u63D0\u793A\uFF08\u9519\u8BEF\u63D0\u793A\u59CB\u7EC8\u663E\u793A\uFF09");
      setting.addCheckbox({ settings: p.settings, bindingKey: "showNotice" });
    });
    this.addSettingTitle("\u624B\u52A8\u64CD\u4F5C");
    this.addSetting((setting) => {
      setting.addName("\u7ACB\u5373\u540C\u6B65");
      setting.addDescription("\u5148\u62C9\u53D6\u8FDC\u7A0B\u66F4\u65B0\uFF0C\u518D\u63D0\u4EA4\u5E76\u63A8\u9001\u672C\u5730\u66F4\u6539");
      setting.addButton((btn) => {
        btn.textContent = "\u7ACB\u5373\u540C\u6B65";
        btn.onclick = () => {
          p.runManualSync();
        };
      });
    });
  }
};
var GitAutoSyncPlugin = class extends Plugin {
  constructor() {
    super(...arguments);
    this.queue = Promise.resolve();
    this.pushTimer = null;
    this.unloaded = false;
    this.syncing = false;
    this.statusEl = null;
    this.lastErrorMsg = "";
    this.lastErrorAt = 0;
  }
  onload() {
    this.registerSettings(new PluginSettings(this.app, this.manifest, { version: 1 }));
    this.settings.setDefault(DEFAULT_SETTINGS);
    this.registerSettingTab(new GitAutoSyncSettingTab(this));
    try {
      this.statusEl = this.addStatusBarItem({
        position: "right",
        type: "item",
        hint: "Git Auto Sync\uFF1A\u70B9\u51FB\u7ACB\u5373\u540C\u6B65"
      });
      this.statusEl.style.cursor = "pointer";
      this.statusEl.onclick = () => {
        this.runManualSync();
      };
    } catch {
      this.statusEl = null;
    }
    this.refreshIdleStatus();
    this.registerCommand({
      id: "sync-now",
      title: "\u7ACB\u5373\u540C\u6B65\uFF08\u62C9\u53D6 + \u63D0\u4EA4 + \u63A8\u9001\uFF09",
      scope: "global",
      hotkey: "Ctrl+Alt+S",
      callback: () => {
        this.runManualSync();
      }
    });
    this.registerCommand({
      id: "pull",
      title: "\u4ECE\u8FDC\u7A0B\u62C9\u53D6",
      scope: "global",
      callback: () => {
        this.runManualPull();
      }
    });
    this.registerCommand({
      id: "push",
      title: "\u63D0\u4EA4\u5E76\u63A8\u9001\u5230\u8FDC\u7A0B",
      scope: "global",
      hotkey: "Ctrl+Alt+P",
      callback: () => {
        this.runManualPush();
      }
    });
    this.registerCommand({
      id: "init",
      title: "\u521D\u59CB\u5316 / \u5173\u8054\u8FDC\u7A0B\u4ED3\u5E93",
      scope: "global",
      callback: () => {
        this.runInit();
      }
    });
    this.register(this.app.workspace.on("file:will-save", (filePath) => {
      this.onFileWillSave(filePath);
    }));
    try {
      const off = this.settings.onChange("*", () => {
        if (!this.syncing) this.refreshIdleStatus();
      });
      if (typeof off === "function") this.register(off);
    } catch {
    }
    {
      let started = false;
      const schedule = () => {
        if (started || this.unloaded) return;
        if (!this.settings.get("pullOnStart")) return;
        started = true;
        const delay = clampInt(this.settings.get("startDelay"), 0, 6e4, DEFAULT_SETTINGS.startDelay);
        const t = setTimeout(() => {
          this.runStartupPull();
        }, delay);
        this.register(() => clearTimeout(t));
      };
      try {
        const dispose = this.app.on("load", schedule);
        if (typeof dispose === "function") this.register(dispose);
      } catch {
      }
      const fallback = setTimeout(schedule, 5e3);
      this.register(() => clearTimeout(fallback));
    }
    this.register(() => {
      this.unloaded = true;
      if (this.pushTimer) {
        clearTimeout(this.pushTimer);
        this.pushTimer = null;
      }
    });
  }
  // ---- 设置读写 -----------------------------------------------------------
  getSettingText(key) {
    const value = this.settings.get(key);
    return value == null ? "" : String(value);
  }
  getRepoUrl() {
    return this.getSettingText("repoUrl").trim();
  }
  getRepoPathSetting() {
    return this.getSettingText("repoPath").trim();
  }
  getBranchSetting() {
    return this.getSettingText("branch").trim();
  }
  getVaultDir() {
    try {
      const p = this.app.vault && this.app.vault.path;
      return typeof p === "string" ? normalizeLocalPath(p) : "";
    } catch {
      return "";
    }
  }
  getRepoDir() {
    const configured = this.getRepoPathSetting();
    if (configured) return normalizeLocalPath(configured);
    return this.getVaultDir();
  }
  isConfigured() {
    if (this.getRepoUrl()) return true;
    const dir = this.getRepoDir();
    if (!dir) return false;
    return isDir(nodePath.join(dir, ".git")) || isFile(nodePath.join(dir, ".git"));
  }
  // ---- 同步范围 -------------------------------------------------------------
  // 返回保存的文件是否在同步范围内：必须位于本地仓库目录内，
  // 若填写了“仅同步这些目录”则必须位于其中之一，且不能位于“不同步这些目录”中。
  isFileInSyncScope(filePath, repoDir) {
    if (!filePath) return false;
    let file = normalizeLocalPath(filePath);
    if (!nodePath.isAbsolute(file)) file = normalizeLocalPath(nodePath.join(repoDir, file));
    if (!isPathInside(repoDir, file)) return false;
    const ignore = splitScopeEntries(this.getSettingText("ignorePaths")).map((e) => resolveScopePath(e, repoDir));
    for (const abs of ignore) {
      if (isPathInside(abs, file)) return false;
    }
    const include = splitScopeEntries(this.getSettingText("syncPaths")).map((e) => resolveScopePath(e, repoDir));
    if (include.length === 0) return true;
    return include.some((abs) => isPathInside(abs, file));
  }
  // 生成 git pathspec：只包含同步范围内的路径，排除忽略目录（空数组表示范围内没有任何可同步内容）
  async buildScopePathspecs(dir) {
    const include = splitScopeEntries(this.getSettingText("syncPaths")).map((e) => resolveScopePath(e, dir));
    const ignore = splitScopeEntries(this.getSettingText("ignorePaths")).map((e) => resolveScopePath(e, dir));
    const excludeSpecs = [];
    for (const abs of ignore) {
      const same = toComparePath(abs) === toComparePath(dir);
      if (same || isPathInside(abs, dir)) return [];
      if (!isPathInside(dir, abs)) continue;
      const rel = nodePath.relative(dir, abs).replace(/\\/g, "/");
      if (!rel) return [];
      const spec = `:(exclude,literal)${rel}`;
      if (!excludeSpecs.includes(spec)) excludeSpecs.push(spec);
    }
    let includeSpecs = [];
    if (include.length === 0) {
      includeSpecs = ["."];
    } else {
      for (const abs of include) {
        const same = toComparePath(abs) === toComparePath(dir);
        if (same || isPathInside(abs, dir)) {
          includeSpecs = ["."];
          break;
        }
        if (!isPathInside(dir, abs)) continue;
        const rel = nodePath.relative(dir, abs).replace(/\\/g, "/");
        if (!rel) {
          includeSpecs = ["."];
          break;
        }
        let usable = isDir(abs) || isFile(abs);
        if (!usable) {
          const r = await runGit(["ls-files", "-z", "--", rel], dir);
          usable = r.code === 0 && !!r.out;
        }
        if (usable && !includeSpecs.includes(rel)) includeSpecs.push(rel);
      }
      if (includeSpecs.length === 0) return [];
    }
    return [...includeSpecs, ...excludeSpecs];
  }
  // ---- 状态栏 / 通知 -------------------------------------------------------
  notify(message, type = "info", duration = 3e3, force = false) {
    if (!force && (type === "info" || type === "success" || type === "warning")) {
      const show = this.settings.get("showNotice");
      if (show === false) return;
    }
    try {
      new Notice(escapeHtml(message), { type, duration });
    } catch {
      try {
        new Notice(escapeHtml(message), duration);
      } catch {
      }
    }
  }
  timestamp() {
    const d = /* @__PURE__ */ new Date();
    const p = (n) => n < 10 ? "0" + n : "" + n;
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  updateStatus(state, detail = "") {
    if (!this.statusEl) return;
    if (state === "syncing") this.statusEl.textContent = "Git: \u540C\u6B65\u4E2D\u2026";
    else if (state === "ok") this.statusEl.textContent = `Git: \u5DF2\u540C\u6B65 ${this.timestamp()}`;
    else if (state === "error") this.statusEl.textContent = "Git: \u540C\u6B65\u5931\u8D25";
    else if (state === "unconfigured") this.statusEl.textContent = "Git: \u672A\u914D\u7F6E\u4ED3\u5E93";
    else this.statusEl.textContent = "Git: \u5C31\u7EEA";
    try {
      ;
      this.statusEl.title = detail || "Git Auto Sync\uFF1A\u70B9\u51FB\u7ACB\u5373\u540C\u6B65";
    } catch {
    }
  }
  refreshIdleStatus() {
    this.updateStatus(this.isConfigured() ? "idle" : "unconfigured");
  }
  reportError(err, fallbackPrefix, force) {
    let msg = err instanceof Error ? err.message : String(err);
    if (!msg) msg = fallbackPrefix;
    if (msg.startsWith(fallbackPrefix)) {
    } else if (!/^(克隆|拉取|推送|提交|暂存|初始化|无法|未配置|未找到|目录|分支)/.test(msg)) {
      msg = `${fallbackPrefix}\uFF1A${msg}`;
    }
    this.updateStatus("error", msg);
    const now = Date.now();
    if (!force && msg === this.lastErrorMsg && now - this.lastErrorAt < 6e4) {
      this.lastErrorAt = now;
      return;
    }
    this.lastErrorMsg = msg;
    this.lastErrorAt = now;
    this.notify(msg, "error", 8e3, true);
  }
  // ---- 串行队列 -----------------------------------------------------------
  enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => void 0, () => void 0);
    return run;
  }
  // ---- Git 基础操作 -------------------------------------------------------
  async currentBranch(dir) {
    let r = await runGit(["symbolic-ref", "--short", "HEAD"], dir);
    if (r.code === 0) {
      const b = r.out.trim();
      if (b) return b;
    }
    r = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], dir);
    if (r.code === 0) {
      const b = r.out.trim();
      if (b && b !== "HEAD") return b;
    }
    return "";
  }
  async ensureOrigin(dir, url) {
    let r = await runGit(["remote", "get-url", "origin"], dir);
    if (r.code !== 0) {
      r = await runGit(["remote", "add", "origin", url], dir);
      if (r.code !== 0) throw new GitSyncError(describeGitFailure("\u6DFB\u52A0\u8FDC\u7A0B\u4ED3\u5E93 origin \u5931\u8D25", r));
      return;
    }
    if (r.out.trim() !== url) {
      r = await runGit(["remote", "set-url", "origin", url], dir);
      if (r.code !== 0) throw new GitSyncError(describeGitFailure("\u66F4\u65B0\u8FDC\u7A0B\u4ED3\u5E93\u5730\u5740\u5931\u8D25", r));
    }
  }
  async requireOrigin(dir) {
    const r = await runGit(["remote", "get-url", "origin"], dir);
    if (r.code !== 0 || !r.out.trim()) {
      throw new GitSyncError("\u672A\u914D\u7F6E\u8FDC\u7A0B\u4ED3\u5E93\u5730\u5740\uFF0C\u4E14\u672C\u5730\u4ED3\u5E93\u6CA1\u6709 origin \u8FDC\u7A0B\u3002\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u4E2D\u586B\u5199\u201C\u8FDC\u7A0B\u4ED3\u5E93\u5730\u5740\u201D\u3002");
    }
  }
  async ensureBranch(dir, branch) {
    const cur = await this.currentBranch(dir);
    if (cur === branch) return;
    const localExists = (await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], dir)).code === 0;
    let r = null;
    if (localExists) {
      r = await runGit(["checkout", branch], dir);
    } else {
      const remoteExists = (await runGit(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`], dir)).code === 0;
      if (remoteExists) {
        r = await runGit(["checkout", "-b", branch, "--track", `origin/${branch}`], dir);
        if (r.code !== 0) r = await runGit(["checkout", branch], dir);
      } else {
        const hasHead = (await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], dir)).code === 0;
        if (hasHead) {
          r = await runGit(["checkout", "-b", branch], dir);
        } else {
          r = await runGit(["symbolic-ref", "HEAD", `refs/heads/${branch}`], dir);
        }
      }
    }
    if (r && r.code !== 0) {
      throw new GitSyncError(describeGitFailure(`\u65E0\u6CD5\u5207\u6362\u5230\u5206\u652F ${branch}\uFF08\u8BF7\u5148\u63D0\u4EA4\u6216\u6E05\u7406\u51B2\u7A81\u6587\u4EF6\uFF09`, r));
    }
  }
  async restoreDeletedTrackedFiles(dir) {
    const r = await runGit(["ls-files", "-z", "--deleted"], dir);
    if (r.code !== 0 || !r.out) return;
    const files = r.out.split("\0").filter(Boolean);
    for (let i = 0; i < files.length; i += 80) {
      const chunk = files.slice(i, i + 80);
      await runGit(["checkout", "--", ...chunk], dir);
    }
  }
  // ---- 仓库初始化与校验 ----------------------------------------------------
  async initRepo(dir, url, branch) {
    validateBranch(branch);
    let r = await runGit(["init"], dir);
    if (r.code !== 0) throw new GitSyncError(describeGitFailure("\u521D\u59CB\u5316 Git \u4ED3\u5E93\u5931\u8D25", r));
    await runGit(["symbolic-ref", "HEAD", `refs/heads/${branch}`], dir);
    r = await runGit(["remote", "add", "origin", url], dir);
    if (r.code !== 0) {
      r = await runGit(["remote", "set-url", "origin", url], dir);
      if (r.code !== 0) throw new GitSyncError(describeGitFailure("\u5173\u8054\u8FDC\u7A0B\u4ED3\u5E93\u5931\u8D25", r));
    }
    r = await runGit(
      ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
      dir,
      { timeoutMs: NET_TIMEOUT }
    );
    if (r.code === 0) {
      const c = await runGit(["checkout", "-B", branch, `origin/${branch}`], dir);
      if (c.code !== 0) {
        await runGit(["symbolic-ref", "HEAD", `refs/heads/${branch}`], dir);
        const r2 = await runGit(["reset", "--mixed", `origin/${branch}`], dir);
        if (r2.code !== 0) throw new GitSyncError(describeGitFailure("\u521D\u59CB\u5316\u4ED3\u5E93\u5931\u8D25", r2));
        await this.restoreDeletedTrackedFiles(dir);
        this.notify(
          "\u521D\u59CB\u5316\uFF1A\u68C0\u6D4B\u5230\u672C\u5730\u4E0E\u8FDC\u7AEF\u5B58\u5728\u540C\u540D\u6587\u4EF6\uFF0C\u5DF2\u4FDD\u7559\u672C\u5730\u6587\u4EF6\uFF1B\u5DEE\u5F02\u5C06\u5728\u4E0B\u6B21\u4FDD\u5B58\u63A8\u9001\u65F6\u63D0\u4EA4\u3002",
          "warning",
          6e3,
          true
        );
      }
      return;
    }
    if (isBranchNotFoundError(r)) {
      return;
    }
    throw new GitSyncError(describeGitFailure("\u62C9\u53D6\u8FDC\u7A0B\u5206\u652F\u5931\u8D25", r));
  }
  async ensureRepo() {
    const dir = this.getRepoDir();
    if (!dir) {
      throw new GitSyncError("\u672A\u627E\u5230\u672C\u5730\u4ED3\u5E93\u76EE\u5F55\uFF1A\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u4E2D\u586B\u5199\u201C\u672C\u5730\u4ED3\u5E93\u76EE\u5F55\u201D\uFF0C\u6216\u5148\u6253\u5F00\u4E00\u4E2A Typora \u7B14\u8BB0\u6587\u4EF6\u5939");
    }
    const url = this.getRepoUrl();
    if (url.startsWith("-")) throw new GitSyncError("\u8FDC\u7A0B\u4ED3\u5E93\u5730\u5740\u4E0D\u5408\u6CD5");
    const branchSetting = this.getBranchSetting();
    if (branchSetting) validateBranch(branchSetting);
    const gitMarker = nodePath.join(dir, ".git");
    const hasGit = isDir(gitMarker) || isFile(gitMarker);
    if (!isDir(dir)) {
      if (!url) throw new GitSyncError(`\u672C\u5730\u76EE\u5F55\u4E0D\u5B58\u5728\uFF1A${dir}\u3002\u8BF7\u586B\u5199\u201C\u8FDC\u7A0B\u4ED3\u5E93\u5730\u5740\u201D\u4EE5\u81EA\u52A8\u514B\u9686\uFF0C\u6216\u68C0\u67E5\u201C\u672C\u5730\u4ED3\u5E93\u76EE\u5F55\u201D\u3002`);
      const parent = nodePath.dirname(dir);
      ensureDir(parent);
      const cloneBranch = branchSetting || DEFAULT_BRANCH;
      let r = await runGit(["clone", "--branch", cloneBranch, url, dir], parent, { timeoutMs: NET_TIMEOUT });
      if (r.code !== 0 && isBranchNotFoundError(r)) {
        r = await runGit(["clone", url, dir], parent, { timeoutMs: NET_TIMEOUT });
      }
      if (r.code !== 0) throw new GitSyncError(describeGitFailure("\u514B\u9686\u8FDC\u7A0B\u4ED3\u5E93\u5931\u8D25", r));
    }
    if (!hasGit && !(isDir(gitMarker) || isFile(gitMarker))) {
      if (!url) throw new GitSyncError(`\u76EE\u5F55\u4E0D\u662F Git \u4ED3\u5E93\uFF1A${dir}\u3002\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u4E2D\u586B\u5199\u201C\u8FDC\u7A0B\u4ED3\u5E93\u5730\u5740\u201D\u3002`);
      await this.initRepo(dir, url, branchSetting || DEFAULT_BRANCH);
    } else {
      if (url) await this.ensureOrigin(dir, url);
      else await this.requireOrigin(dir);
    }
    let branch = branchSetting;
    if (!branch) branch = await this.currentBranch(dir);
    if (!branch) branch = DEFAULT_BRANCH;
    validateBranch(branch);
    await this.ensureBranch(dir, branch);
    return { dir, branch };
  }
  // ---- 拉取 ---------------------------------------------------------------
  async doPull() {
    const { dir, branch } = await this.ensureRepo();
    const hasHead = (await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], dir)).code === 0;
    if (!hasHead) {
      const f = await runGit(
        ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
        dir,
        { timeoutMs: NET_TIMEOUT }
      );
      if (f.code === 0) {
        const c = await runGit(["checkout", "-B", branch, `origin/${branch}`], dir);
        if (c.code !== 0) {
          await runGit(["symbolic-ref", "HEAD", `refs/heads/${branch}`], dir);
          const r2 = await runGit(["reset", "--mixed", `origin/${branch}`], dir);
          if (r2.code !== 0) throw new GitSyncError(describeGitFailure("\u62C9\u53D6\u5931\u8D25", r2));
          await this.restoreDeletedTrackedFiles(dir);
          return { changed: true, message: `\u5DF2\u62C9\u53D6 origin/${branch} \u7684\u5185\u5BB9\uFF08\u672C\u5730\u540C\u540D\u6587\u4EF6\u5DF2\u4FDD\u7559\uFF09`, branch };
        }
        return { changed: true, message: `\u5DF2\u62C9\u53D6 origin/${branch} \u7684\u5185\u5BB9`, branch };
      }
      if (isBranchNotFoundError(f)) {
        return { changed: false, message: "\u4ED3\u5E93\u5C1A\u65E0\u63D0\u4EA4\uFF0C\u8DF3\u8FC7\u62C9\u53D6", branch };
      }
      throw new GitSyncError(describeGitFailure("\u62C9\u53D6\u8FDC\u7A0B\u4ED3\u5E93\u5931\u8D25", f));
    }
    const r = await runGit(
      ["pull", "--rebase", "--autostash", "origin", branch],
      dir,
      { timeoutMs: NET_TIMEOUT }
    );
    if (r.code !== 0) {
      if (isBranchNotFoundError(r)) {
        return { changed: false, message: `\u8FDC\u7A0B\u5206\u652F ${branch} \u5C1A\u4E0D\u5B58\u5728\uFF0C\u8DF3\u8FC7\u62C9\u53D6`, branch };
      }
      await runGit(["rebase", "--abort"], dir);
      throw new GitSyncError(describeGitFailure("\u62C9\u53D6\u5931\u8D25\uFF08\u53EF\u80FD\u5B58\u5728\u51B2\u7A81\uFF09", r));
    }
    const text = `${r.out}
${r.err}`;
    const upToDate = /Already up[ -]to[ -]date/i.test(text) || /已经是最新/.test(text);
    return {
      changed: !upToDate,
      message: upToDate ? "\u5DF2\u662F\u6700\u65B0" : `\u5DF2\u62C9\u53D6 origin/${branch} \u7684\u6700\u65B0\u5185\u5BB9`,
      branch
    };
  }
  // ---- 提交并推送 ----------------------------------------------------------
  renderCommitMessage(filename, branch) {
    const now = /* @__PURE__ */ new Date();
    const p = (n) => n < 10 ? "0" + n : "" + n;
    const date = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
    const time = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
    const file = filename ? nodePath.basename(filename, nodePath.extname(filename)) : "";
    const tpl = this.getSettingText("commitMessage").trim() || DEFAULT_COMMIT_MESSAGE;
    const msg = tpl.replace(/\{date\}/g, date).replace(/\{time\}/g, time).replace(/\{datetime\}/g, `${date} ${time}`).replace(/\{filename\}/g, file).replace(/\{branch\}/g, branch).replace(/[\r\n]+/g, " ").trim();
    return msg || `update: ${date} ${time}`;
  }
  async doPush(filename) {
    const { dir, branch } = await this.ensureRepo();
    const specs = await this.buildScopePathspecs(dir);
    if (specs.length === 0) {
      return { pushed: false, committed: false, message: "\u540C\u6B65\u8303\u56F4\u5185\u6CA1\u6709\u9700\u8981\u63A8\u9001\u7684\u66F4\u6539", branch };
    }
    let r = await runGit(["add", "-A", "--", ...specs], dir);
    if (r.code !== 0) throw new GitSyncError(describeGitFailure("\u6682\u5B58\u66F4\u6539\u5931\u8D25", r));
    const diffCached = await runGit(["diff", "--cached", "--quiet", "--", ...specs], dir);
    const hasStaged = diffCached.code === 1;
    const remoteRefExists = (await runGit(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`], dir)).code === 0;
    let ahead = 0;
    if (remoteRefExists) {
      const ar = await runGit(["rev-list", "--count", `refs/remotes/origin/${branch}..HEAD`], dir);
      if (ar.code === 0) ahead = parseInt(ar.out.trim(), 10) || 0;
    } else {
      const hasHead = (await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], dir)).code === 0;
      ahead = hasHead ? 1 : 0;
    }
    if (!hasStaged && ahead === 0) {
      return { pushed: false, committed: false, message: "\u6CA1\u6709\u9700\u8981\u63A8\u9001\u7684\u66F4\u6539", branch };
    }
    let committed = false;
    if (hasStaged) {
      const msg = this.renderCommitMessage(filename, branch);
      r = await runGit(["commit", "-m", msg, "--", ...specs], dir);
      if (r.code === 0) {
        committed = true;
      } else if (!/nothing to commit|no changes added to commit/i.test(`${r.err}
${r.out}`)) {
        throw new GitSyncError(describeGitFailure("\u63D0\u4EA4\u66F4\u6539\u5931\u8D25", r));
      }
    }
    if (!committed && ahead === 0) {
      return { pushed: false, committed: false, message: "\u6CA1\u6709\u9700\u8981\u63A8\u9001\u7684\u66F4\u6539", branch };
    }
    const pushArgs = ["push", "origin", `HEAD:refs/heads/${branch}`];
    r = await runGit(pushArgs, dir, { timeoutMs: NET_TIMEOUT });
    if (r.code !== 0 && isPushRejected(r)) {
      const pull = await runGit(
        ["pull", "--rebase", "--autostash", "origin", branch],
        dir,
        { timeoutMs: NET_TIMEOUT }
      );
      if (pull.code === 0) {
        r = await runGit(pushArgs, dir, { timeoutMs: NET_TIMEOUT });
      } else {
        await runGit(["rebase", "--abort"], dir);
        throw new GitSyncError(describeGitFailure("\u63A8\u9001\u88AB\u62D2\u7EDD\uFF0C\u62C9\u53D6\u5408\u5E76\u5931\u8D25\uFF08\u53EF\u80FD\u5B58\u5728\u51B2\u7A81\uFF09", pull));
      }
    }
    if (r.code !== 0) {
      if (/Everything up-to-date/i.test(`${r.err}
${r.out}`)) {
        return { pushed: false, committed, message: "\u8FDC\u7A0B\u5DF2\u662F\u6700\u65B0\uFF0C\u65E0\u9700\u63A8\u9001", branch };
      }
      throw new GitSyncError(describeGitFailure("\u63A8\u9001\u5230\u8FDC\u7A0B\u4ED3\u5E93\u5931\u8D25", r));
    }
    return {
      pushed: true,
      committed,
      message: committed ? `\u5DF2\u63D0\u4EA4\u5E76\u63A8\u9001\u5230 origin/${branch}` : `\u5DF2\u63A8\u9001\u672C\u5730\u63D0\u4EA4\u5230 origin/${branch}`,
      branch
    };
  }
  // ---- 启动 / 保存触发 -----------------------------------------------------
  onFileWillSave(filePath) {
    if (this.unloaded) return;
    if (!this.settings.get("pushOnSave")) return;
    if (!this.isConfigured()) return;
    if (filePath) {
      const dir = this.getRepoDir();
      if (!dir || !this.isFileInSyncScope(filePath, dir)) return;
    }
    this.pendingFile = filePath || this.pendingFile;
    const delay = clampInt(this.settings.get("pushDelay"), 200, 6e4, DEFAULT_SETTINGS.pushDelay);
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      const file = this.pendingFile;
      this.pendingFile = void 0;
      this.enqueue(() => this.autoPush(file));
    }, delay);
  }
  runStartupPull() {
    if (this.unloaded) return;
    if (!this.isConfigured()) return;
    this.enqueue(async () => {
      if (this.unloaded) return;
      this.syncing = true;
      this.updateStatus("syncing");
      try {
        const res = await this.doPull();
        this.updateStatus("ok", res.message);
        if (res.changed || /已是最新|跳过拉取/.test(res.message)) {
          this.notify(`Git\uFF1A${res.message}`, "info", 2500);
        }
      } catch (e) {
        this.reportError(e, "\u542F\u52A8\u65F6\u62C9\u53D6\u5931\u8D25", false);
      } finally {
        this.syncing = false;
      }
    });
  }
  async autoPush(filename) {
    if (this.unloaded) return;
    this.syncing = true;
    this.updateStatus("syncing");
    try {
      const res = await this.doPush(filename);
      if (res.pushed) {
        this.lastErrorMsg = "";
        this.updateStatus("ok", res.message);
        this.notify(`Git\uFF1A${res.message}`, "success", 2200);
      } else {
        this.updateStatus("ok", res.message);
      }
    } catch (e) {
      this.reportError(e, "\u81EA\u52A8\u63A8\u9001\u5931\u8D25", false);
    } finally {
      this.syncing = false;
    }
  }
  // ---- 手动命令 -----------------------------------------------------------
  runManualSync() {
    if (this.syncing) {
      this.notify("Git\uFF1A\u6B63\u5728\u540C\u6B65\u4E2D\uFF0C\u8BF7\u7A0D\u5019\u2026", "info", 2e3, true);
      return;
    }
    this.enqueue(async () => {
      if (this.unloaded) return;
      this.syncing = true;
      this.updateStatus("syncing");
      try {
        const pull = await this.doPull();
        const push = await this.doPush();
        this.updateStatus("ok", `${pull.message}\uFF1B${push.message}`);
        this.lastErrorMsg = "";
        const changed = pull.changed || push.pushed;
        this.notify(
          `Git \u540C\u6B65\u5B8C\u6210\uFF1A${pull.message}\uFF1B${push.message}`,
          changed ? "success" : "info",
          3200,
          true
        );
      } catch (e) {
        this.reportError(e, "\u540C\u6B65\u5931\u8D25", true);
      } finally {
        this.syncing = false;
      }
    });
  }
  runManualPull() {
    this.enqueue(async () => {
      if (this.unloaded) return;
      this.syncing = true;
      this.updateStatus("syncing");
      try {
        const res = await this.doPull();
        this.updateStatus("ok", res.message);
        this.lastErrorMsg = "";
        this.notify(`Git\uFF1A${res.message}`, res.changed ? "success" : "info", 2800, true);
      } catch (e) {
        this.reportError(e, "\u62C9\u53D6\u5931\u8D25", true);
      } finally {
        this.syncing = false;
      }
    });
  }
  runManualPush() {
    this.enqueue(async () => {
      if (this.unloaded) return;
      this.syncing = true;
      this.updateStatus("syncing");
      try {
        const res = await this.doPush();
        this.updateStatus("ok", res.message);
        this.lastErrorMsg = "";
        this.notify(`Git\uFF1A${res.message}`, res.pushed ? "success" : "info", 2800, true);
      } catch (e) {
        this.reportError(e, "\u63A8\u9001\u5931\u8D25", true);
      } finally {
        this.syncing = false;
      }
    });
  }
  runInit() {
    this.enqueue(async () => {
      if (this.unloaded) return;
      this.syncing = true;
      this.updateStatus("syncing");
      try {
        const { dir, branch } = await this.ensureRepo();
        this.updateStatus("ok", `\u4ED3\u5E93\u5DF2\u5C31\u7EEA\uFF1A${dir}\uFF08\u5206\u652F ${branch}\uFF09`);
        this.lastErrorMsg = "";
        this.notify(`Git \u4ED3\u5E93\u5DF2\u5C31\u7EEA\uFF1A\u5206\u652F ${branch}\uFF0C\u76EE\u5F55 ${dir}`, "success", 4e3, true);
      } catch (e) {
        this.reportError(e, "\u521D\u59CB\u5316\u4ED3\u5E93\u5931\u8D25", true);
      } finally {
        this.syncing = false;
      }
    });
  }
};
export {
  GitAutoSyncPlugin as default
};
