# magpie-hindsight-config

Configure [Hindsight](https://github.com/vectorize-io/hindsight) memory library's LLM routing from inside magpie — pick a model from your gateway's list, click apply, the daemon restarts and takes it.

一个 magpie 插件：在 magpie 里配置 Hindsight 记忆库用哪个模型（主 + 备），改完一键重启 daemon 生效。

## Install

仓库是**私有**的，所以不能用 `github:` 装 —— bun 拉 tarball 走匿名 API，私有仓库直接 404。用本地路径装：

```bash
git clone git@github.com:tom-hanks/magpie-hindsight-config.git ~/agent-workspace/magpie-hindsight-plugin
magpie plugin add ~/agent-workspace/magpie-hindsight-plugin
magpie plugin off ~/agent-workspace/magpie-hindsight-plugin   # add 之后服务不会自己起
magpie plugin on  ~/agent-workspace/magpie-hindsight-plugin
```

装完在 magpie 侧边栏的 Plugins 组里出现 **Hindsight 模型**，服务在 `127.0.0.1:3489`。

插件的 id 是**那个路径**，不是包名 —— 之后 `plugin off/on/rm` 都得传路径。改本地代码不用 push 也不用 update，`off`+`on` 就是最新；push 只当异地备份。

## What it does

Reads and writes the `HINDSIGHT_API_LLM_LITELLMROUTER_CONFIG` line in `~/.hindsight/profiles/hermes.env`:

- **主模型**：从 magpie 的 `/v1/models` 拉 132 个 id 供你选，写入 `default` 成员
- **备份模型**：只读展示。主模型是 magpie 路由组时通常不需要单独备份，卡片会说明组内已兜底
- **状态**：daemon 是否健康、PID、启动时间、配置文件 mtime
- **漂移提示**：文件改了但 daemon 没重启时，顶部亮黄条
- **应用并重启**：先备份 `hermes.env.bak-<时间>-plugin`，再写配置、`SIGTERM` daemon，轮询 `/health` 到恢复
- **测试抽取**：调一次 `dry-run-extract`，看 token 用量和抽取条数

API key 一律打码显示（`ak-0…a8 (35)`），不落页面。

## Requirements

- magpie 在跑，网关在 `http://127.0.0.1:3425/v1`
- Hindsight daemon 在 `http://127.0.0.1:9177`
- `~/.hindsight/profiles/hermes.env` 里有 `HINDSIGHT_API_LLM_PROVIDER=litellmrouter`

只读不写的场景（比如 Hindsight 不是走 litellmrouter）也能打开，只是主模型那块显示"—"。

## How it works

magpie 的 page 跑在 `sandbox="allow-scripts"` 的 iframe 里，CSP 是 `connect-src 'none'`，碰不了文件系统。所以这是标准的 **page + page.service** 形态：`page/index.html` 只是带路页，导航到插件自己起的 `127.0.0.1:3489`，那边是同源文档，可以自由 fetch。

```
package.json    magpie.page.service.port = 3489
index.js        export default { id, server: async (input, options) => ... }
lib/server.js   node:http：/ 返 UI，/api/{state,models,apply,test}
page/index.html 带路页（bridge.js + boot.js）
page/ui.html    真界面
```

## Remove

```bash
magpie plugin rm ~/agent-workspace/magpie-hindsight-plugin
lsof -nP -iTCP:3489 -sTCP:LISTEN   # 宿主是共享单例，确认端口真的放了
```

## License

MIT
