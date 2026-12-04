// 带路页：sandbox iframe 的 CSP 是 connect-src 'none'，
// 唯一能做的联网动作是导航自己 —— 跳到插件自己的本地服务，那边是同源文档，可以自由 fetch。
(async () => {
  const msg = document.getElementById('msg');
  try {
    if (window.magpie && magpie.ready) await magpie.ready;

    // magpie web（服务在别处）时宿主会给 magpie.service；桌面窗口走 127.0.0.1
    const svc = (window.magpie && magpie.service) || null;
    const opts = (window.magpie && magpie.context && magpie.context.options) || {};
    const port = Number(opts.port) || 3489;
    const target = svc ? String(svc).replace(/\/$/, '') + '/' : 'http://127.0.0.1:' + port + '/';

    location.replace(target);
  } catch (e) {
    if (msg) msg.textContent = '启动失败：' + (e && e.message ? e.message : e);
  }
})();