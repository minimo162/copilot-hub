// 初期テーマを描画前に確定する（CSP default-src 'self' のためインラインにせず外部同期スクリプトにする）
(function () {
  try {
    var t = localStorage.getItem("hub-theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch (e) {
    /* 保存領域が使えなくても OS の設定に従う */
  }
})();
