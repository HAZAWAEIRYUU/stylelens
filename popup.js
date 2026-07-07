// popup.js — 検査モードの起動（全機能無料）。
function showMsg(text, isError = false) {
  const m = document.getElementById("msg");
  m.hidden = false;
  m.textContent = text;
  m.classList.toggle("error", isError);
}

document.getElementById("start").addEventListener("click", async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) { showMsg("アクティブなタブが見つかりません。", true); return; }
    // ブラウザ内部ページ等では注入不可
    if (/^(chrome|edge|about|chrome-extension):/.test(tab.url || "") ||
        (tab.url || "").startsWith("https://chromewebstore.google.com")) {
      showMsg("このページでは動作できません（ブラウザ内部ページ等）。通常のWebサイトで開いてください。", true);
      return;
    }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["inspector.js"] });
    await chrome.tabs.sendMessage(tab.id, { type: "SL_ACTIVATE" });
    window.close(); // 以降はページ上のパネルで操作
  } catch (e) {
    showMsg("起動に失敗しました: " + (e?.message || e), true);
  }
});
