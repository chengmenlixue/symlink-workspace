import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as cp from 'node:child_process';
import { promisify } from 'node:util';

type WebviewToExtensionMessage =
  | { type: 'ready' }
  | { type: 'addSourceRoots' }
  | { type: 'removeSourceRoot'; rootPath: string }
  | { type: 'refresh' }
  | { type: 'refreshStatus' }
  | { type: 'toggleFolder'; rootPath: string; folderName: string; checked: boolean }
  | { type: 'createLinks' }
  | { type: 'openSettings' };

type ExtensionToWebviewMessage =
  | {
      type: 'state';
      sourceRoots: {
        rootPath: string;
        rootName: string;
        folders: { name: string; checked: boolean; branch: string }[];
      }[];
      nameTemplate: string;
      busy: boolean;
    }
  | { type: 'error'; message: string }
  | { type: 'info'; message: string };

type State = {
  sourceRoots: string[];
  selections: Record<string, boolean>;
  busy: boolean;
};

const STORAGE_KEYS = {
  sourceRoots: 'symlinkWorkspace.sourceRoots',
  selections: 'symlinkWorkspace.selections',
};

const METADATA_FILE_NAME = '.symlink-workspace.json';
const STATUS_CACHE_TTL_MS = 10_000;

type MetadataV1 = {
  version: 1;
  nameTemplate: string;
  links: { rootPath: string; folderName: string; linkName: string }[];
};

const execFileAsync = promisify(cp.execFile);

export class SymlinkWorkspaceViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'symlinkWorkspace.sidebar';

  private view: vscode.WebviewView | undefined;
  private readonly state: State;
  private initPromise: Promise<void> | null = null;
  private readonly folderCache = new Map<string, string[]>();
  private readonly repoStatusCache = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly context: vscode.ExtensionContext) {
    const sourceRoots = context.workspaceState.get<string[]>(STORAGE_KEYS.sourceRoots, []);
    const selections = context.workspaceState.get<Record<string, boolean>>(STORAGE_KEYS.selections, {});
    this.state = { sourceRoots, selections, busy: false };
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (message: WebviewToExtensionMessage) => {
      switch (message.type) {
        case 'ready':
          await this.ensureInitialized();
          await this.postState();
          break;
        case 'addSourceRoots':
          await this.addSourceRoots();
          break;
        case 'removeSourceRoot':
          await this.removeSourceRoot(message.rootPath);
          break;
        case 'refresh':
          await this.refresh();
          break;
        case 'refreshStatus':
          await this.refreshStatus();
          break;
        case 'toggleFolder':
          this.state.selections[this.selectionKey(message.rootPath, message.folderName)] = message.checked;
          await this.context.workspaceState.update(STORAGE_KEYS.selections, this.state.selections);
          await this.postState();
          break;
        case 'createLinks':
          await this.createLinksFlow();
          break;
        case 'openSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', 'symlinkWorkspace');
          break;
      }
    });

    void this.ensureInitialized().then(() => this.postState());
  }

  private async ensureInitialized() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initializeFromWorkspaceRoot();
    return this.initPromise;
  }

  private getWorkspaceRoot() {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  }

  private async initializeFromWorkspaceRoot() {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) return;

    const metadataPath = path.join(workspaceRoot, METADATA_FILE_NAME);
    const fromFile = await this.readMetadataLinks(workspaceRoot, metadataPath);
    const links = fromFile.length ? fromFile : await this.scanWorkspaceSymlinks(workspaceRoot);

    const rootSet = new Set<string>();
    const selections: Record<string, boolean> = {};
    for (const link of links) {
      rootSet.add(link.rootPath);
      selections[this.selectionKey(link.rootPath, link.folderName)] = true;
    }

    this.state.sourceRoots = Array.from(rootSet).sort((a, b) => a.localeCompare(b));
    this.state.selections = selections;

    await this.context.workspaceState.update(STORAGE_KEYS.sourceRoots, this.state.sourceRoots);
    await this.context.workspaceState.update(STORAGE_KEYS.selections, this.state.selections);
  }

  private async readMetadataLinks(workspaceRoot: string, metadataPath: string) {
    const exists = await this.pathExists(metadataPath);
    if (!exists) return [];

    try {
      const raw = await fs.readFile(metadataPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<MetadataV1>;
      if (parsed.version !== 1 || !Array.isArray(parsed.links)) return [];

      const validLinks: { rootPath: string; folderName: string; linkName: string }[] = [];
      for (const item of parsed.links) {
        if (!item || typeof item !== 'object') continue;
        const rootPath = (item as any).rootPath;
        const folderName = (item as any).folderName;
        const linkName = (item as any).linkName;
        if (typeof rootPath !== 'string' || typeof folderName !== 'string' || typeof linkName !== 'string') continue;

        const linkPath = path.join(workspaceRoot, linkName);
        try {
          const stat = await fs.lstat(linkPath);
          if (!stat.isSymbolicLink()) continue;
        } catch {
          continue;
        }

        validLinks.push({ rootPath, folderName, linkName });
      }

      return validLinks;
    } catch {
      return [];
    }
  }

  private async scanWorkspaceSymlinks(workspaceRoot: string) {
    try {
      const entries = await fs.readdir(workspaceRoot, { withFileTypes: true });
      const links: { rootPath: string; folderName: string; linkName: string }[] = [];

      for (const entry of entries) {
        if (!entry.isSymbolicLink()) continue;

        const linkName = entry.name;
        const linkPath = path.join(workspaceRoot, linkName);

        let targetPath: string;
        try {
          const raw = await fs.readlink(linkPath);
          targetPath = path.isAbsolute(raw) ? raw : path.resolve(workspaceRoot, raw);
        } catch {
          continue;
        }

        try {
          const targetStat = await fs.stat(targetPath);
          if (!targetStat.isDirectory()) continue;
        } catch {
          continue;
        }

        const rootPath = path.dirname(targetPath);
        const folderName = path.basename(targetPath);
        links.push({ rootPath, folderName, linkName });
      }

      return links;
    } catch {
      return [];
    }
  }

  async addSourceRoots() {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: true,
      openLabel: '添加源目录（可多选）',
    });

    if (!picked?.length) return;

    const existing = new Set(this.state.sourceRoots);
    for (const uri of picked) existing.add(uri.fsPath);
    this.state.sourceRoots = Array.from(existing).sort((a, b) => a.localeCompare(b));
    await this.context.workspaceState.update(STORAGE_KEYS.sourceRoots, this.state.sourceRoots);
    await this.refresh();
  }

  async refresh() {
    await this.ensureInitialized();
    await this.syncRemovedSelectionsByWorkspaceSymlinks();
    await this.postState(true);
  }

  private async refreshStatus() {
    if (this.state.busy) return;
    await this.ensureInitialized();
    await this.postState(false);
  }

  private async listFolders(sourceRoot: string): Promise<string[]> {
    const entries = await fs.readdir(sourceRoot, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  }

  private async getFoldersForRoot(rootPath: string, forceReload: boolean) {
    if (!forceReload && this.folderCache.has(rootPath)) return this.folderCache.get(rootPath)!;
    const list = await this.listFolders(rootPath);
    this.folderCache.set(rootPath, list);
    return list;
  }

  private selectionKey(rootPath: string, folderName: string) {
    return `${rootPath}::${folderName}`;
  }

  private async readGitBranch(repoPath: string) {
    const gitDir = await this.findGitDir(repoPath);
    if (!gitDir) return '';

    try {
      const head = await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8');
      const trimmed = head.trim();
      if (trimmed.startsWith('ref:')) {
        const ref = trimmed.slice('ref:'.length).trim();
        if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length);
        return ref;
      }
      if (trimmed.length >= 7) return `detached@${trimmed.slice(0, 7)}`;
      return 'detached';
    } catch {
      return '';
    }
  }

  private async getRepoStatusDisplay(repoPath: string) {
    const cached = this.repoStatusCache.get(repoPath);
    const now = Date.now();
    if (cached && cached.expiresAt > now) return cached.value;

    const branch = await this.readGitBranch(repoPath);
    if (!branch) {
      const value = '-';
      this.repoStatusCache.set(repoPath, { value, expiresAt: now + STATUS_CACHE_TTL_MS });
      return value;
    }

    const dirty = await this.isDirty(repoPath);
    const ab = await this.getAheadBehind(repoPath, branch);
    const value = `${branch}${dirty ? ' *' : ''}${ab ? ` ${ab}` : ''}`;
    this.repoStatusCache.set(repoPath, { value, expiresAt: now + STATUS_CACHE_TTL_MS });
    return value;
  }

  private async isDirty(repoPath: string) {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: repoPath, timeout: 2500 });
      return String(stdout ?? '').trim().length > 0;
    } catch {
      return false;
    }
  }

  private async getAheadBehind(repoPath: string, branch: string) {
    if (branch.startsWith('detached')) return '';

    const remoteRef = `refs/remotes/origin/${branch}`;
    const remoteExists = await this.gitShowRef(repoPath, remoteRef);
    if (!remoteExists) return '';

    try {
      const { stdout } = await execFileAsync('git', ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`], {
        cwd: repoPath,
        timeout: 2500,
      });
      const out = String(stdout ?? '').trim();
      const [aheadRaw, behindRaw] = out.split(/\s+/);
      const ahead = Number(aheadRaw ?? '0');
      const behind = Number(behindRaw ?? '0');
      if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return '';
      return `↑${ahead} ↓${behind}`;
    } catch {
      return '';
    }
  }

  private async gitShowRef(repoPath: string, ref: string) {
    try {
      await execFileAsync('git', ['show-ref', '--verify', '--quiet', ref], { cwd: repoPath, timeout: 2500 });
      return true;
    } catch {
      return false;
    }
  }

  private async findGitDir(repoPath: string) {
    const dotGit = path.join(repoPath, '.git');
    try {
      const stat = await fs.lstat(dotGit);
      if (stat.isDirectory()) return dotGit;
      if (stat.isFile()) {
        const content = await fs.readFile(dotGit, 'utf8');
        const line = content.split('\n')[0]?.trim() ?? '';
        if (!line.startsWith('gitdir:')) return null;
        const gitdirValue = line.slice('gitdir:'.length).trim();
        return path.isAbsolute(gitdirValue) ? gitdirValue : path.resolve(repoPath, gitdirValue);
      }
      return null;
    } catch {
      return null;
    }
  }

  private async syncRemovedSelectionsByWorkspaceSymlinks() {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) return;

    const selectedKeys = new Set(
      Object.entries(this.state.selections)
        .filter(([, checked]) => checked)
        .map(([key]) => key),
    );

    const metadataPath = path.join(workspaceRoot, METADATA_FILE_NAME);
    const metadataLinks = await this.readMetadataLinks(workspaceRoot, metadataPath);
    const metadataLinkNames = new Set(metadataLinks.map((l) => l.linkName));
    const metadataKeys = new Set(metadataLinks.map((l) => this.selectionKey(l.rootPath, l.folderName)));

    const existingSymlinks = await this.scanWorkspaceSymlinks(workspaceRoot);

    const candidates = existingSymlinks.filter((l) => {
      const key = this.selectionKey(l.rootPath, l.folderName);
      if (selectedKeys.has(key)) return false;
      if (metadataLinkNames.has(l.linkName)) return true;
      if (metadataKeys.has(key)) return true;
      return this.state.sourceRoots.includes(l.rootPath);
    });

    if (candidates.length === 0) return;

    const action = await vscode.window.showWarningMessage(
      `检测到 ${candidates.length} 个已存在软链已取消勾选，是否从当前文件夹移除这些软链？`,
      { modal: true },
      '移除',
      '取消',
    );

    if (action !== '移除') return;

    for (const c of candidates) {
      await this.removeSymlink(path.join(workspaceRoot, c.linkName));
    }

    await this.removeLinksFromMetadata(workspaceRoot, candidates.map((c) => c.linkName));
  }

  private async removeSymlink(p: string) {
    try {
      const stat = await fs.lstat(p);
      if (!stat.isSymbolicLink()) return;
      await fs.rm(p, { force: true });
    } catch {
      return;
    }
  }

  private async removeLinksFromMetadata(targetDir: string, linkNames: string[]) {
    const metadataPath = path.join(targetDir, METADATA_FILE_NAME);
    const exists = await this.pathExists(metadataPath);
    if (!exists) return;

    try {
      const raw = await fs.readFile(metadataPath, 'utf8');
      const parsed = JSON.parse(raw) as MetadataV1;
      if (parsed?.version !== 1 || !Array.isArray(parsed.links)) return;

      const linkNameSet = new Set(linkNames);
      const nextLinks = parsed.links.filter((l) => !linkNameSet.has(l.linkName));

      if (nextLinks.length === 0) {
        await fs.rm(metadataPath, { force: true });
        return;
      }

      const next: MetadataV1 = {
        version: 1,
        nameTemplate: parsed.nameTemplate || this.getNameTemplate(),
        links: nextLinks,
      };

      await fs.writeFile(metadataPath, JSON.stringify(next, null, 2), 'utf8');
    } catch {
      return;
    }
  }

  private async removeSourceRoot(rootPath: string) {
    this.state.sourceRoots = this.state.sourceRoots.filter((p) => p !== rootPath);
    this.folderCache.delete(rootPath);
    for (const key of Object.keys(this.state.selections)) {
      if (key.startsWith(`${rootPath}::`)) delete this.state.selections[key];
    }

    await this.context.workspaceState.update(STORAGE_KEYS.sourceRoots, this.state.sourceRoots);
    await this.context.workspaceState.update(STORAGE_KEYS.selections, this.state.selections);
    await this.postState(true);
  }

  private getNameTemplate() {
    return vscode.workspace.getConfiguration('symlinkWorkspace').get<string>('nameTemplate', '{rootName}__{folderName}');
  }

  private resolveLinkName(rootPath: string, folderName: string) {
    const rootName = path.basename(rootPath);
    const template = this.getNameTemplate().trim() || '{rootName}__{folderName}';
    const replaced = template
      .replaceAll('{rootName}', rootName)
      .replaceAll('{folderName}', folderName)
      .replaceAll('{rootPath}', rootPath);

    const finalName = replaced.trim() || `${rootName}__${folderName}`;
    return finalName;
  }

  private async postState(forceReloadFolders = false) {
    if (!this.view) return;

    const rootStates: { rootPath: string; rootName: string; folders: { name: string; checked: boolean; branch: string }[] }[] = [];
    const selections = this.state.selections;

    if (forceReloadFolders) {
      const existingRootSet = new Set(this.state.sourceRoots);
      for (const key of Object.keys(selections)) {
        const [rootPath, folderName] = key.split('::');
        if (!rootPath || !folderName) {
          delete selections[key];
          continue;
        }
        if (!existingRootSet.has(rootPath)) delete selections[key];
      }
      await this.context.workspaceState.update(STORAGE_KEYS.selections, selections);
    }

    for (const rootPath of this.state.sourceRoots) {
      try {
        const list = await this.getFoldersForRoot(rootPath, forceReloadFolders);

        if (forceReloadFolders) {
          const valid = new Set(list);
          for (const key of Object.keys(selections)) {
            if (!key.startsWith(`${rootPath}::`)) continue;
            const folderName = key.slice(`${rootPath}::`.length);
            if (!valid.has(folderName)) delete selections[key];
          }
          await this.context.workspaceState.update(STORAGE_KEYS.selections, selections);
        }

        const folders = await Promise.all(
          list.map(async (name) => {
            const repoPath = path.join(rootPath, name);
            const branch = await this.getRepoStatusDisplay(repoPath);
            return { name, checked: Boolean(selections[this.selectionKey(rootPath, name)]), branch };
          }),
        );

        rootStates.push({
          rootPath,
          rootName: path.basename(rootPath),
          folders,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.post({ type: 'error', message: `读取源目录失败：${rootPath}\n${msg}` });
        rootStates.push({ rootPath, rootName: path.basename(rootPath), folders: [] });
      }
    }

    this.post({
      type: 'state',
      sourceRoots: rootStates,
      nameTemplate: this.getNameTemplate(),
      busy: this.state.busy,
    });
  }

  private post(message: ExtensionToWebviewMessage) {
    if (!this.view) return;
    void this.view.webview.postMessage(message);
  }

  private async createLinksFlow() {
    if (this.state.busy) return;
    if (this.state.sourceRoots.length === 0) {
      this.post({ type: 'error', message: '请先添加至少一个源目录。' });
      return;
    }

    const selected = Object.entries(this.state.selections)
      .filter(([, checked]) => checked)
      .map(([key]) => {
        const [rootPath, folderName] = key.split('::');
        return { rootPath, folderName };
      })
      .filter((x) => Boolean(x.rootPath) && Boolean(x.folderName));

    if (selected.length === 0) {
      this.post({ type: 'error', message: '请至少勾选一个子文件夹。' });
      return;
    }

    const target = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: '选择目标目录（软链将创建在这里）',
    });

    if (!target?.length) return;

    const targetDir = target[0].fsPath;

    this.state.busy = true;
    await this.postState();

    try {
      const createdLinks: { rootPath: string; folderName: string; linkName: string }[] = [];
      for (const { rootPath, folderName } of selected) {
        const from = path.join(rootPath, folderName);
        const linkName = this.resolveLinkName(rootPath, folderName);
        const to = path.join(targetDir, linkName);

        const exists = await this.pathExists(to);
        if (exists) {
          const action = await vscode.window.showWarningMessage(
            `目标目录已存在同名项：${linkName}`,
            { modal: true },
            '覆盖',
            '跳过',
            '取消',
          );

          if (!action || action === '取消') return;
          if (action === '跳过') continue;
          if (action === '覆盖') {
            await this.removePath(to);
          }
        }

        await fs.symlink(from, to, 'dir');
        createdLinks.push({ rootPath, folderName, linkName });
      }

      await this.upsertMetadata(targetDir, createdLinks);
      this.post({ type: 'info', message: '软链创建完成。' });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.post({ type: 'error', message: `创建软链失败：${msg}` });
    } finally {
      this.state.busy = false;
      await this.postState();
    }
  }

  private async upsertMetadata(targetDir: string, created: { rootPath: string; folderName: string; linkName: string }[]) {
    const metadataPath = path.join(targetDir, METADATA_FILE_NAME);
    const nameTemplate = this.getNameTemplate();

    let existing: MetadataV1 | null = null;
    try {
      const raw = await fs.readFile(metadataPath, 'utf8');
      const parsed = JSON.parse(raw) as MetadataV1;
      if (parsed?.version === 1 && Array.isArray(parsed.links)) existing = parsed;
    } catch {
      existing = null;
    }

    const map = new Map<string, { rootPath: string; folderName: string; linkName: string }>();
    for (const item of existing?.links ?? []) {
      if (!item?.rootPath || !item?.folderName || !item?.linkName) continue;
      map.set(this.selectionKey(item.rootPath, item.folderName), item);
    }
    for (const item of created) {
      map.set(this.selectionKey(item.rootPath, item.folderName), item);
    }

    const next: MetadataV1 = {
      version: 1,
      nameTemplate,
      links: Array.from(map.values()).sort((a, b) => a.linkName.localeCompare(b.linkName)),
    };

    await fs.writeFile(metadataPath, JSON.stringify(next, null, 2), 'utf8');
  }

  private async pathExists(p: string) {
    try {
      await fs.lstat(p);
      return true;
    } catch {
      return false;
    }
  }

  private async removePath(p: string) {
    const stat = await fs.lstat(p);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      await fs.rm(p, { recursive: true, force: true });
      return;
    }
    await fs.rm(p, { force: true });
  }

  private getHtml(webview: vscode.Webview) {
    const nonce = String(Date.now());

    return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Symlink Workspace</title>
    <style>
      :root {
        --bg: var(--vscode-sideBar-background);
        --cardBg: var(--vscode-editorWidget-background);
        --border: var(--vscode-panel-border);
        --textDim: var(--vscode-descriptionForeground);
        --checkedBg: var(--vscode-list-inactiveSelectionBackground);
        --checkedBorder: var(--vscode-focusBorder);
      }
      body { padding: 12px; font-family: -apple-system,BlinkMacSystemFont,Segoe WPC,Segoe UI,sans-serif; }
      h2 { font-size: 14px; margin: 0 0 8px 0; }
      .muted { opacity: 0.8; font-size: 12px; word-break: break-all; color: var(--textDim); }
      .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .card { margin-top: 10px; padding: 10px; background: var(--cardBg); border: 1px solid var(--border); border-radius: 10px; }
      .actions { margin-top: 10px; display: flex; gap: 8px; flex-wrap: wrap; }
      .btn { padding: 5px 10px; border-radius: 8px; border: 1px solid var(--border); cursor: pointer; }
      .btnPrimary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
      .btnPrimary:hover { background: var(--vscode-button-hoverBackground); }
      .btnSecondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border-color: transparent; }
      .btnSecondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
      .btnGhost { background: transparent; color: var(--vscode-foreground); }
      details { border: 1px solid var(--border); border-radius: 10px; overflow: hidden; background: transparent; }
      details + details { margin-top: 8px; }
      summary { cursor: pointer; padding: 8px 10px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      .summaryLeft { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .summaryTitle { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .summaryPath { font-size: 12px; color: var(--textDim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .summaryRight { display: flex; align-items: center; gap: 8px; }
      .badge { font-size: 11px; padding: 2px 6px; border: 1px solid var(--border); border-radius: 999px; color: var(--textDim); }
      .removeBtn { border: 1px solid var(--border); background: transparent; padding: 2px 8px; border-radius: 999px; cursor: pointer; color: var(--vscode-foreground); }
      .folders { padding: 8px 10px 10px 10px; display: grid; grid-template-columns: 1fr; gap: 6px; }
      .item { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; padding: 4px 6px; border-radius: 8px; }
      .item.checked { background: var(--checkedBg); outline: 1px solid color-mix(in srgb, var(--checkedBorder) 55%, transparent); }
      .left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
      .name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .branch { width: 190px; display: flex; align-items: center; justify-content: flex-end; gap: 6px; font-size: 12px; color: var(--textDim); font-family: var(--vscode-editor-font-family); white-space: nowrap; overflow: hidden; }
      .branchText { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      .gitIcon { width: 12px; height: 12px; flex: 0 0 12px; color: currentColor; }
      .busy { opacity: 0.7; pointer-events: none; }
    </style>
  </head>
  <body>
    <div id="app"></div>

    <script nonce="${nonce}">
      const vscode = acquireVsCodeApi();
      const el = document.getElementById('app');
      let state = { sourceRoots: [], nameTemplate: '{rootName}__{folderName}', busy: false };

      function render() {
        const busyClass = state.busy ? 'busy' : '';
        const roots = Array.isArray(state.sourceRoots) ? state.sourceRoots : [];
        const rootsHtml = roots.length
          ? roots.map(r => {
              const checkedCount = (r.folders || []).filter(f => f.checked).length;
              const totalCount = (r.folders || []).length;
              const folderHtml = totalCount
                ? r.folders.map(f => \`
                    <label class="item \${f.checked ? 'checked' : ''}">
                      <span class="left">
                        <input type="checkbox" data-root="\${r.rootPath}" data-folder="\${f.name}" \${f.checked ? 'checked' : ''} />
                        <span class="name">\${f.name}</span>
                      </span>
                      <span class="branch">
                        <svg class="gitIcon" viewBox="0 0 16 16" aria-hidden="true">
                          <path fill="currentColor" d="M12.5 3.25a1.75 1.75 0 0 0-1.53.9l-2.67-.97a1.75 1.75 0 0 0-3.41.56c0 .12.01.24.03.36L2.98 6.2a1.75 1.75 0 1 0 .87 1.2l2.07-1.5c.3.2.66.32 1.05.34v3.52a1.75 1.75 0 1 0 1.5 0V6.3c.35-.08.67-.26.92-.52l2.6.94v.03a1.75 1.75 0 1 0 1.5-1.48l-2.6-.94c-.02-.4-.16-.78-.39-1.09a1.75 1.75 0 0 0 .5-1.05"/>
                        </svg>
                        <span class="branchText">\${f.branch || '-'}</span>
                      </span>
                    </label>
                  \`).join('')
                : '<div class="muted">（无可用子文件夹）</div>';

              return \`
                <details open>
                  <summary>
                    <div class="summaryLeft">
                      <div class="summaryTitle">\${r.rootName}</div>
                      <div class="summaryPath">\${r.rootPath}</div>
                    </div>
                    <div class="summaryRight">
                      <span class="badge">\${checkedCount}/\${totalCount}</span>
                      <button class="removeBtn" data-remove-root="\${r.rootPath}" type="button">移除</button>
                    </div>
                  </summary>
                  <div class="folders">\${folderHtml}</div>
                </details>
              \`;
            }).join('')
          : '<div class="muted">还没有添加源目录。</div>';

        el.innerHTML = \`
          <div class="\${busyClass}">
            <h2>工作区软链</h2>
            <div class="muted">命名规则：\${state.nameTemplate || '{rootName}__{folderName}'}（可在设置里修改）</div>

            <div class="actions">
              <button id="btnAddRoots" class="btn btnSecondary" type="button">添加源目录</button>
              <button id="btnRefresh" class="btn btnGhost" type="button">刷新</button>
              <button id="btnOpenSettings" class="btn btnGhost" type="button">设置</button>
              <button id="btnLink" class="btn btnPrimary" type="button">创建软链</button>
            </div>

            <div class="card">
              \${rootsHtml}
            </div>
          </div>
        \`;

        document.getElementById('btnAddRoots').addEventListener('click', () => vscode.postMessage({ type: 'addSourceRoots' }));
        document.getElementById('btnRefresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
        document.getElementById('btnOpenSettings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
        document.getElementById('btnLink').addEventListener('click', () => vscode.postMessage({ type: 'createLinks' }));

        for (const btn of el.querySelectorAll('button[data-remove-root]')) {
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const rootPath = e.target.getAttribute('data-remove-root');
            vscode.postMessage({ type: 'removeSourceRoot', rootPath });
          });
        }

        for (const input of el.querySelectorAll('input[type="checkbox"][data-folder][data-root]')) {
          input.addEventListener('change', (e) => {
            const folderName = e.target.getAttribute('data-folder');
            const rootPath = e.target.getAttribute('data-root');
            vscode.postMessage({ type: 'toggleFolder', rootPath, folderName, checked: e.target.checked });
          });
        }
      }

      window.addEventListener('message', (event) => {
        const msg = event.data;
        if (msg.type === 'state') {
          state = msg;
          render();
          return;
        }
        if (msg.type === 'error') {
          render();
          alert(msg.message);
          return;
        }
        if (msg.type === 'info') {
          render();
          alert(msg.message);
          return;
        }
      });

      setInterval(() => {
        if (state && !state.busy) vscode.postMessage({ type: 'refreshStatus' });
      }, 5000);

      vscode.postMessage({ type: 'ready' });
    </script>
  </body>
</html>`;
  }
}
