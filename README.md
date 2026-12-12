# dsh-session-manager-enhanced

**DSH Web 的会话与消息管理增强版。** 把所有工作区的会话放到一处浏览、按消息内容检索、批量清理不再需要的会话。

**Session & message management for the DSH Web UI.** Browse sessions across workspaces, search their messages, and clean up the conversations you no longer need.

---

## 状态 / Status

`0.0.1` 是**可安装的骨架版本**：包清单、bundle patch、中英文显示元数据与图标已经就位，可以在 **插件 / Plugin Manager** 中安装并显示。会话列表、消息检索与清理等管理页面将在 `0.1.0` 随功能范围一起实现，本仓库不承诺尚未实现的行为。

`0.0.1` is the installable skeleton: manifest, bundle patch, bilingual display metadata and icon are in place, and the bundle installs and appears in Plugin Manager. The management page (session list, message search, cleanup) arrives in `0.1.0` together with the agreed scope; this repository does not claim behavior that is not implemented.

## 环境需求 / Requirements

- DeepSeek Harness `>=0.2.3-alpha.2 <0.4.0-0`（`engines.dsh`，宿主声明 / host declaration）
- DSH Web 界面（`dsh web` 或 Desktop）

## 安装 / Install

```sh
dsh plugin add "<本目录绝对路径>"
```

或 **插件 → 添加插件 → 本地目录**，然后刷新 Web 界面。

## 分类 / Category

- 插件目录分类：**会话与消息**（`category: session`）
- 提交到 awesome-dsh-plugin 的条目保存在 [`docs/awesome-entry.yml`](docs/awesome-entry.yml)

## 仓库结构 / Layout

```
package.json           清单：engines.dsh、dsh.bundle.patch、exports、files
cordis.patch.yml       bundle patch：插入插件行
index.js               Host 端插件入口（当前为骨架）
locale/en.json         英文标题与描述
locale/zh.json         中文标题与描述
icon.svg               插件图标
assets/icon-180.png    插件目录卡片图标（位图）
docs/awesome-entry.yml 插件目录条目（category: session）
```

## 开发 / Development

```sh
npm run check   # node --check index.js
```

## 许可 / License

MIT
