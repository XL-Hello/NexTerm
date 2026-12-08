<h1 align="center">NexTerm Workbench</h1>

<p align="center">面向 Windows 开发者的多端点终端、SSH/SFTP 文件同步与快捷命令工作台</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

<p align="center">
  <img alt="版本" src="https://img.shields.io/badge/version-v1.0.3-0F7B0F">
  <img alt="支持 Windows" src="https://img.shields.io/badge/Windows-10%2F11%20x64-0067C0?logo=windows&logoColor=white">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-1.77%2B-DEA584?logo=rust&logoColor=black">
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
- **主/备主机容灾**：单个地址默认 3 秒超时，失败后自动切换到备用地址。认证**优先使用私钥，失败后自动降级为密码**。密码通过系统凭据库（`keyring`）在本机安全加密保存。
- **局域网 MAC 反查 IP**：路由器重启导致设备 IP 变化时，先查 ARP 缓存，未命中再扫描局域网。MAC 地址随服务器一同保存。

<p align="center">
  <img src="assets/screenshots/devices.png" width="1000" alt="设备管理">
</p>

> **工作区**

### 2. 多端点交互终端

基于 `xterm.js`、`russh` 与 Windows ConPTY（`portable-pty`）构建的统一终端工作区。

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

- Windows 10 / 11（x64），已安装 Microsoft Edge WebView2
- Node.js 22+ 与 npm 10+
- Rust 1.77.2+（`rustup`）与 Visual Studio C++ Build Tools（MSVC）

### 运行、测试与打包

```powershell
# 安装前端依赖
npm install

# 启动 Tauri 2 开发环境
npm run dev

# 一键构建便携版、归档至 release/ 并自动生成 SHA256SUMS.txt
# （例如 release/NexTerm-1.0.3-portable.exe）
npm run release

# 一键构建便携版 + 安装包（MSI / NSIS）并生成 SHA256SUMS.txt
npm run build

# 仅计算并刷新 release/ 目录下已有产物的 SHA-256 校验值
npm run release:sha256

# 一键同步版本号（package.json、Cargo.toml/Cargo.lock、tauri.conf.json 与双语 README）
npm run version:set -- 1.0.3

# 从 assets/ICON.png 一键重新生成桌面端与界面内全套图标
npm run icon:update

# 运行前端 / Rust 后端单元测试
npm test
npm run test:rust

# 清理 build/ 编译中间产物（追加 -- --all 同时清理 release/）
npm run clean
```

## 目录结构

```text
.
├── .cargo/config.toml        # 将 Cargo 编译中间产物统一输出至 build/cargo/
├── assets/                   # 应用图标（ICON.png）与 README 配图
├── config/                   # Vite、Vitest 与 TypeScript 配置文件
├── scripts/                  # Tauri 启动与发布产物归档脚本
├── src/
│   ├── renderer/             # React 19 + Tailwind CSS v4 界面、双语 i18n 与 Tauri API 桥接
│   ├── shared/               # 共享类型、路径安全校验、CWD 与快捷命令工具
│   └── tauri/                # Rust 后端、Tauri 2 命令、数据模型、服务与应用图标
├── tests/                    # Vitest 前端测试
├── build/                    # （已忽略）编译中间产物（build/web/、build/cargo/）
├── release/                  # （已忽略）最终发布产物（NexTerm-<版本号>-portable.exe）
└── package.json              # 脚本与前端依赖
```

## 技术栈

- [Tauri 2](https://v2.tauri.app/) 与 [Rust](https://www.rust-lang.org/)：桌面运行时与原生后端
- [React](https://react.dev/)、[TypeScript](https://www.typescriptlang.org/) 与 [Tailwind CSS](https://tailwindcss.com/)：桌面界面
- [xterm.js](https://xtermjs.org/)、[russh](https://github.com/Eugeny/russh) / `russh-sftp` 与 [portable-pty](https://crates.io/crates/portable-pty)：终端与 SSH/SFTP
- [Vite](https://vite.dev/)、[Vitest](https://vitest.dev/) 与 Cargo：构建与测试

## 许可证

NexTerm 基于 [MIT 许可证](LICENSE) 开源，可免费用于个人和商业用途。第三方组件继续遵循各自的许可证。
