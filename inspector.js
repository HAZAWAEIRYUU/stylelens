// inspector.js — 在ページ検査スクリプト（standalone / 都度注入）。
// Shadow DOM でツールチップと操作パネルを描画し、ページCSSと干渉させない。
// popup から SL_ACTIVATE / SL_DEACTIVATE を受け取って開始・終了する。

(function () {
  "use strict";
  if (window.__styleLens) return; // 二重注入ガード（listenerは初回のみ登録）

  const state = {
    active: false,
    host: null,
    shadow: null,
    tooltip: null,
    panel: null,
    results: null
  };
  window.__styleLens = state;

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "SL_ACTIVATE") activate();
    else if (msg?.type === "SL_DEACTIVATE") deactivate();
  });

  // ---- ユーティリティ -----------------------------------------------------

  // 任意のCSS色文字列を canvas で正規化して HEX に変換。
  // rgb/rgba だけでなく oklch/color()/名前色/hsl 等もブラウザ解決値で扱える。
  // 半透明は 8桁HEX(#RRGGBBAA) で返す。完全透明(α=0)は null。
  const _colorCtx = document.createElement("canvas").getContext("2d");
  const _h2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");

  function rgbToHex(css) {
    if (!css) return null;
    try {
      _colorCtx.fillStyle = "#000";
      _colorCtx.fillStyle = css;          // 無効値なら直前値のまま
      const norm = _colorCtx.fillStyle;   // "#rrggbb" か "rgba(r, g, b, a)"
      if (norm[0] === "#") return norm.toUpperCase(); // 不透明
      const m = norm.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const p = m[1].split(",").map((s) => s.trim());
      const a = p[3] != null ? parseFloat(p[3]) : 1;
      if (a === 0) return null; // 完全透明
      let hex = "#" + _h2(+p[0]) + _h2(+p[1]) + _h2(+p[2]);
      if (a < 1) hex += _h2(a * 255); // 半透明はアルファを付与
      return hex.toUpperCase();
    } catch (e) {
      return null;
    }
  }

  // 実際に見えている背景色を返す（自要素が透明なら祖先をさかのぼる）。
  function effectiveBg(el) {
    let node = el;
    while (node && node.nodeType === 1) {
      const hex = rgbToHex(getComputedStyle(node).backgroundColor);
      if (hex && hex.length <= 7) return { hex, inherited: node !== el }; // 不透明背景を採用
      if (hex) return { hex, inherited: node !== el }; // 半透明でも一応採用
      node = node.parentElement;
    }
    return { hex: null, inherited: false };
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // フォールバック（execCommand）
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const okc = document.execCommand("copy");
        ta.remove();
        return okc;
      } catch (e2) {
        return false;
      }
    }
  }

  // ---- UI 構築 ------------------------------------------------------------

  const STYLES = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, sans-serif; }
    .wrap { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; }
    .tooltip {
      position: fixed; pointer-events: none; max-width: 280px;
      background: #1b1b1e; color: #ececf1; border: 1px solid #3a3a42;
      border-radius: 8px; padding: 8px 10px; font-size: 12px; line-height: 1.5;
      box-shadow: 0 6px 20px rgba(0,0,0,.4); display: none;
    }
    .row { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
    .sw { width: 12px; height: 12px; border-radius: 3px; border: 1px solid #666; flex: 0 0 auto; }
    .dim { color: #9aa0aa; }
    .tag { font-weight: 700; color: #f97316; margin-bottom: 3px; }
    .panel {
      position: fixed; top: 12px; right: 12px; width: 260px; pointer-events: auto;
      background: #1b1b1e; color: #ececf1; border: 1px solid #3a3a42; border-radius: 10px;
      box-shadow: 0 8px 28px rgba(0,0,0,.45); font-size: 12px; overflow: hidden;
    }
    .phead { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid #3a3a42; }
    .phead b { flex: 1; font-size: 13px; }
    .pbody { padding: 8px 10px; }
    .btns { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
    button.b {
      padding: 6px 8px; border: 1px solid #3a3a42; background: #26262b; color: #ececf1;
      border-radius: 7px; cursor: pointer; font-size: 12px;
    }
    button.b:hover { border-color: #f97316; }
    button.b.primary { background: #f97316; color: #1b1b1e; border-color: #f97316; }
    button.b.close { margin-left: auto; }
    .hint { color: #9aa0aa; font-size: 11px; margin: 0 0 6px; }
    .results { max-height: 260px; overflow: auto; }
    .swatches { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip { display: flex; align-items: center; gap: 5px; padding: 3px 6px; border: 1px solid #3a3a42; border-radius: 6px; cursor: pointer; }
    .chip:hover { border-color: #f97316; }
    .chip .sw { width: 14px; height: 14px; }
    .fonts div { padding: 3px 0; border-bottom: 1px dashed #3a3a42; }
    .note { color: #9aa0aa; margin-top: 8px; }
    .toast {
      position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%);
      background: #16a34a; color: #fff; padding: 8px 14px; border-radius: 8px; font-size: 13px;
      pointer-events: none; opacity: 0; transition: opacity .15s; z-index: 2147483647;
    }
    .toast.show { opacity: 1; }
  `;

  function ensureUI() {
    if (state.host) return;
    const host = document.createElement("div");
    host.setAttribute("data-stylelens", "");
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = STYLES;
    shadow.appendChild(style);

    const wrap = document.createElement("div");
    wrap.className = "wrap";

    const tooltip = document.createElement("div");
    tooltip.className = "tooltip";
    wrap.appendChild(tooltip);

    const panel = document.createElement("div");
    panel.className = "panel";
    buildPanel(panel); // 中身は createElement で構築
    wrap.appendChild(panel);

    const toastEl = document.createElement("div");
    toastEl.className = "toast";
    wrap.appendChild(toastEl);

    shadow.appendChild(wrap);
    document.documentElement.appendChild(host);

    state.host = host;
    state.shadow = shadow;
    state.tooltip = tooltip;
    state.panel = panel;
    state._toast = toastEl;
  }

  function mkBtn(label, cls, onClick) {
    const b = document.createElement("button");
    b.className = "b" + (cls ? " " + cls : "");
    b.textContent = label;
    b.addEventListener("click", onClick);
    return b;
  }

  function buildPanel(panel) {
    const head = document.createElement("div");
    head.className = "phead";
    const title = document.createElement("b");
    title.textContent = "🎨 スタイルレンズ";
    head.appendChild(title);
    panel.appendChild(head);

    const body = document.createElement("div");
    body.className = "pbody";

    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = "🎯スポイト=画面の実際の色を正確に取得（グラデ・半透明もOK）。クリック=CSS文字色 / Alt+クリック=背景 / Escで終了";
    body.appendChild(hint);

    const btns = document.createElement("div");
    btns.className = "btns";
    btns.appendChild(mkBtn("🎯 スポイト", "primary", pickPixel));
    btns.appendChild(mkBtn("パレット抽出", "", extractPalette));
    btns.appendChild(mkBtn("フォント一覧", "", extractFonts));
    btns.appendChild(mkBtn("終了", "close", deactivate));
    body.appendChild(btns);

    const results = document.createElement("div");
    results.className = "results";
    state.results = results;
    body.appendChild(results);

    panel.appendChild(body);
  }

  // 画面の実ピクセル色を取得（合成後の色。グラデ/半透明/画像でも正確）。
  async function pickPixel() {
    if (typeof window.EyeDropper === "undefined") {
      toast("この環境はスポイト非対応。クリックでCSS色を取得できます");
      return;
    }
    try {
      const result = await new window.EyeDropper().open();
      const hex = (result.sRGBHex || "").toUpperCase();
      if (!hex) return;
      const okc = await copyText(hex);
      toast(okc ? `コピー: ${hex}（画面の実際の色）` : "コピー失敗");
    } catch (e) {
      // ユーザーがキャンセル（Esc）した場合など。何もしない。
    }
  }

  function toast(msg) {
    const t = state._toast;
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(state._toastTimer);
    state._toastTimer = setTimeout(() => t.classList.remove("show"), 1400);
  }

  // ---- 検査（ホバー / クリック） -----------------------------------------

  function elementUnder(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || el === state.host) return null; // パネル上や範囲外
    return el;
  }

  function onMove(e) {
    if (!state.active) return;
    const el = elementUnder(e.clientX, e.clientY);
    if (!el) { state.tooltip.style.display = "none"; return; }
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const color = rgbToHex(cs.color);
    const bgOwn = rgbToHex(cs.backgroundColor);
    const bgEff = bgOwn ? null : effectiveBg(el);

    const t = state.tooltip;
    t.textContent = "";
    const tag = document.createElement("div");
    tag.className = "tag";
    tag.textContent = el.tagName.toLowerCase() +
      (el.id ? "#" + el.id : "") +
      (el.classList.length ? "." + Array.from(el.classList).slice(0, 2).join(".") : "");
    t.appendChild(tag);

    t.appendChild(rowSwatch("色", color));
    if (bgOwn) t.appendChild(rowSwatch("背景", bgOwn));
    else t.appendChild(rowSwatch(bgEff && bgEff.hex ? "背景(継承)" : "背景", bgEff ? bgEff.hex : null));
    t.appendChild(rowText("font", `${(cs.fontFamily || "").split(",")[0].replace(/["']/g, "")} ${cs.fontSize}/${cs.fontWeight}`));
    t.appendChild(rowText("size", `${Math.round(rect.width)}×${Math.round(rect.height)}`));
    t.appendChild(rowText("padding", cs.padding));
    t.appendChild(rowText("margin", cs.margin));
    if (cs.borderRadius && cs.borderRadius !== "0px") t.appendChild(rowText("radius", cs.borderRadius));

    t.style.display = "block";
    // カーソル近くに配置（画面端で反転）
    const pad = 14;
    let x = e.clientX + pad, y = e.clientY + pad;
    const tw = t.offsetWidth, th = t.offsetHeight;
    if (x + tw > innerWidth) x = e.clientX - tw - pad;
    if (y + th > innerHeight) y = e.clientY - th - pad;
    t.style.left = Math.max(0, x) + "px";
    t.style.top = Math.max(0, y) + "px";
  }

  function rowSwatch(label, hex) {
    const row = document.createElement("div");
    row.className = "row";
    const l = document.createElement("span");
    l.className = "dim";
    l.textContent = label;
    row.appendChild(l);
    if (hex) {
      const sw = document.createElement("span");
      sw.className = "sw";
      sw.style.background = hex;
      row.appendChild(sw);
      row.appendChild(document.createTextNode(hex));
    } else {
      row.appendChild(document.createTextNode("なし/透明"));
    }
    return row;
  }

  function rowText(label, val) {
    const row = document.createElement("div");
    row.className = "row";
    const l = document.createElement("span");
    l.className = "dim";
    l.textContent = label;
    row.appendChild(l);
    row.appendChild(document.createTextNode(val));
    return row;
  }

  async function onClick(e) {
    if (!state.active) return;
    const el = elementUnder(e.clientX, e.clientY);
    if (!el) return; // パネル操作はスルー
    e.preventDefault();
    e.stopPropagation();
    const cs = getComputedStyle(el);
    // 通常クリック=文字色 / Alt+クリック=背景色（透明なら見えている背景を採用）
    const hex = e.altKey ? (rgbToHex(cs.backgroundColor) || effectiveBg(el).hex) : rgbToHex(cs.color);
    if (!hex) { toast("その色は透明/未設定です"); return; }
    const okc = await copyText(hex);
    toast(okc ? `コピー: ${hex}` : "コピーに失敗しました");
  }

  function onKey(e) {
    if (e.key === "Escape") deactivate();
  }

  // ---- パレット / フォント -------------------------------------------------

  function collectColors() {
    const freq = new Map();
    const add = (hex) => { if (hex) freq.set(hex, (freq.get(hex) || 0) + 1); };
    const els = document.querySelectorAll("body *");
    let scanned = 0;
    for (const el of els) {
      if (scanned++ > 8000) break; // 過大ページの保護
      const cs = getComputedStyle(el);
      add(rgbToHex(cs.color));
      add(rgbToHex(cs.backgroundColor));
      // 実際に描画されるボーダー色のみ（幅0は除外）
      if (parseFloat(cs.borderTopWidth) > 0) add(rgbToHex(cs.borderTopColor));
    }
    return [...freq.entries()].sort((a, b) => b[1] - a[1]).map(([hex, c]) => ({ hex, c }));
  }

  function extractPalette() {
    const all = collectColors();
    const shown = all.slice(0, 60);
    const res = state.results;
    res.textContent = "";

    const h = document.createElement("div");
    h.className = "hint";
    h.textContent = `使用色 ${all.length}種（クリックでコピー）`;
    res.appendChild(h);

    const sw = document.createElement("div");
    sw.className = "swatches";
    for (const { hex } of shown) {
      const chip = document.createElement("div");
      chip.className = "chip";
      const s = document.createElement("span");
      s.className = "sw";
      s.style.background = hex;
      chip.appendChild(s);
      chip.appendChild(document.createTextNode(hex));
      chip.addEventListener("click", async () => {
        const okc = await copyText(hex);
        toast(okc ? `コピー: ${hex}` : "コピー失敗");
      });
      sw.appendChild(chip);
    }
    res.appendChild(sw);

    const exp = mkBtn("CSS変数でコピー", "primary", () => exportPalette(shown));
    exp.style.marginTop = "8px";
    res.appendChild(exp);
  }

  async function exportPalette(list) {
    const lines = [":root {"];
    list.forEach((x, i) => lines.push(`  --color-${i + 1}: ${x.hex};`));
    lines.push("}");
    const okc = await copyText(lines.join("\n"));
    toast(okc ? "CSS変数をコピーしました" : "コピー失敗");
  }

  function extractFonts() {
    const set = new Map();
    const els = document.querySelectorAll("body *");
    let scanned = 0;
    for (const el of els) {
      if (scanned++ > 8000) break;
      const fam = (getComputedStyle(el).fontFamily || "").split(",")[0].replace(/["']/g, "").trim();
      if (fam) set.set(fam, (set.get(fam) || 0) + 1);
    }
    const all = [...set.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);

    const res = state.results;
    res.textContent = "";
    const h = document.createElement("div");
    h.className = "hint";
    h.textContent = `使用フォント ${all.length}種`;
    res.appendChild(h);
    const box = document.createElement("div");
    box.className = "fonts";
    for (const f of all) {
      const d = document.createElement("div");
      d.textContent = f;
      box.appendChild(d);
    }
    res.appendChild(box);
  }

  // ---- 開始 / 終了 ---------------------------------------------------------

  function activate() {
    ensureUI();
    if (state.active) return;
    state.active = true;
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    document.documentElement.style.cursor = "crosshair";
    toast("検査モード開始");
  }

  function deactivate() {
    state.active = false;
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
    document.documentElement.style.cursor = "";
    if (state.host) { state.host.remove(); state.host = null; state.results = null; }
  }
})();
