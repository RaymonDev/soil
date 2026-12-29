<div align="center">

<img src="assets/icon.svg" alt="" width="112">

# Soil

**A desktop LaTeX editor that works offline and syncs with Overleaf.**

[![Latest release](https://img.shields.io/github/v/release/RaymonDev/soil?label=release&color=2a7a45)](https://github.com/RaymonDev/soil/releases/latest)

Download for
[**Windows**](https://github.com/RaymonDev/soil/releases/latest/download/Soil-windows-x64.exe) ·
[**macOS** (Apple silicon)](https://github.com/RaymonDev/soil/releases/latest/download/Soil-mac-arm64.dmg) ·
[**macOS** (Intel)](https://github.com/RaymonDev/soil/releases/latest/download/Soil-mac-x64.dmg) ·
[**Linux**](https://github.com/RaymonDev/soil/releases/latest/download/Soil-linux-x64.AppImage)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/editor-dark.png">
  <img src="docs/editor-light.png" alt="Soil with a paper open: the project's files on the left, the LaTeX source in the middle and the compiled PDF on the right.">
</picture>

Soil keeps your Overleaf projects in ordinary folders on your computer. You write in the editor that powers VS Code, compile without waiting for a server, and push when you are ready. Your co-authors can stay on overleaf.com.

You don't need to install LaTeX first: Soil downloads its own copy the first time you open it.

## What it does

**Syncs with Overleaf.** Sign in with your usual account, SSO and two-factor included, and pick a project from the list. Before a push, Soil shows you every file that is about to change. If you and a co-author edited the same lines, it marks both versions in the file and pushes nothing until you choose.

**Keeps working offline.** Edit, compile and commit without a connection. When you are back online, Soil offers to push what is waiting.

**Compiles the right document.** Press compile in any chapter and you get the whole document. Soil follows `\input`, `\include`, `subfiles` and `% !TeX root`. Missing packages are installed on the way, and errors appear on the line that caused them.

**Compiles as you type**, if you want it to: 5 seconds after your last change, 1.5 seconds after it, or only when you ask.

**Answers questions about your text.** The optional assistant uses [Ollama](https://ollama.com), so the model runs on your computer.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/projects-dark.png">
  <img src="docs/projects-light.png" alt="The start screen, with recent projects and the list of projects on Overleaf.">
</picture>

## Install

The download links at the top of this page always give you the [latest release](https://github.com/RaymonDev/soil/releases/latest).

The installers are not signed with a paid certificate, so your system will warn you the first time:

- **Windows:** choose *More info*, then *Run anyway*.
- **macOS:** try to open Soil once, then go to *System Settings → Privacy & Security* and choose *Open Anyway*.
- **Linux:** make the file executable with `chmod +x Soil-linux-x64.AppImage`. If it doesn't start, [install FUSE 2](https://docs.appimage.org/user-guide/troubleshooting/fuse.html).

On first launch, Soil downloads [TinyTeX](https://yihui.org/tinytex/) (about 90 MB) and, on Windows, a portable Git (about 50 MB). On macOS and Linux it uses the Git you already have.

### Connecting to Overleaf

Syncing uses Overleaf's Git integration, which needs a premium Overleaf plan. The first time you clone a project, Soil asks for a Git token, which you create in your Overleaf account settings.

Without a premium plan you can still open any folder and use Soil as a local editor.

## Shortcuts

| Windows and Linux | macOS | |
|---|---|---|
| `Ctrl` `S` | `⌘` `S` | Save |
| `Ctrl` `B` | `⌘` `B` | Compile |
| `Ctrl` `Shift` `S` | `⌘` `⇧` `S` | Push to Overleaf |
| `Ctrl` `O` | `⌘` `O` | Open a folder |
| `Ctrl` `Shift` `C` | `⌘` `⇧` `C` | Clone from a Git URL |

## Good to know

- **Your token** is encrypted with your system's keychain and is never written into a project. On Linux without a keyring, it is kept in a file that only your user can read.
- **Build files** such as `.aux`, `.log` and the PDF stay on your computer. Soil doesn't push them to Overleaf.
- **Downloads** are checked against their published SHA-256 before they are used.
- **On Windows,** the tools live in `%APPDATA%\Soil\tools`. If your user name has accents, TinyTeX goes to `C:\ProgramData\Soil` instead, because TeX Live can't run from such a folder.
- **Soil compiles with pdfLaTeX and BibTeX.** Projects that need XeLaTeX or LuaLaTeX won't compile yet, and bibliographies that need Biber won't appear.

## Develop

You need [Node.js](https://nodejs.org) 22.13 or later.

```sh
git clone https://github.com/RaymonDev/soil.git
cd soil
npm install
npm start
```

| Command | |
|---|---|
| `npm test` | Tests syncing, compiling and file handling |
| `npm run test:ui` | Drives the real app in hidden windows |
| `npm run dist` | Builds an installer for your system in `release/` |
| `npm run icons` | Makes the app icons from the SVG files in `assets/` |

Tests that compile need `pdflatex` on the PATH, or its folder in `SOIL_TEST_TEX`. Otherwise they are skipped.

### Releases

Every push to `main` is tested, built for Windows, macOS and Linux, and published in [Releases](https://github.com/RaymonDev/soil/releases). The last part of the version is the number of the build, so `1.1.0` in `package.json` becomes `1.1.18`, `1.1.19` and so on. To start 1.2, set the version in `package.json` to `1.2.0`.

## Next

- Guided conflict resolution
- Commit history inside the app
- Side-by-side changes before a push
- Settings per project

Something missing or broken? [Suggest a feature](https://github.com/RaymonDev/soil/issues/new?template=feature_request.yml) or [report a bug](https://github.com/RaymonDev/soil/issues/new?template=bug_report.yml). Pull requests are welcome.

## License

[MIT](LICENSE). Soil is built with [Electron](https://www.electronjs.org), [Monaco](https://microsoft.github.io/monaco-editor/), [PDF.js](https://mozilla.github.io/pdf.js/) and [Lucide](https://lucide.dev) icons. It is not affiliated with Overleaf.
