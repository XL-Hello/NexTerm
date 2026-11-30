<h1 align="center">NexTerm Workbench</h1>

<p align="center">A Windows desktop workbench for multi-endpoint terminals, SSH/SFTP file sync and reusable quick commands</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="Release candidate" src="https://img.shields.io/badge/candidate-v1.0.1-0F7B0F">
  <img alt="Platform" src="https://img.shields.io/badge/Windows-10%2F11%20x64-0067C0?logo=windows&logoColor=white">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-34-47848F?logo=electron&logoColor=white">
  <img alt="React" src="https://img.shields.io/badge/React-19-20232A?logo=react&logoColor=61DAFB">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center">
  <img src="assets/screenshots/terminal.png" width="1000" alt="NexTerm interactive terminal">
</p>

## What NexTerm Does

NexTerm brings local shells, WSL distributions, SSH servers and Android devices into one workspace. It follows the Windows 11 Fluent look (light and dark themes follow the system), and keeps every device's connection, terminal and sync tasks independent of each other.

> **Devices**

### 1. Device & Environment Management

Devices lists built-in environments, SSH servers and ADB devices in separate groups. Connections stay online in parallel.

- **Built-in environments, zero config**: auto-discovers **PowerShell**, **PowerShell 7**, **CMD**, **Git Bash** and installed **WSL** distributions, with per-environment working-directory presets and menu visibility toggles.
- **Multiple SSH servers online at once**: each server has its own connection lifecycle.
- **Android over ADB**: in **NexTerm → Settings**, enable ADB. NexTerm looks for `adb.exe` in PATH and Android SDK Platform Tools locations. You can also enter or browse to the full path. Under **Devices → Managed Devices (ADB)**, refresh after connecting and authorizing the device.
- **Primary / backup host failover**: default 3 s timeout per host, then automatic switch to the backup. Authentication tries the **private key first, then falls back to the password**. Passwords are encrypted locally with Windows DPAPI (`safeStorage`).
- **LAN MAC-to-IP lookup**: finds a device whose DHCP address changed after a router reboot, using the ARP cache first and a LAN scan if needed. The MAC is saved with the server.

<p align="center">
  <img src="assets/screenshots/devices.png" width="1000" alt="Device management">
</p>

> **Workspace**

### 2. Multi-Endpoint Terminal

One terminal workspace built on `xterm.js`, `ssh2` and Windows ConPTY (`@lydell/node-pty`).

- **Multi-select filter bar**: filter tabs across PowerShell, WSL and several SSH servers at once. Hidden tabs keep running in the background.
- **ADB shells**: in **Terminal → New tab**, pick an online ADB device and then a working-directory preset or the default directory. Presets stay with the serial number when the device is offline. Reconnect from the interrupted tab to reopen its shell.
- **Unified tab bar**: color-coded source badges, inline renaming, working-directory presets via `+ ▾`, and **Duplicate Tab** that inherits the live working directory.
- **Ergonomics**: `Ctrl + Wheel` font zoom (`Ctrl + 0` resets) and a context menu: **Copy** / **Save as Quick Command** for a selection; **Paste** / **Select All** / **Clear** / **Reconnect** otherwise.

### 3. Quick Commands

A resizable slide-out drawer inside the terminal view, so you stop retyping long debug commands.

- **Groups and scopes**: collapsible groups of multi-line commands, scoped **Global** or **per server**, tagged by environment type (`All / SSH / Local / WSL / ADB`). Commands can also override their group environment. Groups matching the active terminal are highlighted.
- **Line-by-line execution**: line endings adapt to the target shell (`\r` for PowerShell/CMD, `\n` for WSL/SSH/Git Bash). Run in the **current tab** (`▶`) or a **new tab** (`▶+`), with optional confirmation. ADB-specific commands run in Android Shell. Sending a multi-line command stops if the session disconnects or changes.
- **Import / export**: export selected groups as JSON and merge-import them on another machine.

<p align="center">
  <img src="assets/screenshots/quick-commands.png" width="1000" alt="Quick commands panel">
</p>

> **Synchronization**

### 4. Global File Sync

In **File Sync → Add/Edit → Device pairing**, pick a local, SSH or ADB endpoint and path on each side.

- **SSH ↔ local** supports the existing one-off and scheduled copy and mirror modes. Local → local, ADB ↔ local, SSH ↔ SSH and ADB ↔ SSH support one-time copy. Transfers between two remote endpoints stage files on the PC. ADB ↔ ADB is disabled in this candidate.
- **Strict one-way `SRC → DST`**: **Copy** (overwrite same-name files, keep the rest) or **Mirror** (clear the target, then copy everything). One click flips the direction (`⇄`).
- **Confirmation** shows both endpoints, full paths and overwrite risk. For the new one-time pairings, enter the full target path, including the file name when copying a single file.
- **Built-in safeguards**: high-risk targets are blocked (`C:\`, `D:\`, `C:\Users\*`, `/`, `/home`, `~`, …), overlapping target paths cannot run concurrently, and editing is locked while a task runs. Existing SSH ↔ local tasks can suspend and resume after reconnecting. A failed one-time transfer can be started again after reviewing its result.
- **Per-item gating and live logs**: an offline server only disables its own items. A collapsible log drawer filters by device and task.

<p align="center">
  <img src="assets/screenshots/file-sync.png" width="1000" alt="File synchronization">
</p>

> **Desktop**

### 5. Desktop Details

- **Single-row title bar**: the `NexTerm / View / Help` menu shares the row with the window controls and an **Always on Top** pin.
- **Bilingual UI**: English by default; switch to 简体中文 in `NexTerm → Settings` instantly, without restarting or dropping sessions.
- **Fluent light / dark themes**: follow the system, or pick one.

## Build from Source

### Requirements

- Windows 10 / 11 (x64)
- Node.js 22.12+ in the 22.x line or Node.js 24 LTS
- npm 10 or later

The terminal uses `@lydell/node-pty`, which ships prebuilt Windows x64 binaries, so Visual Studio C++ Build Tools are not required.

### Run, test and package

```powershell
# Install dependencies
npm install

# Start in development mode
npm run dev

# Type-check and build production bundles
npm run build

# Run the tests
npx vitest run

# Package a Windows x64 portable executable (output in dist/)
npm run build:win
```

> [!NOTE]
> **npm 12+**: `package.json` already approves the install scripts of `electron` and `esbuild` (`allowScripts`). If `npm run dev` still reports `Error: Electron uninstall`, run `npm install-scripts approve electron esbuild`, then `npm rebuild electron esbuild`.

> [!TIP]
> **Slow Electron download (e.g. in China)**: create a local `.npmrc` (git-ignored) with
> ```ini
> electron_mirror=https://npmmirror.com/mirrors/electron/
> electron_builder_binaries_mirror=https://npmmirror.com/mirrors/electron-builder-binaries/
> ```

## Project Structure

```text
.
├── assets/screenshots/       # README screenshots
├── src/
│   ├── main/                 # Electron main process, IPC handlers
│   │   └── services/         # SSH sessions, sync engine, terminals, MAC lookup, config store
│   ├── preload/              # Typed contextBridge API
│   ├── renderer/             # React 19 + Tailwind CSS v4 UI and i18n
│   └── shared/               # Shared types, path safety, CWD and quick-command utilities
├── tests/                    # Vitest suites
├── electron.vite.config.ts   # electron-vite build configuration
└── package.json              # Scripts, dependencies, electron-builder config
```

## Tech Stack

- [Electron](https://www.electronjs.org/): desktop runtime
- [React](https://react.dev/), [TypeScript](https://www.typescriptlang.org/) and [Tailwind CSS](https://tailwindcss.com/): UI
- [xterm.js](https://xtermjs.org/), [ssh2](https://github.com/mscdex/ssh2) and [node-pty](https://github.com/lydell/node-pty): terminals and SSH/SFTP
- [electron-vite](https://electron-vite.org/) and [Vitest](https://vitest.dev/): build and tests

## License

NexTerm is released under the [MIT License](LICENSE), free for personal and commercial use. Third-party components keep their own licenses.
