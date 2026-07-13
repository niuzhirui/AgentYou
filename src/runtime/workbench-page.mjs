export function workbenchPageHtml({ tokenConfigured }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AgentYou 工作台</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #eef2f1;
      --panel: #ffffff;
      --panel-soft: #f8faf9;
      --ink: #142124;
      --muted: #657579;
      --line: #d9e2e0;
      --line-soft: #edf2f1;
      --teal: #1f756f;
      --teal-soft: #e5f2f0;
      --green: #12805c;
      --green-soft: #e5f5ef;
      --amber: #b56c09;
      --amber-soft: #fff3dc;
      --red: #b3261e;
      --red-soft: #fdebea;
      --shadow: 0 16px 42px rgba(24, 41, 43, 0.08);
    }
    * { box-sizing: border-box; }
    html { overflow-anchor: none; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--ink);
      letter-spacing: 0;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 5;
      border-bottom: 1px solid var(--line);
      background: rgba(238, 242, 241, 0.94);
      backdrop-filter: blur(12px);
    }
    body.desktop-mode header {
      display: none;
    }
    body.desktop-mode main {
      padding: 8px;
    }
    .topbar {
      width: min(1180px, 100%);
      margin: 0 auto;
      padding: 7px 14px;
      display: flex;
      justify-content: space-between;
      gap: 14px;
      align-items: center;
    }
    .topbar > div:first-child {
      display: flex;
      align-items: center;
      min-height: 32px;
    }
    h1 {
      margin: 0;
      font-size: 18px;
      line-height: 1;
      font-weight: 760;
    }
    h2 {
      margin: 0;
      font-size: 14px;
      line-height: 1.2;
      font-weight: 760;
      color: #263538;
    }
    .sub {
      margin-top: 5px;
      color: var(--muted);
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    main {
      width: min(1180px, 100%);
      margin: 0 auto;
      padding: 10px 14px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(12, minmax(0, 1fr));
      gap: 6px;
    }
    section {
      grid-column: span 12;
      min-width: 0;
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 14px;
      box-shadow: var(--shadow);
      scroll-margin-top: 82px;
    }
    .overview {
      background: #fbfcfc;
      padding: 12px 14px;
    }
    .overview > h2, .group-section > h2 { margin-bottom: 10px; }
    .overview-info {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 7px;
    }
    .group-section {
      box-shadow: var(--shadow);
    }
    .mini {
      min-height: 36px;
      border: 1px solid var(--line-soft);
      border-radius: 7px;
      padding: 6px 8px;
      background: var(--panel-soft);
      overflow: hidden;
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 12px;
      align-items: center;
    }
    .mini-label {
      color: var(--ink);
      font-size: 14px;
      font-weight: 730;
    }
    .mini-value {
      color: var(--muted);
      font-size: 14px;
      font-weight: 400;
      overflow-wrap: anywhere;
      text-align: right;
    }
    .row {
      display: grid;
      grid-template-columns: minmax(96px, 0.3fr) minmax(0, 1fr);
      gap: 10px;
      padding: 7px 0;
      border-top: 1px solid var(--line-soft);
      font-size: 13px;
    }
    .row:first-of-type { border-top: 0; padding-top: 0; }
    .k { color: var(--muted); }
    .v { overflow-wrap: anywhere; }
    .pill {
      display: inline-flex;
      align-items: center;
      min-height: 22px;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--teal-soft);
      color: var(--teal);
      font-size: 12px;
      font-weight: 700;
      margin: 0 4px 4px 0;
    }
    .summary-error {
      color: var(--red);
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .drawer-stack, .list, .artifact-list {
      display: grid;
      gap: 10px;
    }
    .inner-details {
      border: 1px solid var(--line-soft);
      border-radius: 8px;
      background: var(--panel-soft);
      overflow: hidden;
    }
    .inner-details > summary {
      min-height: 48px;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
      padding: 10px;
      cursor: pointer;
      list-style: none;
      font-size: 13px;
      font-weight: 730;
    }
    .inner-details > summary::-webkit-details-marker { display: none; }
    .inner-details[open] > summary {
      border-bottom: 1px solid var(--line-soft);
      background: #ffffff;
    }
    .overview-info .inner-details > summary {
      grid-template-columns: auto minmax(0, 1fr);
      min-height: 36px;
      padding: 6px 8px;
    }
    .overview-info .inner-details > summary > span:first-child {
      color: var(--ink);
      font-size: 14px;
      font-weight: 730;
    }
    .overview-info .inner-details > summary > span.meta {
      margin-top: 0;
      color: var(--muted);
      font-size: 14px;
      font-weight: 400;
      text-align: right;
    }
    .overview-info .inner-details[open] {
      grid-column: 1 / -1;
    }
    .inner-body {
      padding: 10px;
    }
    .artifact, .item {
      border: 1px solid var(--line-soft);
      border-radius: 8px;
      background: var(--panel-soft);
      overflow: hidden;
      font-size: 13px;
    }
    .item {
      padding: 10px;
    }
    .job-line {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
    }
    .job-line-summary {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
      width: 100%;
    }
    .relationship-list {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 8px;
      margin-top: 10px;
    }
    .relationship-card {
      min-width: 0;
      border: 1px solid var(--line-soft);
      border-radius: 8px;
      background: #ffffff;
      overflow: hidden;
    }
    .relationship-card > summary {
      position: relative;
      padding: 10px 34px 10px 10px;
      cursor: pointer;
      list-style: none;
    }
    .relationship-card > summary::-webkit-details-marker {
      display: none;
    }
    .relationship-card > summary::after {
      content: "›";
      position: absolute;
      right: 13px;
      top: 50%;
      color: var(--muted);
      font-size: 19px;
      transform: translateY(-50%);
      transition: transform 0.15s ease;
    }
    .relationship-card[open] > summary::after {
      transform: translateY(-50%) rotate(90deg);
    }
    .relationship-head {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
    }
    .relationship-relation {
      margin-top: 7px;
      color: var(--ink);
      line-height: 1.55;
    }
    .relationship-event {
      padding: 9px 10px 10px;
      border-top: 1px solid var(--line-soft);
      color: var(--muted);
      line-height: 1.55;
    }
    .job-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: var(--green);
      box-shadow: 0 0 0 5px rgba(18, 128, 92, 0.12);
    }
    .job-dot.warn {
      background: var(--amber);
      box-shadow: 0 0 0 5px rgba(181, 108, 9, 0.14);
    }
    .job-dot.bad {
      background: var(--red);
      box-shadow: 0 0 0 5px rgba(179, 38, 30, 0.12);
    }
    .artifact-status {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
    }
    .artifact-status .meta {
      display: block;
    }
    .artifact-head {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 10px;
      padding: 10px;
      border-bottom: 1px solid var(--line-soft);
      font-size: 13px;
    }
    .artifact-body {
      max-height: 420px;
      overflow: auto;
      padding: 10px;
      font-size: 12px;
      line-height: 1.7;
      background: #ffffff;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .meta {
      margin-top: 3px;
      color: var(--muted);
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .muted { color: var(--muted); }
    .ok { color: var(--green); }
    .warn { color: var(--amber); }
    .bad { color: var(--red); }
    button {
      min-height: 36px;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: var(--panel);
      color: var(--ink);
      padding: 0 12px;
      font-size: 14px;
      white-space: nowrap;
    }
    button.primary {
      border-color: var(--teal);
      background: var(--teal);
      color: #fff;
    }
    button.ghost {
      background: transparent;
    }
    input, select {
      width: 100%;
      min-height: 40px;
      border: 1px solid var(--line);
      border-radius: 7px;
      padding: 0 10px;
      font-size: 15px;
      background: #fff;
    }
    input[type="checkbox"] {
      width: 18px;
      min-height: 18px;
      height: 18px;
      padding: 0;
      accent-color: var(--teal);
    }
    input[type="range"] {
      min-height: 24px;
      padding: 0;
      accent-color: var(--teal);
    }
    .config-form {
      display: grid;
      gap: 10px;
    }
    .provider-form-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }
    .provider-form {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px;
      align-items: end;
      padding: 9px;
      border: 1px solid var(--line-soft);
      border-radius: 8px;
      background: #ffffff;
    }
    .provider-form label {
      min-width: 0;
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 5px;
      align-items: center;
      font-size: 13px;
      font-weight: 730;
    }
    .provider-actions {
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .provider-actions [data-save-status] {
      min-width: 0;
      margin: 0;
    }
    .heartbeat-overall {
      margin-bottom: 9px;
      padding: 9px 10px;
      border-radius: 8px;
      background: var(--teal-soft);
      color: var(--teal);
      font-size: 13px;
      font-weight: 700;
    }
    .heartbeat-flow {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 7px;
      margin-bottom: 12px;
    }
    .heartbeat-step {
      min-width: 0;
      padding: 9px;
      border: 1px solid var(--line-soft);
      border-radius: 8px;
      background: #ffffff;
    }
    .heartbeat-step-head {
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 13px;
      font-weight: 740;
    }
    .heartbeat-step-number {
      width: 20px;
      height: 20px;
      display: inline-grid;
      place-items: center;
      flex: 0 0 auto;
      border-radius: 50%;
      background: var(--teal-soft);
      color: var(--teal);
      font-size: 11px;
    }
    .heartbeat-step-state {
      margin-left: auto;
      color: var(--green);
      font-size: 11px;
    }
    .heartbeat-step.skip .heartbeat-step-state { color: var(--muted); }
    .heartbeat-step.active .heartbeat-step-state { color: var(--teal); }
    .heartbeat-step.bad .heartbeat-step-state { color: var(--red); }
    .heartbeat-step-detail {
      margin-top: 7px;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.55;
      overflow-wrap: anywhere;
    }
    .subsection-title {
      margin: 2px 0 8px;
      font-size: 13px;
      font-weight: 740;
    }
    .control-row {
      display: grid;
      grid-template-columns: minmax(92px, 0.55fr) minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
      font-size: 13px;
    }
    .control-row > span:first-child {
      font-weight: 730;
    }
    .control-value {
      min-width: 42px;
      text-align: right;
      color: var(--muted);
      font-size: 12px;
    }
    .control-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      justify-content: flex-end;
    }
    .inline-save-row {
      display: grid;
      grid-template-columns: minmax(92px, 0.55fr) minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
      font-size: 13px;
    }
    .inline-save-row > span:first-child {
      font-weight: 730;
    }
    .inline-save-row button {
      min-height: 40px;
    }
    .inline-save-status {
      grid-column: 2 / 4;
      min-height: 16px;
      text-align: right;
    }
    .login {
      width: min(420px, 100%);
      margin: 32px auto;
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 16px;
      box-shadow: var(--shadow);
    }
    .actions {
      display: flex;
      gap: 8px;
      align-items: center;
      margin-top: 12px;
    }
    .topbar .actions {
      margin-top: 0;
    }
    .topbar button {
      min-height: 32px;
    }
    pre {
      white-space: pre-wrap;
      margin: 0;
      font: inherit;
    }
    @media (max-width: 860px) {
      main { padding: 10px; }
      .topbar { align-items: center; }
      .overview-info { grid-template-columns: 1fr; }
      .provider-form-grid { grid-template-columns: 1fr; }
      .heartbeat-flow { grid-template-columns: 1fr; }
      .row { grid-template-columns: 1fr; gap: 3px; }
      .job-id { display: none; }
    }
  </style>
</head>
<body>
  <header>
    <div class="topbar">
      <div>
        <h1>AgentYou 工作台</h1>
        <div id="subtitle" class="sub" hidden></div>
      </div>
      <div class="actions">
        <button id="refreshButton" class="ghost" type="button">刷新</button>
      </div>
    </div>
  </header>
  <main>
    <div id="login" class="login" hidden>
      <h2>访问 token</h2>
      <input id="tokenInput" type="password" autocomplete="current-password" placeholder="AGENTYOU_WORKBENCH_TOKEN">
      <div class="actions">
        <button id="loginButton" class="primary" type="button">进入</button>
        <span id="loginError" class="muted"></span>
      </div>
    </div>
    <div id="setup" class="login" hidden>
      <h2>需要配置 token</h2>
      <div class="muted">公网入口启用前需要设置 AGENTYOU_WORKBENCH_TOKEN，并重启 AgentYou daemon。</div>
    </div>
    <div id="app" class="grid" hidden></div>
  </main>
  <script>
    const tokenConfigured = ${tokenConfigured ? "true" : "false"};
    const app = document.querySelector("#app");
    const login = document.querySelector("#login");
    const setup = document.querySelector("#setup");
    const subtitle = document.querySelector("#subtitle");
    const tokenInput = document.querySelector("#tokenInput");
    const loginButton = document.querySelector("#loginButton");
    const loginError = document.querySelector("#loginError");
    const refreshButton = document.querySelector("#refreshButton");
    const warningSeenPrefix = "agentyou.workbench.warningSeen.";
    const openStateStorageKey = "agentyou.workbench.openState.v1";
    const desktopMode = new URLSearchParams(window.location.search).get("desktop") === "1";
    document.body.classList.toggle("desktop-mode", desktopMode);
    let currentWarningSignatures = {};
    let latestData = null;
    let summaryRequestSequence = 0;

    function esc(value) {
      return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
      }[ch]));
    }
    function row(k, v) {
      return '<div class="row"><div class="k">' + esc(k) + '</div><div class="v">' + v + '</div></div>';
    }
    function empty(text) {
      return '<div class="item muted">' + esc(text) + '</div>';
    }
    function list(items, render, emptyText = "暂无") {
      return '<div class="list">' + (items && items.length ? items.map(render).join("") : empty(emptyText)) + '</div>';
    }
    function stateClass(state) {
      return state === "ok" ? "ok" : state === "warn" ? "warn" : "bad";
    }
    function section(id, title, body, cls = "") {
      return '<section id="' + esc(id) + '" class="' + esc(cls) + '"><h2>' + esc(title) + '</h2>' + body + '</section>';
    }
    function hasWarnings(items) {
      return Array.isArray(items) && items.length > 0;
    }
    function stableHash(value) {
      let hash = 5381;
      for (const ch of String(value || "")) hash = ((hash << 5) + hash) ^ ch.charCodeAt(0);
      return (hash >>> 0).toString(36);
    }
    function warningSeen(panel, signature) {
      if (!signature) return false;
      return localStorage.getItem(warningSeenPrefix + panel) === stableHash(signature);
    }
    function markWarningSeen(panel) {
      const signature = currentWarningSignatures[panel];
      if (!signature) return false;
      localStorage.setItem(warningSeenPrefix + panel, stableHash(signature));
      return true;
    }
    function visibleState(panel, state, signature) {
      return state === "warn" && warningSeen(panel, signature) ? "ok" : state;
    }
    function stageName(stage) {
      const map = {
        xhs: "小红书素材",
        base: "基础生活素材",
        lifePlan: "优今日计划",
        userPlan: "用户今日计划",
        dailyLog: "昨日小记",
        pipeline: "日常流水线",
      };
      return map[String(stage || "")] || String(stage || "运行阶段");
    }
    function jobDisplayName(item) {
      const jobId = String(item?.jobId || "").trim();
      const name = String(item?.name || "").trim();
      const map = {
        "lutopia-morning": "Lutopia 早间巡游",
        "chat.styleReview.refresh": "聊天风格复盘",
        "chat.careHooks.refresh": "关心点刷新",
        "daily.pipeline.morning": "每日计划和小记",
        "heartbeat.tick": "优的心跳",
        "news.morning": "早间新闻",
        "weather-morning": "早间天气",
        "tool.tasks": "后台工具任务",
        "outbox.weixin.retry": "微信投递失败重试",
        "user.currentState.refresh": "用户当前状态摘要",
      };
      if (map[jobId]) return map[jobId];
      if (name === "Lutopia morning tour") return "Lutopia 早间巡游";
      if (name) return name;
      return "";
    }
    function eventTitle(item) {
      const event = String(item?.event || "").trim();
      const jobName = jobDisplayName(item);
      if (event === "scheduler_job_failed") return jobName ? jobName + "失败" : "计划任务执行失败";
      if (event === "capability_failed" && item?.capabilityId === "image.generate") return "生图能力：模型调用失败";
      const map = {
        local_api_request_failed: "本地接口请求失败",
        scheduler_failed: "调度器异常",
        daily_pipeline_failed: "每日计划流水线失败",
        promise_check_async_failed: "Promise 检查失败",
        promise_check_queue_failed: "Promise 检查排队失败",
        promise_due_image_attempt_failed: "承诺兑现：生图尝试失败",
        active_chat_image_failed: "主动聊天：生图失败",
        image_tool_task_retry_queued: "生图任务：失败后已排队重试",
        zhihu_summary_job_failed: "知乎摘要任务失败",
        article_url_resolve_failed: "文章地址解析失败",
        article_text_failed: "文章正文读取失败",
        rss_failed: "RSS 读取失败",
        model_failed_using_titles: "模型调用失败，已改用标题",
        codex_chrome_summary_parse_failed: "Codex Chrome 摘要解析失败",
        codex_chrome_summary_read_failed: "Codex Chrome 摘要读取失败",
      };
      return map[event] || jobName || "运行事件";
    }
    function humanMessage(value) {
      const text = String(value || "").trim();
      if (!text) return "";
      const dropped = text.match(/dropped\\s+(\\d+)\\s+invalid or overflow plan items/i);
      if (dropped) return "计划里有 " + dropped[1] + " 条时间不合法或超出范围，已丢弃。";
      if (/xhs stage failed/i.test(text) && /timeout|aborted/i.test(text)) return "小红书素材阶段超时，今日计划已跳过小红书内容。";
      if (/xhs stage failed/i.test(text)) return "小红书素材阶段失败，今日计划已跳过小红书内容。";
      if (/temporary image failure/i.test(text)) return "临时生图失败，后续会按重试策略处理。";
      if (/^image generation failed:/i.test(text)) return "生图模型调用失败。";
      if (/^image failed$/i.test(text)) return "生图失败。";
      if (/Gemini API response failed HTTP 500/i.test(text) && /active-repeat-guard/i.test(text)) return "主动聊天重复检查调用 Gemini API 失败（HTTP 500，服务端内部错误）。";
      if (/Gemini API response failed HTTP 503/i.test(text) && /active-repeat-guard/i.test(text)) return "主动聊天重复检查调用 Gemini API 失败（HTTP 503，模型暂时繁忙）。";
      if (/operation was aborted due to timeout|This operation was aborted/i.test(text)) return "操作超时或被中止。";
      if (/TypeError:\\s*fetch failed|^fetch failed$/i.test(text)) return "网络请求失败。";
      if (/missing/i.test(text)) return "文件缺失或目标内容不存在。";
      if (/promise not found/i.test(text)) return "没有找到这条 promise。";
      if (/only open promise can be rescheduled/i.test(text)) return "只有待触发的 promise 可以调整时间。";
      if (/invalid promise dueAt/i.test(text)) return "promise 生效时间格式不正确。";
      if (/missing promise id/i.test(text)) return "缺少 promise id。";
      if (/Unsupported AgentYou provider scope/i.test(text)) return "模型作用范围不支持。";
      if (/Unsupported AgentYou provider model/i.test(text)) return "模型不支持。";
      if (/Unsupported AgentYou provider/i.test(text)) return "provider 不支持。";
      if (/failed/i.test(text)) return "执行失败。";
      if (/timeout/i.test(text)) return "执行超时。";
      return text;
    }
    function warningItemText(item) {
      if (!item) return "";
      if (typeof item === "string") return humanMessage(item);
      const message = humanMessage(item.warning || item.error || item.message || "");
      return message ? stageName(item.stage) + "：" + message : "";
    }
    function findJob(data, id) {
      return (data.jobs || []).find((job) => job.id === id) || null;
    }
    function latestJob(jobs) {
      return (jobs || [])
        .filter((job) => job.lastFinishedAt)
        .sort((left, right) => String(right.lastFinishedAt).localeCompare(String(left.lastFinishedAt)))[0] || null;
    }
    function shortTime(value) {
      const match = String(value || "").match(/^[0-9]{4}-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})/);
      return match ? match[1] + "-" + match[2] + " " + match[3] + ":" + match[4] + ":" + match[5] : String(value || "");
    }
    function lastLine(value, fallback = "上次运行 无") {
      return value ? "上次 " + shortTime(value) : fallback;
    }
    function relativeTime(value) {
      const time = new Date(value || "").getTime();
      if (!Number.isFinite(time)) return "暂无真实生成";
      const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
      if (minutes < 1) return "刚刚";
      if (minutes < 60) return minutes + " 分钟前";
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + " 小时前";
      return Math.floor(hours / 24) + " 天前";
    }
    function errorLine(error) {
      const message = humanMessage(error);
      return message ? '<div class="summary-error">' + esc(message) + '</div>' : "";
    }
    function artifactTitle(item) {
      const map = { lifePlan: "优今日计划", userPlan: "用户今日计划", dailyLog: "昨日小记", userCurrentState: "用户当前状态" };
      return map[item.key] || item.label || item.key;
    }
    function artifactMeta(item) {
      if (item.key === "userCurrentState") {
        return "当前状态 · " + (item.ok ? "已生成" : "缺失") + (item.modifiedAt ? " · " + shortTime(item.modifiedAt) : "");
      }
      const timing = item.timing === "previous-day" ? "昨日小记" : "今日计划";
      const status = item.ok ? "已生成" : "缺失";
      return timing + " · " + status + (item.modifiedAt ? " · " + shortTime(item.modifiedAt) : "");
    }
    function artifactBlock(item) {
      return '<div class="artifact"><div class="artifact-head"><div class="meta">' + esc((item.ok ? "已生成" : "缺失") + (item.modifiedAt ? " " + shortTime(item.modifiedAt) : "")) + '</div></div><pre class="artifact-body" data-scroll-key="' + esc("artifact-" + item.key + "-" + item.dateKey) + '">' + esc(item.text || item.preview || "暂无内容") + '</pre></div>';
    }
    function artifactDetails(item) {
      const state = item.ok ? "ok" : "bad";
      return '<details class="inner-details" data-panel="' + esc("daily-artifact-" + item.key) + '"><summary><span class="artifact-status"><span class="job-dot ' + esc(state === "ok" ? "" : state) + '"></span><strong>' + esc(artifactTitle(item)) + '</strong></span><span class="' + esc(stateClass(state)) + '">' + esc((item.ok ? "正常" : "缺失") + " · " + String(item.chars || 0) + " chars") + '</span></summary><div class="inner-body">' + artifactBlock(item) + '</div></details>';
    }
    function planWarningLines(data, artifacts) {
      const items = [];
      if (data.daily.pipelineJob?.lastError) items.push({ stage: "pipeline", error: data.daily.pipelineJob.lastError });
      for (const warning of data.daily.pipelineJob?.warnings || []) items.push(warning);
      for (const event of data.daily.recentWarnings || []) {
        if (Array.isArray(event?.warnings)) items.push(...event.warnings);
        else items.push(event);
      }
      for (const artifact of artifacts) {
        if (!artifact.ok) items.push({ stage: artifact.key, warning: "missing" });
      }
      return [...new Set(items.map(warningItemText).filter(Boolean))];
    }
    function planWarningList(data, artifacts) {
      const lines = planWarningLines(data, artifacts);
      return lines.length ? list(lines, (line) => '<div class="item bad">' + esc(line) + '</div>') : empty("暂无报错或警告");
    }
    function innerDetails(id, title, meta, body) {
      return '<details class="inner-details" data-panel="' + esc(id) + '"><summary><span>' + esc(title) + '</span><span class="meta">' + esc(meta || "") + '</span></summary><div class="inner-body">' + body + '</div></details>';
    }
    function mini(label, value) {
      return '<div class="mini"><div class="mini-label">' + esc(label) + '</div><div class="mini-value">' + esc(value || "无") + '</div></div>';
    }
    function collectOpenState() {
      const state = {};
      document.querySelectorAll("details[data-panel]").forEach((item) => {
        state[item.dataset.panel] = item.open;
      });
      return state;
    }
    function readSavedOpenState() {
      try {
        const parsed = JSON.parse(localStorage.getItem(openStateStorageKey) || "{}");
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    function saveOpenState(state = collectOpenState()) {
      localStorage.setItem(openStateStorageKey, JSON.stringify(state));
    }
    function collectScrollState() {
      const state = {
        windowX: window.scrollX,
        windowY: window.scrollY,
        items: {},
      };
      document.querySelectorAll("[data-scroll-key]").forEach((item) => {
        state.items[item.dataset.scrollKey] = item.scrollTop;
      });
      return state;
    }
    function applyOpenState(state) {
      document.querySelectorAll("details[data-panel]").forEach((item) => {
        if (Object.prototype.hasOwnProperty.call(state, item.dataset.panel)) {
          item.open = Boolean(state[item.dataset.panel]);
        }
      });
    }
    function applyScrollState(state) {
      if (!state) return;
      const restore = () => {
        document.querySelectorAll("[data-scroll-key]").forEach((item) => {
          if (Object.prototype.hasOwnProperty.call(state.items || {}, item.dataset.scrollKey)) {
            item.scrollTop = Number(state.items[item.dataset.scrollKey]) || 0;
          }
        });
        window.scrollTo(Number(state.windowX) || 0, Number(state.windowY) || 0);
      };
      restore();
      requestAnimationFrame(() => {
        restore();
        requestAnimationFrame(() => {
          restore();
          app.style.minHeight = "";
        });
      });
    }
    function planState(data, artifacts) {
      const job = data.daily.pipelineJob || {};
      if (!job.lastStatus || job.lastStatus === "failed" || job.lastError || artifacts.some((item) => !item.ok)) return "bad";
      if (hasWarnings(job.warnings) || hasWarnings(data.daily.recentWarnings)) return "warn";
      return "ok";
    }
    function jobsState(data, { category = null } = {}) {
      const jobs = (data.jobs || []).filter((job) => !category || job.category === category);
      if (jobs.some((job) => job.lastError || job.lastStatus === "failed")) return "bad";
      if (jobs.some((job) => job.enabled === false)) return "warn";
      return "ok";
    }
    function styleWarningLines(data) {
      return data.styleReview.updatedAt ? [] : ["语气审查还没有生成内容"];
    }
    function careState(data, job) {
      if (job?.lastError || job?.lastStatus === "failed") return "bad";
      return "ok";
    }
    function styleState(data) {
      const job = data.styleReview.job || {};
      if (job.lastError || ["failed", "error"].includes(job.lastStatus)) return "bad";
      if (!data.styleReview.updatedAt) return "warn";
      return "ok";
    }
    function promiseState(data) {
      const items = data.promises.items || [];
      if (items.some((item) => item.lastError)) return "bad";
      return "ok";
    }
    function jobState(job) {
      if (!job?.id) return "bad";
      if (job.lastError || job.lastStatus === "failed") return "bad";
      if (job.enabled === false) return "warn";
      return "ok";
    }
    function activeReason(value) {
      const map = {
        "active-sent": "已触发主动行为",
        "no-active-sent": "未触发主动行为",
        "sent": "已发送",
        "probability-skip": "概率跳过",
        "check-cooldown": "尚未到检查间隔",
        "recent-chat": "用户刚说过话",
        "sleep-window": "睡眠窗口",
        "life-plan-current-window": "当前计划时段",
        "life-plan-empty-window": "当前没有计划",
        "promise-due": "到期 promise",
        "promise-empty-output": "promise 无输出",
        "empty-output": "无输出",
      };
      return map[String(value || "")] || String(value || "无结果");
    }
    function activeChatResultText(job) {
      const result = job?.lastResult || {};
      const time = job?.lastFinishedAt ? shortTime(job.lastFinishedAt) : "无";
      const idleReason = result.idleChat?.reason ? " · 闲聊：" + activeReason(result.idleChat.reason) : "";
      const activity = result.planThings?.currentActivity?.status === "busy" ? " · 忙" : result.planThings?.currentActivity?.status === "free" ? " · 有空" : "";
      return "上次 " + time + " · " + activeReason(result.reason || job?.lastStatus || "") + activity + idleReason;
    }
    function rollPair(name, roll, probability) {
      if (!Number.isFinite(Number(roll)) || !Number.isFinite(Number(probability))) return "";
      return name + " " + Math.round(Number(roll) * 100) + "/" + Math.round(Number(probability) * 100);
    }
    function activeChatRollText(job) {
      const result = job?.lastResult || {};
      const parts = [
        rollPair("闲聊", result.idleChat?.sendRoll, result.idleChat?.sendProbability),
      ].filter(Boolean);
      return parts.length ? parts.join(" · ") : "无抽签记录";
    }
    function heartbeatStep(number, title, state, stateLabel, detail) {
      return '<div class="heartbeat-step ' + esc(state) + '"><div class="heartbeat-step-head"><span class="heartbeat-step-number">' + esc(number) + '</span><span>' + esc(title) + '</span><span class="heartbeat-step-state">' + esc(stateLabel) + '</span></div><div class="heartbeat-step-detail">' + esc(detail || "无结果") + '</div></div>';
    }
    function heartbeatPromiseStep(result) {
      const value = result?.promise || {};
      const detail = "检查 " + Number(value.checkedCount || 0) + " 条 · 可兑现 " + Number(value.redeemableCount || 0) + " 条 · 发送 " + Number(value.activeSentCount || 0) + " 条";
      return heartbeatStep(1, "Promise", value.activeSentCount ? "active" : "done", value.activeSentCount ? "已发送" : "完成", detail);
    }
    function heartbeatLocationStep(result) {
      const value = result?.location || {};
      const detail = "扫描 " + Number(value.checkedCount || 0) + " 条 · 处理 " + Number(value.processedCount || 0) + " 条 · 发送 " + Number(value.activeSentCount || 0) + " 条";
      return heartbeatStep(2, "位置事件", value.processedCount ? "active" : "done", value.processedCount ? "已处理" : "完成", detail);
    }
    function heartbeatPlanStep(result) {
      const activity = result?.planThings?.currentActivity || {};
      const planItem = activity.planItem || {};
      if (activity.status === "busy") {
        return heartbeatStep(3, "当前计划", "active", "忙碌", planItem.line || planItem.text || "当前计划时段内");
      }
      if (activity.status === "free") return heartbeatStep(3, "当前计划", "done", "有空", activeReason(activity.reason));
      return heartbeatStep(3, "当前计划", "skip", "未知", activeReason(activity.reason));
    }
    function dailyThingReason(value) {
      const map = {
        "busy-plan": "当前计划占用，本轮不创建活动",
        "decision-cooldown": "活动决策冷却中",
        "no-available-things": "没有可选活动",
        "task-running": "已有活动任务运行中",
      };
      return map[String(value || "")] || activeReason(value);
    }
    function heartbeatDailyThingStep(result) {
      const value = result?.dailyThing || {};
      if (value.created) {
        const selected = value.selectedThing || {};
        return heartbeatStep(4, "日常活动", "active", "已创建", selected.name || selected.id || "已创建新活动");
      }
      return heartbeatStep(4, "日常活动", "skip", "跳过", dailyThingReason(value.reason));
    }
    function heartbeatIdleChatStep(job) {
      const value = job?.lastResult?.idleChat || {};
      const roll = activeChatRollText(job);
      if (value.sent) return heartbeatStep(5, "主动聊天", "active", "已发送", roll === "无抽签记录" ? "已发送主动消息" : roll);
      const detail = activeReason(value.reason) + (roll === "无抽签记录" ? "" : " · " + roll);
      return heartbeatStep(5, "主动聊天", "skip", "未发送", detail);
    }
    function heartbeatFlow(job) {
      const result = job?.lastResult || {};
      return '<div class="heartbeat-overall">' + esc(activeChatResultText(job)) + '</div><div class="heartbeat-flow">' +
        heartbeatPromiseStep(result) +
        heartbeatLocationStep(result) +
        heartbeatPlanStep(result) +
        heartbeatDailyThingStep(result) +
        heartbeatIdleChatStep(job) +
      '</div>';
    }
    function option(value, label, current) {
      return '<option value="' + esc(value) + '"' + (String(value) === String(current) ? " selected" : "") + '>' + esc(label) + '</option>';
    }
    function providerValue(selection) {
      return String(selection?.provider || "") + "|" + String(selection?.model || "");
    }
    function providerOptions(current) {
      return [
        ["gpt|gpt-5.5", "GPT 5.5"],
        ["gpt|gpt-5.6-sol", "GPT 5.6 Sol"],
        ["gpt|gpt-5.6-terra", "GPT 5.6 Terra"],
        ["deepseek|deepseek-v4-flash", "DeepSeek flash"],
        ["deepseek|deepseek-v4-pro", "DeepSeek pro"],
        ["xai-oauth|grok-4.5", "Grok 4.5"],
        ["gemini-api|gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite"],
        ["gemini-api|gemma-4-26b-a4b-it", "Gemma 4 26B"],
        ["gemini-api|gemma-4-31b-it", "Gemma 4 31B"],
      ].map(([value, label]) => option(value, label, current)).join("");
    }
    function providerSelectionForm(scope, label, selection) {
      const current = providerValue(selection);
      return '<form class="provider-form" data-provider-form data-provider-scope="' + esc(scope) + '">' +
        '<label><span>' + esc(label) + '</span><select name="selection">' + providerOptions(current) + '</select></label>' +
        '<div class="provider-actions"><span class="meta" data-save-status></span><button class="primary" type="submit">保存</button></div>' +
      '</form>';
    }
    function providerPayload(form) {
      const [provider, model] = String(form.querySelector('[name="selection"]')?.value || "").split("|");
      return {
        scope: form.dataset.providerScope || "chat",
        provider,
        model,
      };
    }
    function datetimeLocalValue(value) {
      const match = String(value || "").match(/^(\\d{4}-\\d{2}-\\d{2})[ T](\\d{2}:\\d{2})/);
      return match ? match[1] + "T" + match[2] : "";
    }
    function promisePayload(form) {
      return {
        id: form.dataset.promiseId || "",
        dueAt: form.querySelector('[name="dueAt"]')?.value || "",
      };
    }
    function locationTriggerText(value) {
      const map = {
        "enter:home": "到家",
        "leave:home": "离家",
        "enter:work": "到公司",
        "leave:work": "离开公司",
      };
      return map[String(value || "")] || String(value || "");
    }
    function promiseTriggerLine(item) {
      if (item.triggerType === "location") {
        const trigger = locationTriggerText(item.locationTrigger);
        const condition = String(item.condition || "").trim();
        return "生效条件 " + esc(trigger || condition || "地点触发") + (trigger && condition ? "（" + esc(condition) + "）" : "");
      }
      return "生效时间 " + esc(item.dueAt || "未设置");
    }
    function promiseLine(item) {
      const editable = item.status === "open" && item.triggerType !== "location";
      const form = editable
        ? '<form class="config-form" data-promise-form data-promise-id="' + esc(item.id || "") + '">' +
            '<div class="inline-save-row"><span>生效时间</span><input name="dueAt" type="datetime-local" value="' + esc(datetimeLocalValue(item.dueAt)) + '"><button class="primary" type="submit">保存</button><span class="meta inline-save-status" data-save-status></span></div>' +
          '</form>'
        : item.triggerType === "location"
          ? ""
          : '<div class="meta">当前状态不能调整时间</div>';
      return '<div class="item"><div>' + esc(item.messageHint || item.condition || item.id) + '</div><div class="meta">' + esc(item.status || "") + ' · ' + promiseTriggerLine(item) + (item.lastError ? ' · ' + esc(humanMessage(item.lastError)) : '') + '</div>' + form + '</div>';
    }
    function activeChatJobLine(job, activeChat) {
      const state = jobState(job || {});
      const intervalMs = Number(activeChat.intervalMs || 5 * 60000);
      const quietMs = Number(activeChat.recentChatQuietMs || 2 * 60000);
      const sendPercent = Math.round(Number(activeChat.sendProbability || 0) * 100);
      return '<details class="inner-details" data-panel="job-active-chat"><summary><span class="job-line-summary"><span class="job-dot ' + esc(state === "ok" ? "" : state) + '"></span><span><strong>' + esc(job?.name || "优的心跳") + '</strong></span><span class="meta">' + esc(lastLine(job?.lastFinishedAt)) + '</span></span></summary><div class="inner-body">' +
        heartbeatFlow(job) +
        '<div class="subsection-title">主动聊天设置</div>' +
        '<form class="config-form" data-active-chat-form>' +
          '<label class="control-row"><span>启用主动聊天</span><input name="enabled" type="checkbox"' + (activeChat.enabled !== false ? " checked" : "") + '><span class="control-value"></span></label>' +
          '<label class="control-row"><span>概率检查间隔</span><select name="intervalMs">' +
            option("180000", "3 分钟", intervalMs) +
            option("300000", "5 分钟", intervalMs) +
            option("420000", "7 分钟", intervalMs) +
            option("600000", "10 分钟", intervalMs) +
            option("900000", "15 分钟", intervalMs) +
          '</select><span class="control-value"></span></label>' +
          '<label class="control-row"><span>触发概率</span><input name="sendProbability" type="range" min="0" max="100" step="1" value="' + esc(sendPercent) + '"><span class="control-value" data-range-value="sendProbability">' + esc(sendPercent + "%") + '</span></label>' +
          '<label class="control-row"><span>用户发话后静默</span><select name="recentChatQuietMs">' +
            option("120000", "2 分钟", quietMs) +
            option("300000", "5 分钟", quietMs) +
            option("600000", "10 分钟", quietMs) +
            option("1200000", "20 分钟", quietMs) +
            option("1800000", "30 分钟", quietMs) +
            option("3600000", "60 分钟", quietMs) +
          '</select><span class="control-value"></span></label>' +
          '<div class="control-actions"><span class="meta" data-save-status></span><button class="primary" type="submit">保存</button></div>' +
        '</form>' +
      '</div></details>';
    }
    function currentStateJobLine(job) {
      const state = jobState(job || {});
      const artifact = latestData.userCurrentState?.artifact || {};
      return '<details class="inner-details" data-panel="job-user-current-state"><summary><span class="job-line-summary"><span class="job-dot ' + esc(state === "ok" ? "" : state) + '"></span><span><strong>' + esc(job?.name || "用户当前状态摘要") + '</strong></span><span class="meta">' + esc(relativeTime(artifact.modifiedAt)) + '</span></span></summary><div class="inner-body">' +
        '<div class="artifact"><pre class="artifact-body" data-scroll-key="user-current-state">' + esc(artifact.text || artifact.preview || "暂无内容") + '</pre></div>' +
      '</div></details>';
    }
    function relationshipCard(person) {
      const recent = person.recentEvent || {};
      const recentText = [recent.happenedAt, recent.summary].filter(Boolean).join(" · ") || "暂无最近事件";
      const panel = "relationship-person-" + stableHash([person.id, person.name, person.identity].join("|"));
      return '<details class="relationship-card" data-panel="' + esc(panel) + '"><summary><div class="relationship-head"><strong>' + esc(person.name || "名字未知") + '</strong><span class="pill">' + esc(person.identity || "身份未知") + '</span></div><div class="relationship-relation">关系：' + esc(person.relation || "未明确") + '</div></summary><div class="relationship-event">最近：' + esc(recentText) + '</div></details>';
    }
    function relationshipJobLine(job, relationships) {
      const state = jobState(job || {});
      const people = relationships?.people || [];
      return '<details class="inner-details" data-panel="job-relationships"><summary><span class="job-line-summary"><span class="job-dot ' + esc(state === "ok" ? "" : state) + '"></span><span><strong>关系维护</strong></span><span class="meta">' + esc(String(relationships?.peopleCount || 0) + " 人 · " + lastLine(job?.lastFinishedAt)) + '</span></span></summary><div class="inner-body">' +
        '<div class="relationship-list">' + (people.length ? people.map(relationshipCard).join("") : empty("暂无人物关系")) + '</div>' +
      '</div></details>';
    }
    function effectDetails(id, title, meta, state, body) {
      return '<details class="inner-details" data-panel="' + esc(id) + '"><summary><span class="job-line-summary"><span class="job-dot ' + esc(state === "ok" ? "" : state) + '"></span><span><strong>' + esc(title) + '</strong></span><span class="meta">' + esc(meta || "") + '</span></span></summary><div class="inner-body">' + body + '</div></details>';
    }
    function promiseEffectLine(data) {
      const state = promiseState(data);
      const items = data.promises?.items || [];
      const error = items.find((item) => item.lastError)?.lastError || "";
      return effectDetails("effect-promise", "Promise", "当前 " + String(data.promises?.activeCount || 0) + " 条", state,
        errorLine(error) + row("active", esc(data.promises?.activeCount || 0)) + list(items, promiseLine, "暂无 promise"));
    }
    function styleEffectLine(data) {
      const state = styleState(data);
      return effectDetails("effect-style", "语气审查", lastLine(data.styleReview.job?.lastFinishedAt || data.styleReview.updatedAt), state,
        row("样本", esc(String(data.styleReview.assistantEventCount || 0) + " 条优消息 / " + String(data.styleReview.eventCount || 0) + " 条对话")) +
        '<div class="item"><pre>' + esc(data.styleReview.text || "暂无审查内容") + '</pre></div>');
    }
    function planJobLine(data, artifacts, state) {
      return effectDetails("job-plan", "Plan / Log", lastLine(data.daily.pipelineJob?.lastFinishedAt), state,
        planWarningList(data, artifacts) + '<div class="drawer-stack">' + artifacts.map(artifactDetails).join("") + '</div>');
    }
    function careJobLine(data, job, state) {
      const count = data.careHooks.candidates?.length || 0;
      return effectDetails("job-care", "关心点", String(count) + " 条" + (job ? " · " + lastLine(job.lastFinishedAt) : ""), state,
        errorLine(job?.lastError || "") + list(data.careHooks.candidates, (item) =>
          '<div class="item"><div>' + esc(item.text) + '</div><div class="meta">来源 ' + esc(item.sourceCount) + ' 条</div>' + list(item.sources || [], (source) =>
            '<div class="item"><div class="meta">' + esc([source.at, source.source, source.role].filter(Boolean).join(" · ") || source.id) + '</div><pre>' + esc(source.text || (source.found ? "" : "来源事件未找到")) + '</pre></div>'
          , "无来源明细") + '</div>'
        ));
    }
    function genericJobLine(job) {
      const state = jobState(job);
      return '<div class="item job-line"><span class="job-dot ' + esc(state === "ok" ? "" : state) + '"></span><div><strong>' + esc(job.name || job.id) + '</strong><div class="meta job-id">' + esc(job.id) + '</div></div><div class="meta">' + esc(lastLine(job.lastFinishedAt)) + '</div></div>';
    }
    function jobGroupLine(id, title, jobs) {
      const state = jobsState({ jobs });
      const latest = latestJob(jobs);
      return effectDetails(id, title, latest ? lastLine(latest.lastFinishedAt) : "暂无运行", state,
        list(jobs, genericJobLine, "暂无 " + title + " job"));
    }
    function activeChatPayload(form) {
      const control = (name) => form.querySelector('[name="' + name + '"]');
      return {
        enabled: Boolean(control("enabled")?.checked),
        intervalMs: Number(control("intervalMs")?.value),
        sendProbability: Number(control("sendProbability")?.value) / 100,
        recentChatQuietMs: Number(control("recentChatQuietMs")?.value),
      };
    }
    function editingConfigForm() {
      return Boolean(document.activeElement?.closest?.("[data-active-chat-form], [data-provider-form], [data-promise-form]"));
    }
    async function loadSummary(options = {}) {
      const preserveOpen = options.preserveOpen !== false;
      const requestSequence = ++summaryRequestSequence;
      const res = await fetch("/api/workbench/summary", { cache: "no-store" });
      if (requestSequence !== summaryRequestSequence) return;
      if (res.status === 401) {
        app.hidden = true;
        setup.hidden = true;
        login.hidden = false;
        subtitle.textContent = "需要登录";
        return;
      }
      if (res.status === 503) {
        app.hidden = true;
        login.hidden = true;
        setup.hidden = false;
        subtitle.textContent = "需要配置 token";
        return;
      }
      const data = await res.json();
      if (requestSequence !== summaryRequestSequence) return;
      if (!res.ok || !data.ok) throw new Error(data.error || "读取失败");
      const hasRenderedContent = !app.hidden && app.childElementCount > 0;
      const openState = preserveOpen
        ? hasRenderedContent ? collectOpenState() : readSavedOpenState()
        : {};
      const scrollState = preserveOpen && hasRenderedContent ? collectScrollState() : null;
      render(data, openState, scrollState);
    }
    function render(data, openState = {}, scrollState = null) {
      login.hidden = true;
      setup.hidden = true;
      app.hidden = false;
      subtitle.textContent = "";
      latestData = data;
      const artifacts = data.daily.artifacts || [];
      const careJob = findJob(data, "chat.careHooks.refresh");
      const heartbeatJob = findJob(data, "heartbeat.tick");
      const currentStateJob = findJob(data, "user.currentState.refresh");
      const relationshipJob = findJob(data, "daily.relationships");
      const currentProvider = data.provider.chat?.displayName || data.provider.effective || data.provider.runtime || "";
      const newsJobs = (data.jobs || []).filter((job) => ["news-daily", "zhihu-summary"].includes(job.id));
      const weatherJobs = (data.jobs || []).filter((job) => String(job.id || "").startsWith("weather-"));
      const coreJobIds = new Set([
        "heartbeat.tick",
        "user.currentState.refresh",
        "chat.styleReview.refresh",
        "daily.pipeline.morning",
        "chat.careHooks.refresh",
        "daily.relationships",
        "news-daily",
        "zhihu-summary",
        ...weatherJobs.map((job) => job.id),
      ]);
      const otherJobs = (data.jobs || []).filter((job) => !coreJobIds.has(job.id));
      const rawPlan = planState(data, artifacts);
      const rawStyle = styleState(data);
      currentWarningSignatures = {
        plan: rawPlan === "warn" ? planWarningLines(data, artifacts).join("\\n") : "",
        style: rawStyle === "warn" ? styleWarningLines(data).join("\\n") : "",
      };
      const plan = visibleState("plan", rawPlan, currentWarningSignatures.plan);
      const care = careState(data, careJob);
      if (scrollState) app.style.minHeight = app.offsetHeight + "px";
      else app.style.minHeight = "";
      app.innerHTML = [
        section("overview", "总览", [
          '<div class="overview-info">' +
            innerDetails("provider", "provider", currentProvider, [
              '<div class="provider-form-grid">',
              providerSelectionForm("chat", "chat 模型", data.provider.chat || {}),
              providerSelectionForm("main", "main 模型", data.provider.main || {}),
              '</div>',
            ].join("")) +
            innerDetails("context", "注入大小", String(data.context.estimatedTokens || 0) + " tokens", [
              row("tokens 总大小", esc((data.context.estimatedTokens || 0) + " tokens")),
              row("底层大小", esc((data.context.baseTokens || 0) + " tokens · " + (data.context.baseChars || 0) + " chars")),
              row("当前上下文大小", esc((data.context.recentTokens || 0) + " tokens · " + (data.context.recentChars || 0) + " chars")),
              row("当前上下文对话条数", esc((data.context.currentContextMessageCount || 0) + " 条")),
              row("滚动摘要", esc((data.context.rollingSummaryChars || 0) + " chars" + (data.context.rollingSummaryUpdatedAt ? " · " + shortTime(data.context.rollingSummaryUpdatedAt) : ""))),
              '<div class="item"><pre data-scroll-key="rolling-summary">' + esc(data.context.rollingSummaryText || "暂无滚动摘要") + '</pre></div>',
            ].join("")) +
            innerDetails("runtime-errors", "运行报错", String((data.daily.recentErrors || []).length) + " 条", list(data.daily.recentErrors, (item) =>
              '<div class="item"><div>' + esc(eventTitle(item)) + '</div><div class="meta">' + esc(shortTime(item.at || "")) + '</div><pre>' + esc(humanMessage(item.error || JSON.stringify(item.result || ""))) + '</pre></div>'
            , "暂无错误")) +
          '</div>',
        ].join(""), "overview"),
        section("heartbeat", "心跳核心", activeChatJobLine(heartbeatJob, data.activeChat || {}), "group-section"),
        section("short-effects", "短期效果", '<div class="drawer-stack">' +
          currentStateJobLine(currentStateJob) +
          promiseEffectLine(data) +
          styleEffectLine(data) +
        '</div>', "group-section"),
        section("long-jobs", "长期 Job", '<div class="drawer-stack">' +
          planJobLine(data, artifacts, plan) +
          careJobLine(data, careJob, care) +
          relationshipJobLine(relationshipJob, data.relationships || {}) +
        '</div>', "group-section"),
        section("other-jobs", "其它运行任务", '<div class="drawer-stack">' +
          jobGroupLine("job-news", "新闻", newsJobs) +
          jobGroupLine("job-weather", "天气", weatherJobs) +
          (otherJobs.length ? jobGroupLine("job-other", "基础设施", otherJobs) : "") +
        '</div>', "group-section"),
      ].join("");
      applyOpenState(openState);
      applyScrollState(scrollState);
    }
    app.addEventListener("click", (event) => {
      const summary = event.target.closest("summary");
      const details = summary?.parentElement?.matches("details[data-panel]") ? summary.parentElement : null;
      if (!details) return;
      setTimeout(() => {
        const openState = collectOpenState();
        saveOpenState(openState);
        if (!details.open || !markWarningSeen(details.dataset.panel)) return;
        render(latestData, openState, collectScrollState());
      }, 0);
    });
    refreshButton.addEventListener("click", () => {
      loadSummary({ preserveOpen: true }).catch((error) => {
        subtitle.textContent = error.message;
      });
    });
    app.addEventListener("input", (event) => {
      const input = event.target.closest('input[type="range"]');
      if (!input) return;
      const form = input.closest("[data-active-chat-form]");
      const target = form?.querySelector('[data-range-value="' + input.name + '"]');
      if (target) target.textContent = input.value + "%";
    });
    app.addEventListener("submit", async (event) => {
      const form = event.target.closest("[data-active-chat-form], [data-provider-form], [data-promise-form]");
      if (!form) return;
      event.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      const status = form.querySelector("[data-save-status]");
      if (button) button.disabled = true;
      if (status) status.textContent = "保存中";
      try {
        const endpoint = form.matches("[data-active-chat-form]")
          ? "/api/workbench/active-chat"
          : form.matches("[data-provider-form]")
            ? "/api/workbench/provider-selection"
            : "/api/workbench/promise-due-at";
        const payload = form.matches("[data-active-chat-form]")
          ? activeChatPayload(form)
          : form.matches("[data-provider-form]")
            ? providerPayload(form)
            : promisePayload(form);
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "保存失败");
        if (status) status.textContent = "已保存";
        await loadSummary({ preserveOpen: true });
      } catch (error) {
        if (status) status.textContent = humanMessage(error.message);
      } finally {
        if (button) button.disabled = false;
      }
    });
    loginButton.addEventListener("click", async () => {
      loginError.textContent = "";
      const token = tokenInput.value.trim();
      const res = await fetch("/workbench/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token })
      });
      if (!res.ok) {
        loginError.textContent = "token 不正确";
        return;
      }
      await loadSummary({ preserveOpen: true });
    });
    tokenInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") loginButton.click();
    });

    if (!tokenConfigured) {
      setup.hidden = false;
      subtitle.textContent = "需要配置 token";
    } else {
      loadSummary({ preserveOpen: true }).catch((error) => {
        subtitle.textContent = error.message;
      });
      setInterval(() => {
        if (editingConfigForm()) return;
        loadSummary({ preserveOpen: true }).catch(() => {});
      }, 30000);
    }
  </script>
</body>
</html>`;
}
