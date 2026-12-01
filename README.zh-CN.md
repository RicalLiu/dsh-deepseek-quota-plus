# 💰 dsh-deepseek-quota-plus

**简体中文** · [English](README.md)

DeepSeek 额度插件(DeepSeek Harness / DSH Web 版):余额、今日消费、当前会话费用,全部嵌在输入工具栏里,只使用官方主题 token。

针对 **DSH `0.2.2-rc.5`** 编写并实测(Web 与 Desktop profile)。旧版 DSH 不能用:Host 半区依赖 `sessionPersistence` 的 handle 接口与 `deepseekAccount` 服务,浏览器半区依赖当前的 slot 契约。

| 余额 | 今日消费 | 会话费用 | 快捷链接 |
| --- | --- | --- | --- |
| 总余额 / 充值 / 赠送,可用状态 | 经账号登录取平台官方数值 | 实时计价 + 全量日志回放 | 充值 / 用量 / 发票 |

## ✨ 功能特性

- **输入工具栏徽标**:与模型选择器同排的余额按钮,默认透明,悬停才浮现背景,融进原生工具栏。
- **常驻读条**:输入框下方一行 `今日 ¥x.xx · 本会话 ¥x.xxx`。
- **完整面板**:总余额 / 充值余额 / 赠送余额、可用状态、今日消费、本会话费用、刷新时间。
- **官方今日消费,零配置**:应用内已登录 DeepSeek 时,Host 半区从账号服务取出平台会话,直接调官方用量接口。粘贴浏览器 `userToken` 只作为“未登录”时的兜底。
- **费用公式悬浮提示**:会话费用这一行悬停即显示逐项算式 —— `输入(未命中) 144,063 tokens × ¥3.00/M = ¥0.432`,三个桶各一行,最后给合计。
- **整段会话计价**:每条 `assistant/message` 都从持久化日志重新计价,因此插件安装之前的对话也计入。
- **零配置**:余额直接复用模型提供商已在用的 `DEEPSEEK_API_KEY`。
- **一键跳转**:💰 充值 → `/top_up`、📊 用量 → `/usage`、🧾 发票 → `/billing`。
- **跟随主题与语言**:只用 `--dsw-alias-*` 官方 token,明暗自适应;提供中英文展示元数据。

## 🖼 截图

![DeepSeek 额度面板](docs/demo.jpeg)

> 截图早于“改用账号登录”这次改动:登录状态下面板已不再显示手动 token 输入框。

## 📥 安装

需要 DSH `0.2.2` 及以上,以及 [pnpm](https://pnpm.io/installation)。

**图形界面**:克隆或下载本仓库,打开 **设置 → 插件 → 添加插件**,选择 `dsh-deepseek-quota-plus` 目录,然后启用。

**命令行**:

```sh
git clone https://github.com/RicalLiu/dsh-deepseek-quota-plus.git
dsh plugin --profile web add ./dsh-deepseek-quota-plus
```

`dsh plugin` 转发给 pnpm,只负责装包;还要把 bundle 写进该 profile 的 `dsh.profile.bundles`(`~/.dsh/profiles/<profile>/package.json`),它的补丁层才会生效:

```json
{
  "dsh": { "profile": { "bundles": ["…", "dsh-deepseek-quota-plus"] } }
}
```

然后重启应用(`dsh web`);或在「插件」页把它关一次再开,这会重新组合 profile,不必重启。最后刷新页面。

## ⚙️ 配置

- **API Key**:读取 `DEEPSEEK_API_KEY`(在 **设置 → 模型** 中填写,或在启动环境里导出),无需手填。
- **今日官方消费**:走应用内的账号登录。插件调用 `deepseekAccount.getPlatformSession()` 取平台会话,以 `x-dsh-auth-token` 请求官方用量接口,不需要任何粘贴动作。
- **兜底 token(仅未登录时)**:在面板(💰 → "保存 token")粘贴浏览器 `userToken`,或把 `DEEPSEEK_PLATFORM_TOKEN` 写进 `~/.dsh/.credentials.yaml`。取法:[platform.deepseek.com](https://platform.deepseek.com) → DevTools → Console → `JSON.parse(localStorage.getItem('userToken')).value`。

既未登录也没有兜底 token 时,今日消费回退为余额差值估算,以 `≈` 前缀标注"估算"。

## 🔄 相对首版改了什么

首版是对着更早的 DSH API 写的。下面这些是让它在 `0.2.2` 上真正跑起来所必需的修正:

| 在 0.2.2 上的问题 | 现象 | 修法 |
| --- | --- | --- |
| `import { credentialRef } from "@deepseek-ai/dsh-credentials"` | Host 半区加载失败——profile 插件解析不到这个包 | 品牌函数本身就是恒等转换,凭据引用改用字符串字面量,去掉运行期依赖 |
| `sessionPersistence.readRaw()` / `readStoredRevision()` 已被移除 | 本会话费用恒为空 | 改用 `stat()` 取 revision、`open(id, 'read')` 取校验后的事件日志 |
| `useSessions(s => s.current)` | 面板拿不到当前会话,费用永远空白 | 由 session 作用域的入口/读条发布 `sessionId`,root 作用域面板订阅 |
| `dsh.client.inject: ["slots"]` | 指向一个不存在的包 | 去掉,改 `immediately: true` |
| 没有 `locale/*.json`、没有图标 | 插件行只显示包名 + 默认图 | 补中英文元数据与原创图标 |
| 路由注册成 `/api/*` 精确路径 | 会遮蔽应用自身对 `/api` 前缀的登录态校验 | 路径不变,写接口额外要求同源 + JSON 正文 |
| 必须手工粘贴 `userToken` | 官方消费多一道手填步骤 | 从账号会话取(`x-dsh-auth-token`),手动 token 降级为未登录兜底 |
| README 宣传了费用公式却没有实现 | —— | 会话费用行现在带逐项算式的悬浮提示 |

## 🏗 架构

| 部分 | 文件 | 职责 |
| --- | --- | --- |
| Host 半区 | `lib/index.js` | 注册 `GET /api/deepseek-balance`、`GET /api/deepseek-session-cost`、`POST /api/deepseek-set-platform-token`;经 `ctx.deepseekAccount.getPlatformSession()` 解析平台会话;订阅 `session/event` 对每条 `assistant/message` 计价 |
| 定价引擎 | `lib/pricing.js` | 官方价格表引擎(政策时间线 + 峰谷定价),移植自 [dsh-web-billing](https://github.com/bpc-oss/dsh-web-billing)(MIT) |
| 浏览器半区 | `lib/client.js` | `dsh.client` bundle,注册工具栏徽标、composer dock 读条与 overlay 面板 |
| 组合层 | `cordis.patch.yml` | `dsh.bundle` 补丁层,插入加载条目 |

### 数据来源

1. **余额** —— `GET https://api.deepseek.com/user/balance`,带 `DEEPSEEK_API_KEY`。
2. **今日消费(官方)** —— `platform.deepseek.com/api/v0/usage/cost?month=&year=`,用账号会话(`x-dsh-auth-token`)鉴权;未登录时用粘贴的 `userToken`(`Authorization: Bearer`)。私有接口,可能随时变更。
3. **今日消费(估算)** —— 余额差值 `max(0, 当日开盘余额 − 当前余额)`,持久化到 `$DSH_HOME/storages/deepseek-quota-day.json`。
4. **会话费用** —— 每条 `assistant/message` 按官方价格表计价;整段会话从持久化日志回放。

## 🔒 安全

- 浏览器只访问三条本地路由,API Key 与账号会话都不会进入页面。
- 除 `api.deepseek.com` 与 `platform.deepseek.com` 外不连接任何地址。
- 粘贴的 token 经 DSH credentials 服务存储,绝不回显到 UI。
- 这三条是 `webServer` 上的原生路由,不经过应用自身的 `/api` 鉴权,因此写接口额外要求同源 + JSON 正文(跨站表单构造不出来),且任何响应都不带 token。

## ⚠️ 限制

- 用量接口是平台私有 API,一旦结构变化,今日消费会回落为估算,面板会把原因显示出来。
- 余额仍走 API Key,所以即使已登录账号也需要 `DEEPSEEK_API_KEY`。
- 费用按公开价格表计算,不是账单口径;官方调价需要更新 `lib/pricing.js`。
- 面板只有中英文文案;截图早于“改用账号登录”的界面。

## 🙏 致谢

- [dsh-deepseek-quota](https://github.com/yingjunnan/dsh-deepseek-quota)(MIT)—— 本项目重构的原始余额组件;网络层、会话费用回放与日差值逻辑源自于此。
- [dsh-web-billing](https://github.com/bpc-oss/dsh-web-billing)(MIT)—— 官方定价引擎。
- [dsh-balance-plugin](https://github.com/Francis-Xavier-code/dsh-balance-plugin)—— 输入工具栏入口布局参考。

完整的第三方归属声明见 [NOTICE](NOTICE);项目贡献者见 [AUTHORS](AUTHORS)。

## 📄 许可证

MIT
