# Cavix editor plugins

Review your working tree before you open a pull request, with the **same engine**
the pull request pipeline uses (`@cavix/ide` `localReview`): the security, secret
and legacy-code rules run fully offline, and the AI agents are opt-in.

The plugins talk to a small review server on your own machine. Start it first:

```bash
npm run ide-server      # http://127.0.0.1:7077, or set CAVIX_IDE_PORT
```

## VS Code (`vscode/`)

Command **"Cavix: Review working tree (pre-PR)"**, plus a review on every save
(switch off with `cavix.reviewOnSave`). Findings appear in the Problems panel.

```bash
cd editors/vscode
npm install
npm run build           # writes dist/extension.js
npx @vscode/vsce package
code --install-extension cavix-vscode-0.4.0.vsix
```

## JetBrains (`jetbrains/`)

**Not usable yet.** This folder holds the plugin descriptor only. The Kotlin
classes it names (`CavixAnnotator`, `ReviewWorkingTreeAction`, `CavixSettings`)
have not been written, so there is nothing to build or install. The server above
is what they will call, and it is finished.

These folders are outside the monorepo's own build because each needs its
editor's toolchain. The engine they call is `@cavix/ide`, which is tested.
