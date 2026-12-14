# lingwu-plugin-dsh

灵坞（Lingwu）× DeepSeek Harness 官方桥接插件（Cordis 宿主插件）。

只做三件事，状态机 / 气泡 UI / 多 Agent 仲裁都在灵坞侧，不写 dsh 的数据文件：

1. **活跃会话过程**：订阅 `session/event`，整理回合/步/工具调用/回复片段；
2. **审批提示**：记录 `approval/asked` / `approval/decided`，关联同 `callId` 的 `tool/call` 参数摘要（命令、路径、URL、reason）；
3. **只读状态 + 控制口**：在 `127.0.0.1` 随机端口起 HTTP 服务（每次启动随机 token），把端口与令牌写入
   `~/.dsh/storages/lingwu-plugin-dsh/bridge.json` 供灵坞发现：
   - `GET /state` → 活跃会话、最近过程、待处理审批；
   - `POST /control` `{ "action": "cancel", "sessionId": "..." }` → 调用 `agent.cancel({ kind: "user" }, { keepInbox: true })` 终止当前回合。

## 兼容性

- 针对 DeepSeek Harness Desktop `0.3.0-rc.2` 开发；只依赖 Cordis 宿主提供的 `session/event`、`agents` 服务与 `agent.cancel()`。
- 不声明 `engines` / `peerDependencies` 的硬版本约束；dsh 升级后若内部接口变化，灵坞会回落到 projcache 只读观察器。
- 无第三方依赖；只 import Node 内建模块。

## 安装

推荐在灵坞面板 → **Agent 接入** 里点击「安装插件」，灵坞会下载 tag `v<version>` 的文件并写入
`~/.dsh/profiles/desktop`（`node_modules/lingwu-plugin-dsh`、`package.json` 的依赖与 `dsh.profile.bundles`），
重启 DeepSeek Harness 后生效。也可以手动：

```bash
cd ~/.dsh/profiles/desktop
# 将本仓库复制到 plugins/lingwu-plugin-dsh，并把 node_modules/lingwu-plugin-dsh
# 复制一份（或由 pnpm 安装）；在 package.json 的 dependencies 写
# "lingwu-plugin-dsh": "file:./plugins/lingwu-plugin-dsh"，并把
# "lingwu-plugin-dsh" 追加到 dsh.profile.bundles
```

## 卸载

删除 `~/.dsh/profiles/desktop/node_modules/lingwu-plugin-dsh`，并从 profile 的 `package.json`
移除 `dependencies` 与 `dsh.profile.bundles` 里的 `lingwu-plugin-dsh`，重启 DeepSeek Harness。

## 开发

```bash
npm test   # node --test test/*.test.mjs
```

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。
