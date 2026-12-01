<h1 align="center">NexTerm Workbench</h1>

<p align="center">A Windows desktop workbench for multi-endpoint terminals, SSH/SFTP file sync and reusable quick commands</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="Release candidate" src="https://img.shields.io/badge/version-v1.0.2-0F7B0F">
  <img alt="Platform" src="https://img.shields.io/badge/Windows-10%2F11%20x64-0067C0?logo=windows&logoColor=white">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-1.77%2B-DEA584?logo=rust&logoColor=black">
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
- **Primary / backup host failover**: default 3 s timeout per host, then automatic switch to the backup. Authentication tries the **private key first, then falls back to the password**. Passwords are stored securely in the OS credential store (`keyring`).
- **LAN MAC-to-IP lookup**: finds a device whose DHCP address changed after a router reboot, using the ARP cache first and a LAN scan if needed. The MAC is saved with the server.

<p align="center">
  <img src="assets/screenshots/devices.png" width="1000" alt="Device management">
</p>

> **Workspace**

### 2. Multi-Endpoint Terminal

One terminal workspace built on `xterm.js`, `russh` and Windows ConPTY (`portable-pty`).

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

- Windows 10 / 11 (x64) with Microsoft Edge WebView2
- Node.js 22+ and npm 10+
- Rust 1.77.2+ (`rustup`) and Visual Studio C++ Build Tools (MSVC)

### Run, test and package

```powershell
# Install frontend dependencies
npm install

# Start Tauri 2 in development mode
npm run dev

# Build portable release binary, collect into release/, and generate SHA256SUMS.txt
# (e.g. release/NexTerm-1.0.2-portable.exe)
npm run release

# Build release binary + installers (MSI / NSIS) and generate SHA256SUMS.txt
npm run build

# Print and refresh SHA-256 checksums for existing files in release/
npm run release:sha256

# Sync version across package.json, Cargo.toml/Cargo.lock, tauri.conf.json & READMEs
npm run version:set -- 1.0.3

# Regenerate desktop & UI icons from assets/ICON.png
npm run icon:update

# Run frontend / Rust unit tests
npm test
npm run test:rust

# Clean build/ intermediates (add -- --all to also clean release/)
npm run clean
```

## Project Structure

```text
.
├── .cargo/config.toml        # Redirects Cargo build artifacts to build/cargo/
├── assets/                   # App icon (ICON.png) and README screenshots
├── config/                   # Vite, Vitest, and TypeScript configuration files
├── scripts/                  # Tauri runner & release artifact collection scripts
├── src/
│   ├── renderer/             # React 19 + Tailwind CSS v4 UI, i18n, and Tauri API bridge
│   ├── shared/               # Shared types, path safety, CWD and quick-command utilities
│   └── tauri/                # Rust backend, Tauri 2 commands, models, services & icons
├── tests/                    # Vitest suites
├── build/                    # (git-ignored) Build intermediates (build/web/, build/cargo/)
├── release/                  # (git-ignored) Final release outputs (NexTerm-<ver>-portable.exe)
└── package.json              # Scripts and frontend dependencies
```

## Tech Stack

- [Tauri 2](https://v2.tauri.app/) & [Rust](https://www.rust-lang.org/): desktop runtime and native backend
- [React](https://react.dev/), [TypeScript](https://www.typescriptlang.org/) and [Tailwind CSS](https://tailwindcss.com/): UI
- [xterm.js](https://xtermjs.org/), [russh](https://github.com/Eugeny/russh) / `russh-sftp` and [portable-pty](https://crates.io/crates/portable-pty): terminals and SSH/SFTP
- [Vite](https://vite.dev/), [Vitest](https://vitest.dev/) and Cargo: build and tests

## License

NexTerm is released under the [MIT License](LICENSE), free for personal and commercial use. Third-party components keep their own licenses.
