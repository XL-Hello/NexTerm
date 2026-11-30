<h1 align="center">NexTerm Workbench</h1>

<p align="center">面向 Windows 开发者的多端点终端、SSH/SFTP 文件同步与快捷命令工作台</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

<p align="center">
  <img alt="候选版本" src="https://img.shields.io/badge/candidate-v1.0.1-0F7B0F">
  <img alt="支持 Windows" src="https://img.shields.io/badge/Windows-10%2F11%20x64-0067C0?logo=windows&logoColor=white">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-34-47848F?logo=electron&logoColor=white">
  <img alt="React" src="https://img.shields.io/badge/React-19-20232A?logo=react&logoColor=61DAFB">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white">
  <a href="LICENSE"><img alt="许可证" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center">
  <img src="assets/screenshots/terminal.png" width="1000" alt="NexTerm 交互终端">
</p>

## NexTerm 能做什么

NexTerm 在同一个工作区管理本机终端、WSL、SSH 服务器和 Android 设备。界面采用 Windows 11 Fluent 风格（浅色与深色主题跟随系统），各设备的连接、终端和同步任务互相独立。

> **设备**

### 1. 设备与内置环境管理

设备管理按内置环境、SSH 和 ADB 分组，多台设备可并行在线。

- **内置环境免配置**：自动识别 **PowerShell**、**PowerShell 7**、**CMD**、**Git Bash** 与已安装的 **WSL** 发行版，可为每个环境设置常用工作路径预设和菜单显隐。
- **多服务器并行在线**：每台 SSH 服务器拥有独立的连接生命周期。
- **通过 ADB 接入 Android**。在「NexTerm → 全局设置」开启 ADB，可从 PATH 和 Android SDK Platform Tools 位置自动检测，也可手动输入或选择 `adb.exe` 的完整路径。连接并授权设备后，在「设备管理 → 受管设备(ADB)」刷新列表。
- **主/备主机容灾**：单个地址默认 3 秒超时，失败后自动切换到备用地址。认证**优先使用私钥，失败后自动降级为密码**。密码通过 Windows DPAPI（`safeStorage`）在本机加密保存。
- **局域网 MAC 反查 IP**：路由器重启导致设备 IP 变化时，先查 ARP 缓存，未命中再扫描局域网。MAC 地址随服务器一同保存。

<p align="center">
  <img src="assets/screenshots/devices.png" width="1000" alt="设备管理">
</p>

> **工作区**

### 2. 多端点交互终端

基于 `xterm.js`、`ssh2` 与 Windows ConPTY（`@lydell/node-pty`）构建的统一终端工作区。

- **多选筛选条**：可在 PowerShell、WSL 与多台 SSH 服务器之间多选筛选标签页，被隐藏的标签页在后台保持运行。
- **ADB 终端**。在「交互终端 → 新建标签」依次选择在线设备和工作路径。预设按设备序列号保留，断连后可在原标签重新打开 Shell。
- **统一标签栏**：用颜色微标区分来源，支持就地重命名、通过 `+ ▾` 按环境与路径预设新建，以及 **复制标签**（自动继承当前工作目录）。
- **顺手的细节**：`Ctrl + 滚轮` 缩放字号（`Ctrl + 0` 重置）；右键菜单在选中文本时提供 **复制 / 存为快捷命令**，未选中时提供 **粘贴 / 全选 / 清屏 / 重连**。

### 3. 快捷命令面板

内嵌在终端视图中、可调整宽度的滑出面板，不用再反复手敲复杂的多行调试命令。

- **分组与作用域**：多行命令按可折叠分组管理，作用域可选 **全局** 或 **单机专属**，并带有适用环境标签（`通用 / SSH / 本机 / WSL / ADB`），命令也可单独设置适用环境。与当前终端匹配的分组会高亮。
- **逐行执行**：按目标终端适配换行符（PowerShell/CMD 用 `\r`，WSL/SSH/Git Bash 用 `\n`）。可在 **当前标签**（`▶`）或 **新标签**（`▶+`）中运行，可开启执行前确认。ADB 专用命令在 Android Shell 中运行，会话断开或重建时停止发送剩余行。
- **导入 / 导出**：勾选分组导出为 JSON，在其他电脑上合并导入。

<p align="center">
  <img src="assets/screenshots/quick-commands.png" width="1000" alt="快捷命令面板">
</p>

> **同步**

### 4. 全局文件同步

在「文件同步 → 新增 / 编辑 → 设备匹配」分别选择来源和目标的类型、设备及路径。

- **传输范围**。SSH ↔ 本机支持现有单次、定时、拷贝和镜像模式。本机 → 本机、ADB ↔ 本机、SSH ↔ SSH、ADB ↔ SSH 支持单次拷贝。远端互传由本机中转，当前候选版关闭 ADB ↔ ADB。
- **严格单向 `SRC → DST`**：支持 **单纯拷贝**（覆盖同名文件、保留其余文件）与 **完全同步**（先清空目标端再完整复制），一键反转方向（`⇄`）。
- **执行确认**显示两端设备、完整路径及覆盖风险。新设备组合使用完整目标路径，复制单个文件时需填写目标文件名。
- **安全防护**：硬性拦截高危目标路径（`C:\`、`D:\`、`C:\Users\*`、`/`、`/home`、`~` 等），目标路径存在父子关系的任务不能并发，运行期间锁定编辑。原有 SSH ↔ 本机任务在断连时可挂起，重连后恢复。新增单次传输失败后，可查看失败阶段并重新确认执行。
- **单条门禁与实时日志**：某台设备离线时，只置灰它自己的条目。底部可折叠日志抽屉支持按设备和任务筛选。

<p align="center">
  <img src="assets/screenshots/file-sync.png" width="1000" alt="文件同步">
</p>

> **桌面体验**

### 5. 桌面端细节

- **单行标题栏**：`NexTerm / 视图 / 帮助` 菜单与窗口控制按钮、**置顶** 按钮合并在同一行。
- **中英文即时切换**：默认 English，可在 `NexTerm → Settings` 中即时切换为简体中文，无需重启，也不会断开活动会话。
- **Fluent 浅色 / 深色主题**：跟随系统，也可手动指定。

## 从源码构建

### 环境要求

- Windows 10 / 11（x64）
- Node.js 22.12+（22.x 系列）或 Node.js 24 LTS
- npm 10 或更高版本

终端依赖的 `@lydell/node-pty` 自带 Windows x64 预编译二进制，无需安装 Visual Studio C++ Build Tools。

### 运行、测试与打包

```powershell
# 安装依赖
npm install

# 启动开发环境
npm run dev

# 类型检查并构建生产版本
npm run build

# 运行测试
npx vitest run

# 打包 Windows x64 便携版可执行文件（产物位于 dist/）
npm run build:win
```

> [!NOTE]
> **npm 12+**：`package.json` 已通过 `allowScripts` 批准 `electron` 与 `esbuild` 的安装脚本。若运行 `npm run dev` 仍提示 `Error: Electron uninstall`，请执行 `npm install-scripts approve electron esbuild`，再执行 `npm rebuild electron esbuild`。

> [!TIP]
> **下载 Electron 较慢（如国内网络）**：在项目根目录自行新建本地 `.npmrc`（已被 `.gitignore` 忽略），写入：
> ```ini
> electron_mirror=https://npmmirror.com/mirrors/electron/
> electron_builder_binaries_mirror=https://npmmirror.com/mirrors/electron-builder-binaries/
> ```

## 目录结构

```text
.
├── assets/screenshots/       # README 配图
├── src/
│   ├── main/                 # Electron 主进程与 IPC 注册
│   │   └── services/         # SSH 会话、同步引擎、终端、MAC 反查、配置存储
│   ├── preload/              # 类型安全的 contextBridge 接口
│   ├── renderer/             # React 19 + Tailwind CSS v4 界面与双语 i18n
│   └── shared/               # 共享类型、路径安全校验、CWD 与快捷命令工具
├── tests/                    # Vitest 测试
├── electron.vite.config.ts   # electron-vite 构建配置
└── package.json              # 脚本、依赖与 electron-builder 打包配置
```

## 技术栈

- [Electron](https://www.electronjs.org/)：桌面运行时
- [React](https://react.dev/)、[TypeScript](https://www.typescriptlang.org/) 与 [Tailwind CSS](https://tailwindcss.com/)：桌面界面
- [xterm.js](https://xtermjs.org/)、[ssh2](https://github.com/mscdex/ssh2) 与 [node-pty](https://github.com/lydell/node-pty)：终端与 SSH/SFTP
- [electron-vite](https://electron-vite.org/) 与 [Vitest](https://vitest.dev/)：构建与测试

## 许可证

NexTerm 基于 [MIT 许可证](LICENSE) 开源，可免费用于个人和商业用途。第三方组件继续遵循各自的许可证。
