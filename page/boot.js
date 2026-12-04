// 带路页：sandbox iframe 的 CSP 是 connect-src 'none'，
// 唯一能做的联网动作是导航自己 —— 跳到插件自己的本地服务，那边是同源文档，可以自由 fetch。
//
// ⚠ WebKit 对「导航到拒绝连接的地址」**保持原文档且不报错**（magpie 官方文档记录过这个行为）：
// 服务还没起时 replace 一次是静默失败，页面会永远停在 loading。所以必须轮询重试。
// 跳成功后整个文档被替换，这里的定时器随文档一起销毁，不会继续跑。
(async () => {
  const msg = document.getElementById('msg');
  try {
    if (window.magpie && magpie.ready) await magpie.ready;

    // magpie web（服务在别处）时宿主会给 magpie.service；桌面窗口走 127.0.0.1
    const svc = (window.magpie && magpie.service) || null;
    const opts = (window.magpie && magpie.context && magpie.context.options) || {};
    const port = Number(opts.port) || 3489;
    const target = svc ? String(svc).replace(/\/$/, '') + '/' : 'http://127.0.0.1:' + port + '/';

    const MAX = 45;          // 45 × 2s = 90s，够宿主冷启动
    let tries = 0;
    const go = () => {
      if (tries >= MAX) {
        if (msg) msg.textContent = `本地服务没起来（试了 ${MAX} 次，${target}）—— 重启 magpie 或确认插件是 on`;
        return;
      }
      tries++;
      if (msg && tries > 1) msg.textContent = `等待本地服务启动…（第 ${tries} 次）`;
      location.replace(target);
      setTimeout(go, 2000);
    };
    go();
  } catch (e) {
    if (msg) msg.textContent = '启动失败：' + (e && e.message ? e.message : e);
  }
})();
