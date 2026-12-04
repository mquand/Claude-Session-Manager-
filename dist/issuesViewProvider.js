"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.IssuesViewProvider = void 0;
const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const scanner_1 = require("./scanner");
const updater_1 = require("./updater");
class IssuesViewProvider {
    _extensionUri;
    _context;
    static viewType = 'claudeSessionManager.issuesView';
    static explorerViewType = 'claudeSessionManager.sessionExplorer';
    static scmViewType = 'claudeSessionManager.sessionScm';
    _views = new Set();
    _watchers = [];
    _refreshTimer;
    _debounceTimer;
    _statusBarItem;
    _lastSessions = [];
    _lastGroupedSessions = [];
    _currentWorktreeFilter = '';
    constructor(_extensionUri, _context) {
        this._extensionUri = _extensionUri;
        this._context = _context;
        this._statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
        this._statusBarItem.command = 'claudeSessionManager.statusMenu';
        this._statusBarItem.text = '$(sparkle) Claude: Idle';
        this._statusBarItem.tooltip = 'Claude Session & Issue Manager';
        this._statusBarItem.show();
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('claudeSessionManager')) {
                this.refresh();
            }
        });
    }
    switchTab(tab) {
        for (const view of this._views) {
            view.webview.postMessage({
                type: 'switchTab',
                tab
            });
        }
    }
    getLanguage() {
        const config = vscode.workspace.getConfiguration('claudeSessionManager');
        const setting = config.get('language') || 'auto';
        if (setting === 'vi' || setting === 'en') {
            return setting;
        }
        const envLang = vscode.env.language || '';
        return envLang.toLowerCase().startsWith('vi') ? 'vi' : 'en';
    }
    getCurrentWorkspace() {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders || folders.length === 0)
            return undefined;
        return {
            name: folders[0].name,
            folderPath: folders[0].uri.fsPath
        };
    }
    resolveWebviewView(webviewView, _context, _token) {
        this._views.add(webviewView);
        // Luôn đảm bảo tên hiển thị thống nhất là "Claude Sessions", không bị tiền tố "Explorer: "
        webviewView.title = 'Claude Sessions';
        webviewView.onDidDispose(() => {
            this._views.delete(webviewView);
        });
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri]
        };
        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);
        webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) {
                this.refresh();
            }
        });
        webviewView.webview.onDidReceiveMessage(async (data) => {
            switch (data.type) {
                case 'ready': {
                    const sessionsToSend = this._lastGroupedSessions.length > 0
                        ? this._lastGroupedSessions
                        : (this._lastSessions.length > 0 ? IssuesViewProvider.groupSessionsByTaskStream(this._lastSessions) : []);
                    if (sessionsToSend.length > 0) {
                        this._lastGroupedSessions = sessionsToSend;
                        webviewView.webview.postMessage({
                            type: 'updateSessions',
                            sessions: sessionsToSend,
                            reviewedIds: this.getReviewedIds(),
                            currentWorkspace: this.getCurrentWorkspace(),
                            lang: this.getLanguage(),
                            worktreeFilter: this._currentWorktreeFilter,
                            hasWorktrees: this.checkHasWorktrees()
                        });
                    }
                    await this.refresh();
                    break;
                }
                case 'openWorktreePicker': {
                    await this.showWorktreeQuickPick();
                    break;
                }
                case 'clearWorktreeFilter': {
                    this._currentWorktreeFilter = '';
                    for (const view of this._views) {
                        view.webview.postMessage({
                            type: 'setWorktreeFilter',
                            branch: ''
                        });
                    }
                    break;
                }
                case 'setWorktreeFromCard': {
                    this._currentWorktreeFilter = data.branch || '';
                    for (const view of this._views) {
                        view.webview.postMessage({
                            type: 'setWorktreeFilter',
                            branch: this._currentWorktreeFilter
                        });
                    }
                    break;
                }
                case 'refresh': {
                    await this.refresh();
                    break;
                }
                case 'markReviewed': {
                    await this.addReviewedId(data.id);
                    const grouped = IssuesViewProvider.groupSessionsByTaskStream(this._lastSessions);
                    const target = grouped.find(s => s.id === data.id);
                    if (target && target.subSessions) {
                        for (const sub of target.subSessions) {
                            await this.addReviewedId(sub.id);
                        }
                    }
                    await this.refresh();
                    break;
                }
                case 'unmarkReviewed': {
                    await this.removeReviewedId(data.id);
                    await this.refresh();
                    break;
                }
                case 'openSettings': {
                    const lang = this.getLanguage();
                    const items = [
                        {
                            label: lang === 'en' ? '$(gear) Open Extension Settings' : '$(gear) Mở trang Cài đặt cấu hình',
                            description: 'workbench.action.openSettings',
                            action: 'settings'
                        },
                        {
                            label: lang === 'en' ? '$(folder-opened) Select Claude Storage Directory...' : '$(folder-opened) Chọn thư mục lưu trữ Claude (~/.claude/projects)...',
                            description: lang === 'en' ? 'Browse folder instead of pasting path' : 'Chọn thư mục trực quan từ máy',
                            action: 'browseStorage'
                        },
                        {
                            label: lang === 'en' ? '$(root-folder) Select Workspace Root Directory...' : '$(root-folder) Chọn thư mục gốc Workspace (Projects Root)...',
                            description: lang === 'en' ? 'Browse root directory containing repos' : 'Chọn thư mục chứa các repo dự án',
                            action: 'browseWorkspace'
                        },
                        {
                            label: lang === 'en' ? '$(cloud-download) Check for Updates' : '$(cloud-download) Kiểm tra bản cập nhật mới',
                            description: 'GitHub Releases',
                            action: 'update'
                        }
                    ];
                    const pick = await vscode.window.showQuickPick(items, {
                        placeHolder: lang === 'en' ? 'Select setting or configuration action...' : 'Chọn thao tác cài đặt...'
                    });
                    if (!pick)
                        break;
                    if (pick.action === 'settings') {
                        await vscode.commands.executeCommand('workbench.action.openSettings', 'claudeSessionManager');
                    }
                    else if (pick.action === 'browseStorage') {
                        await vscode.commands.executeCommand('claudeSessionManager.browseStoragePath');
                    }
                    else if (pick.action === 'browseWorkspace') {
                        await vscode.commands.executeCommand('claudeSessionManager.browseWorkspaceRoot');
                    }
                    else if (pick.action === 'update') {
                        if (this._context)
                            await updater_1.ExtensionUpdater.checkForUpdates(this._context, true);
                    }
                    break;
                }
                case 'checkForUpdates': {
                    if (this._context) {
                        await updater_1.ExtensionUpdater.checkForUpdates(this._context, true);
                    }
                    break;
                }
                case 'openSession': {
                    try {
                        await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', data.id);
                    }
                    catch {
                        try {
                            await vscode.commands.executeCommand('claude-vscode.editor.open', data.id);
                        }
                        catch {
                            await vscode.commands.executeCommand('claude-vscode.editor.openLast');
                        }
                    }
                    break;
                }
                case 'approve': {
                    try {
                        await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', data.id);
                    }
                    catch {
                        await vscode.commands.executeCommand('claude-vscode.editor.openLast');
                    }
                    break;
                }
                case 'deleteSession': {
                    const sessionTitle = data.title ? `"${data.title}"` : 'phiên hội thoại này';
                    const choice = await vscode.window.showWarningMessage(`Bạn có chắc chắn muốn xoá ${sessionTitle}? Dữ liệu hội thoại sẽ bị xoá vĩnh viễn khỏi máy.`, { modal: true }, 'Xoá vĩnh viễn');
                    if (choice === 'Xoá vĩnh viễn') {
                        const success = scanner_1.SessionScanner.deleteSession(data.id, data.filePath);
                        if (success) {
                            vscode.window.showInformationMessage('Đã xoá phiên hội thoại thành công.');
                            await this.refresh();
                        }
                        else {
                            vscode.window.showErrorMessage('Không thể xoá file hội thoại. Vui lòng kiểm tra quyền truy cập.');
                        }
                    }
                    break;
                }
            }
        });
        this.setupRealtimeWatchers();
        this.refresh();
    }
    async showWorktreeQuickPick() {
        const lang = this.getLanguage();
        const worktreeMap = new Map();
        // 1. Quét các Git Worktree thực tế từ workspace (kể cả khi chưa chạy session nào)
        const wsFolders = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) || [];
        const discovered = scanner_1.SessionScanner.discoverWorkspaceWorktrees(wsFolders);
        for (const wt of discovered) {
            if (wt.branch) {
                worktreeMap.set(wt.branch, {
                    branch: wt.branch,
                    cwd: wt.path,
                    repo: wt.repo,
                    count: 0,
                    lastTime: 0
                });
            }
        }
        // 2. Cập nhật số session từ các phiên đã quét được
        for (const s of this._lastSessions) {
            if (s.branch) {
                const key = s.branch;
                const existing = worktreeMap.get(key);
                if (existing) {
                    existing.count++;
                    if (s.updatedAt > existing.lastTime) {
                        existing.lastTime = s.updatedAt;
                        if (s.cwd)
                            existing.cwd = s.cwd;
                    }
                }
                else {
                    worktreeMap.set(key, {
                        branch: s.branch,
                        cwd: s.cwd,
                        repo: s.repo,
                        count: 1,
                        lastTime: s.updatedAt
                    });
                }
            }
        }
        const items = [
            {
                label: lang === 'en' ? '$(list-unordered) All worktrees / branches' : '$(list-unordered) Tất cả worktree / nhánh',
                description: lang === 'en' ? 'Show all sessions' : 'Hiển thị tất cả sessions',
                branch: ''
            }
        ];
        const sorted = Array.from(worktreeMap.values()).sort((a, b) => {
            // Ưu tiên các worktree có session trước, sau đó đến thời gian
            if ((b.count > 0 ? 1 : 0) !== (a.count > 0 ? 1 : 0)) {
                return b.count - a.count;
            }
            return b.lastTime - a.lastTime;
        });
        for (const item of sorted) {
            const exists = item.cwd ? fs.existsSync(item.cwd) : false;
            // Chỉ lấy những git worktree thực tế vẫn còn tồn tại trên hệ thống
            if (!exists) {
                continue;
            }
            const isCurrent = item.branch === this._currentWorktreeFilter;
            const checkMark = isCurrent ? '✓ ' : '';
            const countDesc = item.count > 0
                ? `${item.count} session${item.count > 1 ? 's' : ''}`
                : (lang === 'en' ? '$(circle-outline) No sessions yet (Ready)' : '$(circle-outline) Chưa có session (Sẵn sàng)');
            items.push({
                label: `$(git-branch) ${checkMark}${item.branch}`,
                description: `${countDesc}${item.repo ? ' • ' + item.repo : ''}`,
                detail: item.cwd ? (lang === 'en' ? `Directory: ${item.cwd}` : `Thư mục: ${item.cwd}`) : undefined,
                branch: item.branch
            });
        }
        // Tùy chọn Dọn dẹp Git Worktree (git worktree prune)
        items.push({
            label: lang === 'en' ? '$(trash) Prune deleted worktrees (git worktree prune)' : '$(trash) Dọn dẹp metadata worktree đã xoá (git worktree prune)',
            description: lang === 'en' ? 'Clean up Git tracking references for deleted folders' : 'Dọn dẹp vết lưu trữ Git của các thư mục worktree đã xoá',
            action: 'prune'
        });
        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: lang === 'en' ? 'Select Git Worktree / Branch to filter sessions...' : 'Chọn Git Worktree / Nhánh để lọc các phiên hội thoại...'
        });
        if (selected !== undefined) {
            if (selected.action === 'prune') {
                const count = scanner_1.SessionScanner.pruneWorktrees(wsFolders);
                vscode.window.showInformationMessage(lang === 'en'
                    ? `Cleaned up deleted worktrees metadata in Git (${count} repositories checked).`
                    : `Đã dọn dẹp các metadata worktree đã xoá khỏi Git (${count} repository).`);
                await this.refresh();
                return;
            }
            this._currentWorktreeFilter = selected.branch || '';
            for (const view of this._views) {
                view.webview.postMessage({
                    type: 'setWorktreeFilter',
                    branch: this._currentWorktreeFilter
                });
            }
        }
    }
    checkHasWorktrees() {
        const wsFolders = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) || [];
        const discovered = scanner_1.SessionScanner.discoverWorkspaceWorktrees(wsFolders);
        return discovered.length > 0 || this._lastSessions.some(s => !!s.branch && (!s.cwd || fs.existsSync(s.cwd)));
    }
    setupRealtimeWatchers() {
        this._watchers.forEach(w => w.dispose());
        this._watchers = [];
        const config = vscode.workspace.getConfiguration('claudeSessionManager');
        const customPath = config.get('storagePath');
        const dirs = scanner_1.SessionScanner.getWatchedDirectories(customPath);
        for (const dir of dirs) {
            const pattern = new vscode.RelativePattern(dir, '**/*.jsonl');
            const watcher = vscode.workspace.createFileSystemWatcher(pattern);
            const triggerDebouncedRefresh = () => {
                if (this._debounceTimer) {
                    clearTimeout(this._debounceTimer);
                }
                this._debounceTimer = setTimeout(() => {
                    this.refresh();
                }, 300);
            };
            watcher.onDidChange(triggerDebouncedRefresh);
            watcher.onDidCreate(triggerDebouncedRefresh);
            watcher.onDidDelete(triggerDebouncedRefresh);
            this._watchers.push(watcher);
        }
        if (this._context?.globalStorageUri) {
            try {
                const globalStorageDir = path.dirname(this._context.globalStorageUri.fsPath);
                if (fs.existsSync(globalStorageDir)) {
                    const pattern = new vscode.RelativePattern(globalStorageDir, 'state.vscdb*');
                    const dbWatcher = vscode.workspace.createFileSystemWatcher(pattern);
                    const triggerDebouncedRefresh = () => {
                        if (this._debounceTimer) {
                            clearTimeout(this._debounceTimer);
                        }
                        this._debounceTimer = setTimeout(() => {
                            this.refresh();
                        }, 300);
                    };
                    dbWatcher.onDidChange(triggerDebouncedRefresh);
                    dbWatcher.onDidCreate(triggerDebouncedRefresh);
                    dbWatcher.onDidDelete(triggerDebouncedRefresh);
                    this._watchers.push(dbWatcher);
                }
            }
            catch { }
        }
        if (this._refreshTimer) {
            clearInterval(this._refreshTimer);
        }
        const intervalSec = config.get('autoRefreshInterval') || 10;
        this._refreshTimer = setInterval(() => {
            this.refresh();
        }, intervalSec * 1000);
    }
    getReviewedIds() {
        return this._context?.globalState.get('reviewedSessionIds_v2') || [];
    }
    async addReviewedId(id) {
        if (!id || !this._context)
            return;
        const reviewed = this.getReviewedIds();
        if (!reviewed.includes(id)) {
            reviewed.push(id);
            await this._context.globalState.update('reviewedSessionIds_v2', reviewed);
        }
    }
    async removeReviewedId(id) {
        if (!id || !this._context)
            return;
        const reviewed = this.getReviewedIds().filter(x => x !== id);
        await this._context.globalState.update('reviewedSessionIds_v2', reviewed);
    }
    static groupSessionsByTaskStream(sessions) {
        if (!sessions || sessions.length <= 1) {
            return sessions ? [...sessions] : [];
        }
        const defaultBranches = new Set(['main', 'master', 'head', 'dev', 'develop']);
        // Sắp xếp giảm dần theo thời gian cập nhật để phiên mới nhất luôn đứng trước
        const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
        const MAX_CONTINUATION_GAP = 12 * 60 * 60 * 1000; // Tối đa 12 tiếng giữa 2 phiên liên tiếp của cùng một chuỗi task
        // Helper chuẩn hoá issueId
        const getNormIssue = (s) => {
            if (!s.issueId)
                return undefined;
            const clean = s.issueId.trim().toLowerCase();
            return clean.startsWith('#') ? clean : `#${clean}`;
        };
        // Helper chuẩn hoá tên conversation để so sánh gom nhóm theo tiêu đề
        const getNormTitle = (s) => {
            if (!s.title)
                return undefined;
            if (s.title.toLowerCase().startsWith('session ') && s.title.length <= 18)
                return undefined;
            const clean = s.title.toLowerCase().replace(/[^a-z0-9\u00C0-\u024F\u1EA0-\u1EF9]/gi, ' ').replace(/\s+/g, ' ').trim();
            return clean.length >= 4 ? clean : undefined;
        };
        // Build tags for each session: issue:<repo>:<normIssue>, title:<repo>:<normTitle>, or branch:<repo>:<branch>
        const sessionTags = sorted.map(s => {
            const tags = [];
            const repo = (s.repo || '').toLowerCase();
            const normIssue = getNormIssue(s);
            if (normIssue) {
                tags.push(`issue:${repo}:${normIssue}`);
            }
            const normTitle = getNormTitle(s);
            if (normTitle) {
                tags.push(`title:${repo}:${normTitle}`);
            }
            if (s.branch) {
                const b = s.branch.toLowerCase();
                if (!defaultBranches.has(b)) {
                    // Neu session da co issueId cu the, va branch lai chua ma so issue khac
                    // thi khong gan tag branch do cho session nay de tranh nham lan cheo branch.
                    const branchIssueMatch = b.match(/(?:^|[^\d])(\d{3,6})(?:[^\d]|$)/);
                    const currentNormIssueNum = normIssue ? normIssue.replace(/\D/g, '') : null;
                    if (currentNormIssueNum && branchIssueMatch && branchIssueMatch[1] !== currentNormIssueNum) {
                        // Bo qua tag branch nay vi branch thuoc issue khac
                    }
                    else {
                        tags.push(`branch:${repo}:${b}`);
                    }
                }
            }
            return tags;
        });
        // Disjoint Set Union (DSU) by session index
        const parent = sorted.map((_, i) => i);
        // Lưu tập hợp các issueId thuộc mỗi nhóm (để ngăn chặn việc gộp nhầm 2 issue khác nhau)
        const groupIssues = sorted.map(s => {
            const set = new Set();
            const norm = getNormIssue(s);
            if (norm)
                set.add(norm);
            return set;
        });
        function find(i) {
            if (parent[i] === i)
                return i;
            parent[i] = find(parent[i]);
            return parent[i];
        }
        function canUnion(rootI, rootJ) {
            const issuesI = groupIssues[rootI];
            const issuesJ = groupIssues[rootJ];
            // Nếu CẢ HAI nhóm đều có issueId và khác nhau -> TUYỆT ĐỐI KHÔNG GỘP
            if (issuesI.size > 0 && issuesJ.size > 0) {
                for (const id of issuesI) {
                    if (!issuesJ.has(id))
                        return false;
                }
                for (const id of issuesJ) {
                    if (!issuesI.has(id))
                        return false;
                }
            }
            return true;
        }
        function union(i, j) {
            const rootI = find(i);
            const rootJ = find(j);
            if (rootI !== rootJ) {
                if (!canUnion(rootI, rootJ)) {
                    return;
                }
                parent[rootI] = rootJ;
                for (const id of groupIssues[rootI]) {
                    groupIssues[rootJ].add(id);
                }
            }
        }
        // Map tag -> danh sách index của các phiên trước đó
        const tagToIndices = new Map();
        for (let i = 0; i < sorted.length; i++) {
            for (const tag of sessionTags[i]) {
                if (tagToIndices.has(tag)) {
                    for (const prevIdx of tagToIndices.get(tag)) {
                        // Chỉ gom nhóm phiên nối tiếp nếu khoảng cách thời gian <= 12 tiếng
                        if (sorted[prevIdx].updatedAt - sorted[i].updatedAt <= MAX_CONTINUATION_GAP) {
                            union(i, prevIdx);
                        }
                    }
                }
                if (!tagToIndices.has(tag)) {
                    tagToIndices.set(tag, []);
                }
                tagToIndices.get(tag).push(i);
            }
        }
        // Group sessions by their root
        const rootGroups = new Map();
        for (let i = 0; i < sorted.length; i++) {
            if (sessionTags[i].length === 0) {
                // Unidentified session: keep independent
                rootGroups.set(-1 - i, [sorted[i]]);
            }
            else {
                const root = find(i);
                if (!rootGroups.has(root)) {
                    rootGroups.set(root, []);
                }
                rootGroups.get(root).push(sorted[i]);
            }
        }
        const result = [];
        for (const [, list] of rootGroups) {
            if (list.length === 1) {
                result.push(list[0]);
            }
            else {
                list.sort((a, b) => b.updatedAt - a.updatedAt);
                const primary = { ...list[0] };
                // If primary is missing issueId but an earlier continuation session had it, inherit it
                if (!primary.issueId) {
                    const withIssue = list.find(item => !!item.issueId);
                    if (withIssue) {
                        primary.issueId = withIssue.issueId;
                    }
                }
                primary.subSessions = list.slice(1);
                result.push(primary);
            }
        }
        result.sort((a, b) => b.updatedAt - a.updatedAt);
        return result;
    }
    async refresh() {
        const config = vscode.workspace.getConfiguration('claudeSessionManager');
        const customPath = config.get('storagePath');
        const workspaceRoot = config.get('workspaceRoot');
        const defaultRepo = config.get('defaultRepo');
        const wsFolders = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) || [];
        if (workspaceRoot) {
            const resolved = scanner_1.SessionScanner.resolveHomePath(workspaceRoot);
            if (fs.existsSync(resolved) && !wsFolders.includes(resolved)) {
                wsFolders.push(resolved);
            }
        }
        let dbPathHint = undefined;
        if (this._context?.globalStorageUri) {
            dbPathHint = path.join(path.dirname(this._context.globalStorageUri.fsPath), 'state.vscdb');
        }
        const sessions = await scanner_1.SessionScanner.scanSessions(customPath, {
            workspaceFolders: wsFolders,
            defaultRepo: defaultRepo || undefined,
            dbPathHint
        });
        this._lastSessions = sessions;
        const groupedSessions = IssuesViewProvider.groupSessionsByTaskStream(sessions);
        this._lastGroupedSessions = groupedSessions;
        if (this._currentWorktreeFilter) {
            const hasBranchInSessions = sessions.some(s => s.branch === this._currentWorktreeFilter && (!s.cwd || fs.existsSync(s.cwd)));
            const discovered = scanner_1.SessionScanner.discoverWorkspaceWorktrees(wsFolders);
            const hasBranchInWorktrees = discovered.some(w => w.branch === this._currentWorktreeFilter);
            if (!hasBranchInSessions && !hasBranchInWorktrees) {
                this._currentWorktreeFilter = '';
            }
        }
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const needAcceptCount = groupedSessions.filter(s => s.status === 'need_accept').length;
        const runningCount = groupedSessions.filter(s => s.status === 'running').length;
        const failedCount = groupedSessions.filter(s => s.status === 'failed' && s.updatedAt >= startOfToday.getTime()).length;
        const needReviewCount = groupedSessions.filter(s => s.status === 'done' && !this.getReviewedIds().includes(s.id) && s.updatedAt >= startOfToday.getTime()).length;
        const lang = this.getLanguage();
        const currentWorkspace = this.getCurrentWorkspace();
        for (const view of this._views) {
            if (needAcceptCount > 0) {
                view.badge = {
                    value: needAcceptCount,
                    tooltip: lang === 'en' ? `${needAcceptCount} tasks waiting approval` : `${needAcceptCount} task đang chờ duyệt`
                };
            }
            else if (failedCount > 0) {
                view.badge = {
                    value: failedCount,
                    tooltip: lang === 'en' ? `${failedCount} tasks limited or failed` : `${failedCount} task bị limit hoặc lỗi`
                };
            }
            else if (needReviewCount > 0) {
                view.badge = {
                    value: needReviewCount,
                    tooltip: lang === 'en' ? `${needReviewCount} tasks need review` : `${needReviewCount} task cần review`
                };
            }
            else {
                view.badge = undefined;
            }
            view.webview.postMessage({
                type: 'updateSessions',
                sessions: groupedSessions,
                reviewedIds: this.getReviewedIds(),
                currentWorkspace,
                lang,
                worktreeFilter: this._currentWorktreeFilter,
                hasWorktrees: this.checkHasWorktrees()
            });
            const cfg = vscode.workspace.getConfiguration('claudeSessionManager');
            const customStoragePath = cfg.get('storagePath');
            const dailyBudgetUSD = cfg.get('dailyBudgetUSD') || 0;
            const monthlyBudgetUSD = cfg.get('monthlyBudgetUSD') || 0;
            scanner_1.SessionScanner.scanTokenStats(customStoragePath).then(tokenStats => {
                if (this._views.has(view)) {
                    view.webview.postMessage({
                        type: 'updateTokenStats',
                        tokenStats,
                        dailyBudgetUSD,
                        monthlyBudgetUSD
                    });
                }
            }).catch(() => { });
        }
        const todayCount = groupedSessions.filter(s => s.updatedAt >= startOfToday.getTime()).length;
        const activeTotalCount = needAcceptCount + runningCount + failedCount + needReviewCount;
        const md = new vscode.MarkdownString('', true);
        md.isTrusted = true;
        md.supportThemeIcons = true;
        if (lang === 'en') {
            md.appendMarkdown(`### $(sparkle) **Claude Session & Issue Tracker**\n\n`);
            if (needAcceptCount > 0) {
                md.appendMarkdown(`$(bell-dot) **${needAcceptCount} tasks waiting approval**\n\n`);
            }
            else if (runningCount > 0) {
                md.appendMarkdown(`$(sync~spin) **${runningCount} tasks running**\n\n`);
            }
            else if (failedCount > 0) {
                md.appendMarkdown(`$(error) **${failedCount} tasks limited or failed**\n\n`);
            }
            else if (needReviewCount > 0) {
                md.appendMarkdown(`$(eye) **${needReviewCount} tasks need review**\n\n`);
            }
            else {
                md.appendMarkdown(`$(check) **Idle (Ready)**\n\n`);
            }
            md.appendMarkdown(`---\n\n`);
            md.appendMarkdown(`**Quick switch tab:**\n\n`);
            md.appendMarkdown(`* [$(calendar) **Today** (${todayCount})](command:claudeSessionManager.openTab?%22today%22)\n`);
            md.appendMarkdown(`* [$(list-unordered) **All Sessions** (${groupedSessions.length})](command:claudeSessionManager.openTab?%22all%22)\n\n`);
            md.appendMarkdown(`---\n\n`);
            md.appendMarkdown(`[$(gear) Settings](command:claudeSessionManager.openSettings) &nbsp;|&nbsp; [$(refresh) Refresh](command:claudeSessionManager.refresh)`);
        }
        else {
            md.appendMarkdown(`### $(sparkle) **Claude Session & Issue Tracker**\n\n`);
            if (needAcceptCount > 0) {
                md.appendMarkdown(`$(bell-dot) **${needAcceptCount} task đang chờ bạn phê duyệt**\n\n`);
            }
            else if (runningCount > 0) {
                md.appendMarkdown(`$(sync~spin) **${runningCount} task đang thực thi**\n\n`);
            }
            else if (failedCount > 0) {
                md.appendMarkdown(`$(error) **${failedCount} task bị limit hoặc lỗi**\n\n`);
            }
            else if (needReviewCount > 0) {
                md.appendMarkdown(`$(eye) **${needReviewCount} task cần review**\n\n`);
            }
            else {
                md.appendMarkdown(`$(check) **Sẵn sàng (Idle)**\n\n`);
            }
            md.appendMarkdown(`---\n\n`);
            md.appendMarkdown(`**Chuyển nhanh đến tab:**\n\n`);
            md.appendMarkdown(`* [$(calendar) **Hôm nay** (${todayCount})](command:claudeSessionManager.openTab?%22today%22)\n`);
            md.appendMarkdown(`* [$(list-unordered) **Tất cả các ngày** (${groupedSessions.length})](command:claudeSessionManager.openTab?%22all%22)\n\n`);
            md.appendMarkdown(`---\n\n`);
            md.appendMarkdown(`[$(gear) Cài đặt](command:claudeSessionManager.openSettings) &nbsp;|&nbsp; [$(refresh) Làm mới](command:claudeSessionManager.refresh)`);
        }
        this._statusBarItem.tooltip = md;
        if (needAcceptCount > 0) {
            this._statusBarItem.text = `$(bell-dot) Claude: ${needAcceptCount} ${lang === 'en' ? 'Waiting' : 'Chờ duyệt'}`;
            this._statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        }
        else if (runningCount > 0) {
            this._statusBarItem.text = `$(sync~spin) Claude: ${runningCount} ${lang === 'en' ? 'Running' : 'Đang chạy'}`;
            this._statusBarItem.backgroundColor = undefined;
        }
        else if (failedCount > 0) {
            this._statusBarItem.text = `$(error) Claude: ${failedCount} ${lang === 'en' ? 'Limited' : 'Bị limit'}`;
            this._statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
        }
        else if (needReviewCount > 0) {
            this._statusBarItem.text = `$(eye) Claude: ${needReviewCount} ${lang === 'en' ? 'Review' : 'Cần review'}`;
            this._statusBarItem.backgroundColor = undefined;
        }
        else {
            this._statusBarItem.text = '$(sparkle) Claude: Idle';
            this._statusBarItem.backgroundColor = undefined;
        }
    }
    _getHtmlForWebview(_webview) {
        return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Claude Issue Manager</title>
  <style>
    :root {
      --bg-color: var(--vscode-sideBar-background, #0f1115);
      --card-bg: var(--vscode-editorWidget-background, #16191f);
      --card-border: var(--vscode-widget-border, #232730);
      --card-hover-bg: var(--vscode-list-hoverBackground, #1c212a);
      --card-hover-border: var(--vscode-focusBorder, #3e4657);
      --text-main: var(--vscode-foreground, #f1f5f9);
      --text-muted: var(--vscode-descriptionForeground, #8b9bb4);
      --input-bg: var(--vscode-input-background, #1a1e26);
      --input-fg: var(--vscode-input-foreground, #ffffff);
      --input-border: var(--vscode-input-border, #2d3340);
      --btn-bg: var(--vscode-button-background, #2563eb);
      --btn-fg: var(--vscode-button-foreground, #ffffff);
      --btn-hover: var(--vscode-button-hoverBackground, #1d4ed8);
      --btn-sec-bg: var(--vscode-button-secondaryBackground, #2d3340);
      --btn-sec-fg: var(--vscode-button-secondaryForeground, #ffffff);
      --btn-sec-hover: var(--vscode-button-secondaryHoverBackground, #3e4657);
      --pill-bg: #16191f;
      --pill-fg: #94a3b8;
      --pill-border: #232730;
      --pill-hover-bg: #1e232d;
      --pill-hover-fg: #cbd5e1;
      --token-badge-bg: rgba(30, 35, 45, 0.7);
      --token-badge-border: rgba(255, 255, 255, 0.08);
      --token-badge-num: #38bdf8;
      --repo-badge-bg: #252b38;
      --repo-badge-fg: #93c5fd;
      --issue-badge-bg: #1e3a5f;
      --issue-badge-fg: #60a5fa;
      --branch-name-fg: #7dd3fc;
      --count-badge-bg: #232834;
      --count-badge-fg: #cbd5e1;
      --short-id-fg: #556275;
      --need-accept: #f59e0b;
      --done: #10b981;
      --running: #3b82f6;
      --need-review: #a855f7;
      --failed: #ef4444;
    }

    body.vscode-light {
      --bg-color: var(--vscode-sideBar-background, #f8fafc);
      --card-bg: var(--vscode-editor-background, #ffffff);
      --card-border: var(--vscode-widget-border, #e2e8f0);
      --card-hover-bg: var(--vscode-list-hoverBackground, #f1f5f9);
      --card-hover-border: var(--vscode-focusBorder, #94a3b8);
      --text-main: var(--vscode-foreground, #0f172a);
      --text-muted: var(--vscode-descriptionForeground, #64748b);
      --input-bg: var(--vscode-input-background, #ffffff);
      --input-fg: var(--vscode-input-foreground, #0f172a);
      --input-border: var(--vscode-input-border, #cbd5e1);
      --btn-bg: var(--vscode-button-background, #2563eb);
      --btn-fg: var(--vscode-button-foreground, #ffffff);
      --btn-hover: var(--vscode-button-hoverBackground, #1d4ed8);
      --btn-sec-bg: var(--vscode-button-secondaryBackground, #e2e8f0);
      --btn-sec-fg: var(--vscode-button-secondaryForeground, #1e293b);
      --btn-sec-hover: var(--vscode-button-secondaryHoverBackground, #cbd5e1);
      --pill-bg: #f1f5f9;
      --pill-fg: #475569;
      --pill-border: #cbd5e1;
      --pill-hover-bg: #e2e8f0;
      --pill-hover-fg: #0f172a;
      --token-badge-bg: rgba(0, 0, 0, 0.05);
      --token-badge-border: rgba(0, 0, 0, 0.1);
      --token-badge-num: #0284c7;
      --repo-badge-bg: #e0f2fe;
      --repo-badge-fg: #0369a1;
      --issue-badge-bg: #dbeafe;
      --issue-badge-fg: #1d4ed8;
      --branch-name-fg: #0284c7;
      --count-badge-bg: #e2e8f0;
      --count-badge-fg: #334155;
      --short-id-fg: #94a3b8;
      --need-accept: #d97706;
      --done: #059669;
      --running: #2563eb;
      --need-review: #9333ea;
      --failed: #dc2626;
    }

    body.vscode-high-contrast {
      --card-border: var(--vscode-contrastBorder, #ffffff);
      --card-hover-border: var(--vscode-focusBorder, #f38518);
    }

    body {
      background-color: var(--bg-color);
      color: var(--text-main);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      margin: 0;
      padding: 10px 10px 36px 10px;
      font-size: 12.5px;
      box-sizing: border-box;
      overflow-y: auto;
      overflow-x: hidden;
      min-height: 100%;
    }

    ::-webkit-scrollbar {
      width: 6px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: rgba(128, 128, 128, 0.25);
      border-radius: 4px;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: rgba(128, 128, 128, 0.45);
    }

    .search-bar-row {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 8px;
    }

    .search-input {
      flex: 1;
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 4px;
      padding: 6px 10px;
      font-size: 12px;
      outline: none;
      box-sizing: border-box;
      height: 28px;
    }

    .search-input:focus {
      border-color: #3b82f6;
    }

    .icon-tool-btn {
      background: var(--input-bg);
      color: var(--text-muted);
      border: 1px solid var(--input-border);
      border-radius: 4px;
      width: 28px;
      height: 28px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      transition: all 0.15s ease;
      padding: 0;
    }

    .icon-tool-btn:hover {
      background: var(--pill-hover-bg);
      color: var(--text-main);
      border-color: var(--card-hover-border);
    }

    .icon-tool-btn:active {
      transform: scale(0.92);
    }

    .spin {
      animation: spin 0.6s linear infinite;
    }

    @keyframes spin {
      100% { transform: rotate(360deg); }
    }

    .workspace-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 8px;
      padding: 1px 0;
    }

    .ws-pills-wrap {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      overflow-x: auto;
      min-width: 0;
    }

    .sub-filter-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 8px;
      padding: 0 1px;
      min-height: 24px;
    }

    .worktree-filter-wrap {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex-shrink: 1;
    }

    .worktree-filter-label {
      font-size: 11px;
      color: var(--text-muted);
      font-weight: 500;
      user-select: none;
      flex-shrink: 0;
    }

    #wsWorktreeLabel {
      max-width: 120px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      display: inline-block;
      vertical-align: middle;
    }

    .ws-tokens-badge {
      margin-left: auto;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      background: var(--token-badge-bg);
      border: 1px solid var(--token-badge-border);
      border-radius: 12px;
      padding: 2px 8px;
      white-space: nowrap;
      user-select: none;
      flex-shrink: 0;
      cursor: default;
    }

    .ws-tokens-label {
      color: var(--text-muted);
      font-size: 10.5px;
      font-weight: 500;
    }

    .ws-tokens-num {
      color: var(--token-badge-num);
      font-weight: 600;
      font-family: monospace;
      font-size: 11px;
    }

    .ws-pill {
      background: var(--pill-bg);
      color: var(--pill-fg);
      border: 1px solid var(--pill-border);
      border-radius: 12px;
      padding: 2px 8px;
      font-size: 11px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: all 0.15s ease;
      white-space: nowrap;
      user-select: none;
      flex-shrink: 0;
    }

    .ws-pill:hover {
      background: var(--pill-hover-bg);
      color: var(--pill-hover-fg);
      border-color: var(--card-hover-border);
    }

    .ws-pill.active {
      background: rgba(59, 130, 246, 0.15);
      color: #3b82f6;
      border-color: rgba(59, 130, 246, 0.4);
      font-weight: 600;
    }

    .ws-pill-worktree {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }

    .ws-pill-worktree.active {
      background: rgba(16, 185, 129, 0.18);
      color: #10b981;
      border-color: rgba(16, 185, 129, 0.45);
      font-weight: 600;
    }

    body.vscode-light .ws-pill-worktree.active {
      background: rgba(16, 185, 129, 0.12);
      color: #059669;
      border-color: rgba(16, 185, 129, 0.35);
    }

    .ws-worktree-clear {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 13px;
      height: 13px;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.2);
      font-size: 8.5px;
      line-height: 1;
      margin-left: 2px;
      cursor: pointer;
      transition: background 0.15s ease;
    }

    .ws-worktree-clear:hover {
      background: rgba(239, 68, 68, 0.85);
      color: #ffffff;
    }

    body.vscode-light .ws-worktree-clear {
      background: rgba(0, 0, 0, 0.1);
    }

    body.vscode-light .ws-worktree-clear:hover {
      background: #ef4444;
      color: #ffffff;
    }

    .ws-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #3b82f6;
      display: inline-block;
    }

    .filter-tabs {
      display: flex;
      gap: 4px;
      margin-bottom: 10px;
    }

    .filter-btn {
      flex: 1;
      background: var(--input-bg);
      color: var(--text-muted);
      border: 1px solid var(--input-border);
      border-radius: 4px;
      padding: 5px 2px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      text-align: center;
      transition: all 0.15s ease;
      white-space: nowrap;
    }

    .filter-btn:hover {
      background: var(--pill-hover-bg);
      color: var(--text-main);
    }

    .filter-btn.active {
      background: var(--btn-bg);
      color: var(--btn-fg);
      border-color: var(--btn-bg);
      font-weight: 600;
    }

    .section-header {
      font-weight: 700;
      font-size: 11px;
      letter-spacing: 0.5px;
      text-transform: uppercase;
      color: var(--text-muted);
      margin: 14px 0 8px 0;
      display: flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      user-select: none;
      padding: 4px 6px;
      border-radius: 4px;
      transition: background 0.15s ease;
    }

    .section-header:hover {
      background: var(--pill-hover-bg);
    }

    .section-header .chevron {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.18s ease;
      color: var(--text-muted);
    }

    .section-header .chevron.open {
      transform: rotate(0deg);
    }

    .section-header .chevron.closed {
      transform: rotate(-90deg);
    }

    .section-content {
      transition: all 0.2s ease;
    }

    .section-content.collapsed {
      display: none;
    }

    .count-badge {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--count-badge-fg);
      background: var(--count-badge-bg);
      padding: 1px 6px;
      border-radius: 10px;
      margin-left: auto;
    }

    .session-card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 8px;
      padding: 14px 16px;
      margin-bottom: 14px;
      cursor: pointer;
      transition: all 0.15s ease;
      border-left: 4px solid var(--card-border);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
    }

    .session-card.status-need_accept {
      border-left-color: var(--need-accept);
    }

    .session-card.status-done {
      border-left-color: var(--done);
    }

    .session-card.status-need_review {
      border-left-color: var(--need-review);
    }

    .session-card.status-running {
      border-left-color: var(--running);
    }

    .session-card.status-failed {
      border-left-color: var(--failed);
    }

    .session-card:hover {
      border-color: var(--card-hover-border);
      background: var(--card-hover-bg);
    }

    .status-dot {
      width: 7.5px;
      height: 7.5px;
      border-radius: 50%;
      flex-shrink: 0;
      display: inline-block;
      margin-right: 2px;
    }

    .dot-need_accept {
      background-color: var(--need-accept);
    }

    .dot-done {
      background-color: var(--done);
    }

    .dot-need_review {
      background-color: var(--need-review);
    }

    .dot-failed {
      background-color: var(--failed);
    }

    @keyframes pulse-dot {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.35; transform: scale(0.85); }
    }
    .pulse-dot {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: currentColor;
      display: inline-block;
      animation: pulse-dot 1.2s infinite ease-in-out;
      margin-right: 2px;
    }

    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 1.5px 6px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 600;
      flex-shrink: 0;
    }
    .badge-need-accept {
      background: rgba(245, 158, 11, 0.18);
      color: #d97706;
      border: 1px solid rgba(245, 158, 11, 0.35);
    }
    body.vscode-dark .badge-need-accept {
      color: #fbbf24;
    }
    .badge-running {
      background: rgba(59, 130, 246, 0.18);
      color: #2563eb;
      border: 1px solid rgba(59, 130, 246, 0.35);
    }
    body.vscode-dark .badge-running {
      color: #60a5fa;
    }
    .badge-need-review {
      background: rgba(168, 85, 247, 0.18);
      color: #9333ea;
      border: 1px solid rgba(168, 85, 247, 0.35);
    }
    body.vscode-dark .badge-need-review {
      color: #c084fc;
    }
    .badge-done {
      background: rgba(16, 185, 129, 0.12);
      color: #059669;
      border: 1px solid rgba(16, 185, 129, 0.25);
    }
    body.vscode-dark .badge-done {
      color: #34d399;
    }
    .badge-failed {
      background: rgba(239, 68, 68, 0.18);
      color: #ef4444;
      border: 1px solid rgba(239, 68, 68, 0.35);
    }
    body.vscode-dark .badge-failed {
      color: #f87171;
    }
    .btn-failed {
      background: #dc2626;
      color: #ffffff;
      border: none;
      border-radius: 3px;
      padding: 3px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-failed:hover {
      background: #b91c1c;
    }

    .dot-running {
      background-color: var(--running);
    }


    .card-title-row {
      display: flex;
      align-items: flex-start;
      margin-bottom: 5px;
    }

    .repo-badge {
      background: var(--repo-badge-bg);
      color: var(--repo-badge-fg);
      border: 1px solid rgba(147, 197, 253, 0.25);
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 600;
      font-family: monospace;
      flex-shrink: 0;
    }

    body.vscode-light .repo-badge {
      border-color: rgba(3, 105, 161, 0.25);
    }

    .branch-info {
      color: var(--text-muted);
      font-size: 11px;
      display: inline-flex;
      align-items: center;
      gap: 3px;
      min-width: 0;
      max-width: 100%;
      cursor: pointer;
      border-radius: 3px;
      padding: 1px 3px;
      transition: background 0.15s ease, opacity 0.15s ease;
    }

    .branch-info:hover {
      background: var(--pill-hover-bg);
      opacity: 0.9;
    }

    .branch-name {
      color: var(--branch-name-fg);
      font-family: monospace;
      font-weight: 600;
      max-width: 130px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      display: inline-block;
      vertical-align: bottom;
    }

    .branch-info.is-worktree {
      color: #d97706;
    }
    body.vscode-dark .branch-info.is-worktree {
      color: #f59e0b;
    }

    .issue-badge {
      background: var(--issue-badge-bg);
      color: var(--issue-badge-fg);
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 11.5px;
      font-weight: 700;
      flex-shrink: 0;
    }

    .title-text {
      font-weight: 600;
      font-size: 13px;
      color: var(--text-main);
      line-height: 1.45;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      word-break: break-word;
      width: 100%;
    }

    .title-issue {
      color: var(--issue-badge-fg, #60a5fa);
      font-weight: 700;
      margin-right: 3px;
    }

    .card-top-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }

    .card-badges-wrap {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      min-width: 0;
    }

    .card-top-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      margin-left: auto;
    }

    .card-action-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: var(--input-bg);
      border: 1px solid var(--input-border);
      color: var(--text-main);
      border-radius: 6px;
      padding: 3px 8px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      height: 24px;
      box-sizing: border-box;
      transition: all 0.15s ease;
      white-space: nowrap;
      user-select: none;
      line-height: 1;
    }

    .card-action-btn:hover {
      background: var(--pill-hover-bg);
      border-color: var(--card-hover-border);
    }

    .card-action-btn svg {
      flex-shrink: 0;
    }

    .card-action-btn.btn-retry {
      background: rgba(255, 255, 255, 0.05);
      border-color: rgba(255, 255, 255, 0.16);
      color: var(--text-main);
    }

    .card-action-btn.btn-retry:hover {
      background: rgba(59, 130, 246, 0.12);
      border-color: rgba(59, 130, 246, 0.45);
      color: #93c5fd;
    }

    body.vscode-light .card-action-btn.btn-retry {
      background: #f8fafc;
      border-color: #cbd5e1;
      color: #334155;
    }

    body.vscode-light .card-action-btn.btn-retry:hover {
      background: #eff6ff;
      border-color: #93c5fd;
      color: #1d4ed8;
    }

    .card-action-btn.btn-review,
    .card-action-btn.btn-review-again {
      background: var(--input-bg);
      border: 1px solid var(--input-border);
      color: var(--text-main);
    }

    .card-action-btn.btn-review:hover,
    .card-action-btn.btn-review:active,
    .card-action-btn.btn-review-again:hover,
    .card-action-btn.btn-review-again:active {
      background: rgba(59, 130, 246, 0.15);
      border-color: rgba(59, 130, 246, 0.35);
      color: #60a5fa;
    }

    body.vscode-light .card-action-btn.btn-review:hover,
    body.vscode-light .card-action-btn.btn-review:active,
    body.vscode-light .card-action-btn.btn-review-again:hover,
    body.vscode-light .card-action-btn.btn-review-again:active {
      background: #eff6ff;
      border-color: #93c5fd;
      color: #2563eb;
    }

    .card-action-btn.btn-approve {
      background: #2563eb;
      border-color: #1d4ed8;
      color: #ffffff;
    }

    .card-action-btn.btn-approve:hover {
      background: #1d4ed8;
    }

    .card-delete-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: var(--text-muted);
      border-radius: 6px;
      cursor: pointer;
      padding: 0;
      flex-shrink: 0;
      opacity: 0.75;
      transition: all 0.15s ease;
      box-sizing: border-box;
    }

    .card-delete-btn:hover {
      opacity: 1;
      background: rgba(239, 68, 68, 0.18);
      border-color: rgba(239, 68, 68, 0.5);
      color: #ef4444;
    }

    body.vscode-light .card-delete-btn {
      background: rgba(0, 0, 0, 0.03);
      border-color: rgba(0, 0, 0, 0.1);
      color: #64748b;
    }

    body.vscode-light .card-delete-btn:hover {
      background: rgba(239, 68, 68, 0.12);
      border-color: rgba(239, 68, 68, 0.45);
      color: #dc2626;
    }

    .user-prompt {
      color: var(--text-muted);
      font-size: 11.5px;
      margin: 4px 0 8px 0;
      line-height: 1.4;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Clean Footer với 2 hàng cân đối, thoáng đãng */
    .footer-meta-row {
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 11.5px;
      color: var(--text-muted);
      margin-top: 10px;
      line-height: 1.4;
    }

    .footer-stats-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }

    .footer-bottom-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .footer-bottom-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
      overflow: hidden;
    }

    .footer-meta-item {
      display: inline-flex;
      align-items: center;
      gap: 3px;
    }

    .footer-meta-item.token {
      color: var(--text-muted);
    }

    .footer-meta-item.cost {
      color: #059669;
      font-weight: 600;
    }

    body.vscode-dark .footer-meta-item.cost {
      color: #34d399;
    }

    .footer-bottom-right {
      display: inline-flex;
      align-items: center;
      margin-left: auto;
      flex-shrink: 0;
    }

    .sub-session-token {
      color: var(--text-muted);
      font-size: 10.5px;
    }
    .stats-subtabs {
      display: flex;
      gap: 6px;
      margin-bottom: 10px;
    }
    .stats-subtab-btn {
      flex: 1;
      padding: 5px 8px;
      font-size: 11px;
      font-weight: 600;
      border-radius: 6px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
      background: transparent;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
    }
    .stats-subtab-btn.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: var(--vscode-button-background);
    }
    .stats-summary-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
      margin-bottom: 10px;
    }
    .stats-summary-card {
      background: var(--token-badge-bg);
      border: 1px solid var(--token-badge-border);
      border-radius: 6px;
      padding: 6px 8px;
      cursor: pointer;
      transition: border-color 0.15s;
    }
    .stats-summary-card:hover {
      border-color: var(--vscode-focusBorder, #38bdf8);
    }
    .stats-summary-card.active {
      border-color: var(--vscode-button-background, #0284c7);
      box-shadow: inset 0 0 0 1px var(--vscode-button-background, #0284c7);
    }
    .stats-summary-label {
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
    }
    .stats-summary-val {
      font-size: 13px;
      font-weight: 700;
      color: var(--token-badge-num);
      margin-top: 2px;
    }
    .stats-summary-val.cost {
      color: #4ade80;
    }
    .stats-summary-sub {
      font-size: 9.5px;
      color: var(--vscode-descriptionForeground);
      margin-top: 2px;
    }
    .stats-table-wrap {
      max-height: 230px;
      overflow: auto;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
      border-radius: 6px;
    }
    .stats-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 10.5px;
    }
    .stats-table th, .stats-table td {
      padding: 5px 4px;
      text-align: right;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.15));
      white-space: nowrap;
    }
    .stats-table th:first-child, .stats-table td:first-child {
      text-align: left;
      font-weight: 600;
    }
    .stats-table th {
      position: sticky;
      top: 0;
      z-index: 1;
      color: var(--vscode-descriptionForeground);
      font-weight: 600;
      background: var(--vscode-sideBar-background, #1e293b);
    }
    .stats-table td.cost {
      color: #4ade80;
      font-weight: 600;
    }
    .stats-chart {
      display: flex;
      align-items: stretch;
      gap: 4px;
      height: 112px;
      padding: 8px 8px 4px;
      background: var(--token-badge-bg);
      border: 1px solid var(--token-badge-border);
      border-radius: 6px;
      overflow-x: auto;
    }
    .stats-y-axis {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      align-items: flex-end;
      padding-bottom: 16px;
      padding-right: 4px;
      border-right: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
      font-size: 9px;
      color: var(--vscode-descriptionForeground);
      flex-shrink: 0;
      min-width: 34px;
    }
    .stats-bars-wrap {
      display: flex;
      align-items: flex-end;
      gap: 4px;
      flex: 1;
      min-width: 0;
    }
    .stats-bar-col {
      flex: 1;
      min-width: 18px;
      height: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: flex-end;
      gap: 3px;
    }
    .stats-bar-track {
      flex: 1;
      width: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: flex-end;
    }
    .stats-bar-val {
      font-size: 8.5px;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 2px;
      white-space: nowrap;
    }
    .stats-bar {
      width: 100%;
      max-width: 24px;
      min-height: 2px;
      border-radius: 3px 3px 0 0;
      background: linear-gradient(180deg, #4ade80, #0284c7);
      transition: opacity 0.15s;
    }
    .stats-bar:hover {
      opacity: 0.8;
    }
    .stats-axis-caption {
      display: flex;
      justify-content: space-between;
      font-size: 9.5px;
      color: var(--vscode-descriptionForeground);
      margin: 3px 2px 10px;
    }
    .stats-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 6px;
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
      flex-wrap: wrap;
    }
    .stats-zoom-group {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .stats-mini-btn {
      background: var(--token-badge-bg);
      color: var(--vscode-foreground);
      border: 1px solid var(--token-badge-border);
      border-radius: 4px;
      padding: 2px 6px;
      font-size: 10px;
      cursor: pointer;
    }
    .stats-mini-btn.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: var(--vscode-button-background);
    }
    .stats-color-bar {
      display: flex;
      align-items: center;
      gap: 5px;
    }
    .stats-modal-overlay {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.72);
      z-index: 9999;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 12px;
    }
    .stats-modal-box {
      width: 100%;
      max-height: 90vh;
      overflow-y: auto;
      background: var(--vscode-editor-background, #1e1e1e);
      border: 1px solid var(--vscode-panel-border, #334155);
      border-radius: 8px;
      padding: 12px;
    }
    .stats-modal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
      font-size: 12px;
      font-weight: 600;
    }
    .stats-modal-box .stats-chart {
      height: 220px;
    }
    .stats-modal-box .stats-bar-col {
      min-width: 32px;
    }
    .stats-scope-tabs {
      display: flex;
      gap: 4px;
      margin: 10px 0 6px;
    }
    .stats-color-dot {
      width: 14px;
      height: 14px;
      border-radius: 50%;
      border: 1.5px solid transparent;
      cursor: pointer;
      padding: 0;
    }
    .stats-color-dot.active {
      border-color: var(--vscode-foreground, #fff);
      transform: scale(1.15);
    }
    .stats-bar-label {
      font-size: 9px;
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
    }
    .stats-budget-box {
      background: var(--token-badge-bg);
      border: 1px solid var(--token-badge-border);
      border-radius: 6px;
      padding: 6px 8px;
      margin-bottom: 10px;
      font-size: 11px;
    }
    .stats-budget-row {
      display: flex;
      justify-content: space-between;
      margin-bottom: 4px;
    }
    .stats-budget-bar {
      height: 5px;
      border-radius: 3px;
      background: rgba(128,128,128,0.2);
      overflow: hidden;
    }
    .stats-budget-fill {
      height: 100%;
      background: #4ade80;
    }
    .stats-budget-fill.warn { background: #f59e0b; }
    .stats-budget-fill.over { background: #ef4444; }
    .stats-breakdown {
      margin-top: 10px;
      background: var(--token-badge-bg);
      border: 1px solid var(--token-badge-border);
      border-radius: 6px;
      padding: 8px;
    }
    .stats-breakdown-title {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      font-weight: 600;
      color: var(--vscode-descriptionForeground);
      margin-bottom: 6px;
    }
    .stats-breakdown-item {
      margin-bottom: 6px;
      font-size: 11px;
    }
    .stats-breakdown-item:last-child { margin-bottom: 0; }
    .stats-breakdown-head {
      display: flex;
      justify-content: space-between;
      margin-bottom: 2px;
    }
    .stats-breakdown-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 65%;
    }
    .stats-breakdown-bar {
      height: 4px;
      border-radius: 2px;
      background: rgba(128,128,128,0.2);
      overflow: hidden;
    }
    .stats-breakdown-fill {
      height: 100%;
      background: var(--token-badge-num);
    }

    .sub-sessions-toggle {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 1px 7px;
      border-radius: 10px;
      font-size: 10.5px;
      font-weight: 500;
      background: rgba(148, 163, 184, 0.12);
      color: var(--text-muted);
      border: 1px solid rgba(148, 163, 184, 0.2);
      cursor: pointer;
      user-select: none;
      transition: all 0.15s ease;
      white-space: nowrap;
    }
    .sub-sessions-toggle:hover {
      background: rgba(148, 163, 184, 0.22);
      color: var(--text-main);
      border-color: rgba(148, 163, 184, 0.35);
    }
    .sub-sessions-toggle.active {
      background: rgba(59, 130, 246, 0.15);
      border-color: rgba(59, 130, 246, 0.35);
      color: #60a5fa;
    }
    body.vscode-light .sub-sessions-toggle.active {
      color: #2563eb;
    }

    .sub-sessions-list {
      margin-top: 8px;
      padding-top: 6px;
      border-top: 1px dashed var(--card-border);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .sub-session-item {
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 6px 8px;
      border-radius: 4px;
      background: rgba(0, 0, 0, 0.14);
      font-size: 11px;
      color: var(--text-muted);
      border: 1px solid rgba(255, 255, 255, 0.04);
      transition: background 0.15s ease, border-color 0.15s ease;
      cursor: pointer;
    }
    body.vscode-light .sub-session-item {
      background: rgba(0, 0, 0, 0.03);
      border-color: rgba(0, 0, 0, 0.05);
    }
    .sub-session-item:hover {
      background: rgba(148, 163, 184, 0.14);
      border-color: rgba(148, 163, 184, 0.25);
    }
    body.vscode-light .sub-session-item:hover {
      background: rgba(0, 0, 0, 0.06);
    }
    .sub-session-top-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      width: 100%;
    }
    .sub-session-title-wrap {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
      overflow: hidden;
    }
    .sub-session-title {
      font-size: 11px;
      font-weight: 500;
      color: var(--text-main);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sub-session-prompt {
      font-size: 10.5px;
      color: var(--text-muted);
      opacity: 0.8;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-style: italic;
      padding-left: 2px;
      line-height: 1.3;
    }
    .sub-session-bottom-row {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 10px;
      color: var(--text-muted);
      opacity: 0.85;
      padding-left: 2px;
    }
    .sub-session-right {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .sub-session-badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 4px;
      border-radius: 3px;
      font-size: 9.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.2px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .sub-session-badge.failed {
      background: rgba(239, 68, 68, 0.15);
      color: #ef4444;
    }
    .sub-session-badge.done {
      background: rgba(16, 185, 129, 0.15);
      color: #10b981;
    }
    .sub-session-badge.running {
      background: rgba(59, 130, 246, 0.15);
      color: #3b82f6;
    }
    .sub-session-badge.need_accept {
      background: rgba(245, 158, 11, 0.15);
      color: #f59e0b;
    }
    .sub-session-time {
      font-weight: 500;
      color: var(--text-main);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .sub-session-meta {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 10.5px;
    }
    .sub-session-short-id {
      font-family: monospace;
      font-size: 10px;
      color: var(--short-id-fg);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .sub-session-btn {
      background: var(--input-bg);
      border: 1px solid var(--input-border);
      border-radius: 3px;
      color: var(--text-muted);
      cursor: pointer;
      padding: 2px 6px;
      font-size: 10.5px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      transition: all 0.15s ease;
    }
    .sub-session-btn:hover {
      background: var(--btn-hover);
      color: #ffffff;
      border-color: var(--btn-hover);
    }
    .sub-session-btn.delete {
      padding: 2px 4px;
    }
    .sub-session-btn.delete:hover {
      background: rgba(239, 68, 68, 0.15);
      color: #ef4444;
      border-color: rgba(239, 68, 68, 0.35);
    }

    .card-actions {
      display: flex;
      justify-content: flex-end;
      gap: 6px;
      margin-top: 6px;
    }

    .main-mode-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 8px;
      padding-bottom: 6px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    }
    .main-mode-tabs {
      display: flex;
      gap: 4px;
      flex: 1;
    }
    .main-mode-btn {
      flex: 1;
      padding: 5px 8px;
      font-size: 11.5px;
      font-weight: 600;
      border-radius: 6px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
      background: transparent;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
    }
    .main-mode-btn.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: var(--vscode-button-background);
    }
    .main-mode-actions {
      display: flex;
      gap: 4px;
      flex-shrink: 0;
    }
    .btn {
      background: var(--btn-bg);
      color: var(--btn-fg);
      border: none;
      border-radius: 3px;
      padding: 3px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }

    .btn:hover {
      background: var(--btn-hover);
    }

    .btn-secondary {
      background: var(--btn-sec-bg);
      color: var(--btn-sec-fg);
    }
    .btn-secondary:hover {
      background: var(--btn-sec-hover);
    }
  </style>
</head>
<body>
  <!-- Top Bar (Cao nhất): Chuyển Tiến trình / Thống kê + Refresh + Settings -->
  <div class="main-mode-bar">
    <div class="main-mode-tabs">
      <button class="main-mode-btn active" data-mode="sessions" id="modeSessionsBtn">Tiến trình</button>
      <button class="main-mode-btn" data-mode="stats" id="modeStatsBtn">Thống kê</button>
    </div>
    <div class="main-mode-actions">
      <button id="refreshBtn" class="icon-tool-btn" title="Làm mới danh sách (Refresh)">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
        </svg>
      </button>
      <button id="settingsBtn" class="icon-tool-btn" title="Cài đặt cấu hình (Settings)">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="3"></circle>
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0-.33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
        </svg>
      </button>
    </div>
  </div>

  <div id="sessionsPane">
  <!-- Row 1: Phạm vi dự án (Chỉ gồm Tất cả dự án & Workspace) -->
  <div class="workspace-bar" id="workspaceBar">
    <div class="ws-pills-wrap">
      <button class="ws-pill" id="wsBtnAll">
        <span id="wsAllText">Tất cả dự án</span>
      </button>
      <button class="ws-pill active" id="wsBtnCurrent" style="display: none;">
        <span class="ws-dot"></span>
        <span id="wsCurrentName"></span>
      </button>
    </div>
  </div>

  <!-- Row 2: Thanh tìm kiếm -->
  <div class="search-bar-row">
    <input type="text" id="searchInput" class="search-input" placeholder="Tìm kiếm nội dung, issue, branch..." />
  </div>

  <!-- Row 3: Bộ lọc Git Worktree & Thống kê Token hôm nay (cùng một dòng) -->
  <div class="sub-filter-row" id="subFilterRow">
    <div class="worktree-filter-wrap" id="worktreeFilterRow" style="display: none;">
      <span class="worktree-filter-label" id="worktreeFilterLabel">Worktree:</span>
      <button class="ws-pill ws-pill-worktree" id="wsBtnWorktree" title="Lọc theo Git Worktree (Click để chọn trong Popup)">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <line x1="6" y1="3" x2="6" y2="15"></line>
          <circle cx="18" cy="6" r="3"></circle>
          <circle cx="18" cy="6" r="3"></circle>
          <path d="M18 9a9 9 0 0 1-9 9"></path>
        </svg>
        <span id="wsWorktreeLabel">Tất cả ▾</span>
        <span id="wsWorktreeClear" class="ws-worktree-clear" style="display: none;" title="Bỏ lọc worktree">✕</span>
      </button>
    </div>
    <div class="ws-tokens-badge" id="wsTokensBadge" title="Tổng số token Claude đã dùng hôm nay">
      <span class="ws-tokens-label">tokens:</span>
      <span class="ws-tokens-num" id="wsTokensNum">0</span>
    </div>
  </div>

  <!-- 2 Tab Lọc: Hôm nay & Tất cả -->
  <div class="filter-tabs">
    <button class="filter-btn active" data-filter="today" id="tabTodayBtn">Hôm nay</button>
    <button class="filter-btn" data-filter="all" id="tabAllBtn">Tất cả</button>
  </div>

  <div id="contentContainer">
    <div style="text-align: center; color: #64748b; padding: 20px;">Đang tải danh sách sessions...</div>
  </div>
  </div>
  <div id="statsContainer" style="display: none;"></div>

  <script>
    const vscode = acquireVsCodeApi();

    // 1. Khai báo DOM Elements ở đầu script
    const searchInput = document.getElementById('searchInput');
    const sessionsPane = document.getElementById('sessionsPane');
    const contentContainer = document.getElementById('contentContainer');
    const statsContainer = document.getElementById('statsContainer');
    const modeBtns = document.querySelectorAll('.main-mode-btn');
    const refreshBtn = document.getElementById('refreshBtn');
    const settingsBtn = document.getElementById('settingsBtn');
    const filterBtns = document.querySelectorAll('.filter-btn');
    const workspaceBar = document.getElementById('workspaceBar');
    const wsBtnCurrent = document.getElementById('wsBtnCurrent');
    const wsBtnAll = document.getElementById('wsBtnAll');
    const wsCurrentName = document.getElementById('wsCurrentName');
    const wsAllText = document.getElementById('wsAllText');
    const worktreeFilterRow = document.getElementById('worktreeFilterRow');
    const worktreeFilterLabel = document.getElementById('worktreeFilterLabel');
    const wsBtnWorktree = document.getElementById('wsBtnWorktree');
    const wsWorktreeLabel = document.getElementById('wsWorktreeLabel');
    const wsWorktreeClear = document.getElementById('wsWorktreeClear');
    const wsTokensBadge = document.getElementById('wsTokensBadge');
    const wsTokensNum = document.getElementById('wsTokensNum');

    // 2. Khôi phục State an toàn
    const savedState = vscode.getState() || {};
    let allSessions = Array.isArray(savedState.sessions) ? savedState.sessions : [];
    let reviewedIds = new Set(Array.isArray(savedState.reviewedIds) ? savedState.reviewedIds : []);
    let expandedGroupIds = new Set(Array.isArray(savedState.expandedGroupIds) ? savedState.expandedGroupIds : []);
    let currentMode = savedState.currentMode === 'stats' ? 'stats' : 'sessions';
    let currentFilter = (savedState.currentFilter === 'all') ? 'all' : 'today';
    let tokenStats = savedState.tokenStats || { day: [], week: [], month: [], models: [], projects: [] };
    let statsPeriod = savedState.statsPeriod || 'day';
    let statsChartColor = savedState.statsChartColor || 'emerald';
    let statsChartLimit = savedState.statsChartLimit || 14;
    let statsBreakdownScope = savedState.statsBreakdownScope || 'today';
    let statsModalOpen = false;
    const CHART_THEMES = {
      emerald: 'linear-gradient(180deg, #4ade80, #0284c7)',
      ocean: 'linear-gradient(180deg, #38bdf8, #6366f1)',
      sunset: 'linear-gradient(180deg, #f97316, #facc15)',
      violet: 'linear-gradient(180deg, #a855f7, #ec4899)',
      mono: 'linear-gradient(180deg, #cbd5e1, #64748b)'
    };
    let dailyBudgetUSD = savedState.dailyBudgetUSD || 0;
    let monthlyBudgetUSD = savedState.monthlyBudgetUSD || 0;
    let currentWorkspace = savedState.currentWorkspace || null;
    let currentWorktree = savedState.currentWorktree || null;
    let hasWorkspaceWorktrees = savedState.hasWorkspaceWorktrees || false;
    let wsMode = savedState.wsMode || 'current';
    let currentLang = savedState.lang || 'vi';
    let sectionState = savedState.sectionState || {
      need_accept: true,
      running: true,
      failed: true,
      need_review: true,
      done: true
    };

    // Dictionary i18n
    const I18N = {
      vi: {
        searchPlaceholder: "Tìm kiếm nội dung, issue, branch...",
        refreshTitle: "Làm mới danh sách (Refresh)",
        settingsTitle: "Cài đặt cấu hình (Settings)",
        tabToday: "Hôm nay",
        tabActive: "Đang chạy",
        tabAll: "Tất cả",
        tabReview: "Cần review",
        wsAll: "Tất cả dự án",
        secNeedAccept: "CHỜ DUYỆT",
        secRunning: "ĐANG CHẠY",
        secFailed: "BỊ LIMIT / LỖI",
        secNeedReview: "CẦN REVIEW",
        secDone: "ĐÃ HOÀN THÀNH",
        btnDiff: "Xem diff",
        btnApprove: "Duyệt",
        btnReview: "Review",
        btnMarkReviewed: "Đã xem",
        btnRetry: "Mở thử lại",
        btnReviewAgain: "Review lại",
        btnOpen: "Mở",
        btnDelete: "Xoá",
        btnDeleteTitle: "Xoá phiên hội thoại",
        noSessionsActive: "Hiện không có task nào đang chạy hoặc cần review.",
        noSessionsToday: "Không có task nào phát sinh trong ngày hôm nay.",
        noSessionsFound: "Không tìm thấy phiên làm việc nào phù hợp.",
        loading: "Đang tải danh sách sessions..."
      },
      en: {
        searchPlaceholder: "Search content, issue, branch...",
        refreshTitle: "Refresh session list",
        settingsTitle: "Open Settings",
        tabToday: "Today",
        tabActive: "Running",
        tabAll: "All",
        tabReview: "Review",
        wsAll: "All Projects",
        secNeedAccept: "WAITING APPROVAL",
        secRunning: "RUNNING",
        secFailed: "LIMITED / FAILED",
        secNeedReview: "NEED REVIEW",
        secDone: "COMPLETED",
        btnDiff: "View Diff",
        btnApprove: "Approve",
        btnReview: "Review",
        btnMarkReviewed: "Reviewed",
        btnRetry: "Retry",
        btnReviewAgain: "Review again",
        btnOpen: "Open",
        btnDelete: "Delete",
        btnDeleteTitle: "Delete conversation session",
        noSessionsActive: "No tasks are currently running or waiting for review.",
        noSessionsToday: "No sessions recorded for today.",
        noSessionsFound: "No matching sessions found.",
        loading: "Loading sessions..."
      }
    };

    function t(key) {
      const dict = I18N[currentLang] || I18N['vi'];
      return dict[key] || key;
    }

    let saveStateTimer = null;
    function saveState() {
      if (saveStateTimer) clearTimeout(saveStateTimer);
      saveStateTimer = setTimeout(() => {
        vscode.setState({
          sessions: allSessions,
          reviewedIds: Array.from(reviewedIds),
          expandedGroupIds: Array.from(expandedGroupIds),
          currentMode,
          currentFilter,
          currentWorkspace,
          currentWorktree,
          wsMode,
          lang: currentLang,
          sectionState,
          hasWorkspaceWorktrees,
          statsPeriod,
          statsChartColor,
          statsChartLimit,
          statsBreakdownScope
        });
      }, 150);
    }

    function updateLanguageUI() {
      if (searchInput) searchInput.placeholder = t('searchPlaceholder');
      if (refreshBtn) refreshBtn.title = t('refreshTitle');
      if (settingsBtn) settingsBtn.title = t('settingsTitle');
      const tabToday = document.getElementById('tabTodayBtn');
      if (tabToday) tabToday.textContent = t('tabToday');
      const modeSessions = document.getElementById('modeSessionsBtn');
      if (modeSessions) modeSessions.textContent = (currentLang === 'en' ? 'Sessions' : 'Tiến trình');
      const modeStats = document.getElementById('modeStatsBtn');
      if (modeStats) modeStats.textContent = (currentLang === 'en' ? 'Stats' : 'Thống kê');
      if (wsAllText) wsAllText.textContent = t('wsAll');
      if (worktreeFilterLabel) worktreeFilterLabel.textContent = (currentLang === 'en' ? 'Worktree:' : 'Worktree:');
    }

    // 3. Khôi phục tab lọc đang chọn
    filterBtns.forEach(btn => {
      if (btn.getAttribute('data-filter') === currentFilter) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });

    // 4. Các hàm tiện ích
    function escapeHtml(text) {
      if (!text) return '';
      return String(text)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
    }

    function formatTokensSimple(n) {
      if (!n || n <= 0) return '0';
      if (n >= 1000000000) return (n / 1000000000).toFixed(1).replace(/\.0$/, '') + 'B';
      if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
      if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
      return n.toString();
    }

    function openSession(id) {
      if (id) {
        let s = allSessions.find(item => item.id === id);
        if (!s) {
          for (const p of allSessions) {
            if (Array.isArray(p.subSessions)) {
              const found = p.subSessions.find(item => item.id === id);
              if (found) { s = found; break; }
            }
          }
        }
        if (!reviewedIds.has(id) && (!s || s.status === 'done')) {
          reviewedIds.add(id);
          if (s && Array.isArray(s.subSessions)) {
            s.subSessions.forEach(sub => reviewedIds.add(sub.id));
          }
          saveState();
          vscode.postMessage({ type: 'markReviewed', id });
          renderSessions();
        }
      }
      vscode.postMessage({ type: 'openSession', id });
    }

    function approveSession(id) {
      vscode.postMessage({ type: 'approve', id });
    }

    function deleteSession(id, title, filePath) {
      vscode.postMessage({ type: 'deleteSession', id, title, filePath });
    }

    function markSessionReviewed(id) {
      if (!id) return;
      reviewedIds.add(id);
      saveState();
      vscode.postMessage({ type: 'markReviewed', id });
      renderSessions();
    }

    function unmarkSessionReviewed(id) {
      if (!id) return;
      reviewedIds.delete(id);
      saveState();
      vscode.postMessage({ type: 'unmarkReviewed', id });
      renderSessions();
    }

    function toggleSection(key) {
      sectionState[key] = !sectionState[key];
      saveState();
      renderSessions();
    }

    function renderCard(s) {
      try {
        const dotClass = 'dot-' + (s.isNeedReview ? 'need_review' : s.status);
      const cardStatusClass = 'status-' + (s.isNeedReview ? 'need_review' : s.status);
      
      let actionButtons = '';
      if (s.status === 'need_accept') {
        actionButtons =
          '<button class="card-action-btn" data-action="diff" data-id="' + s.id + '" title="' + t('btnDiff') + '">' +
            '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>' +
            '<span>' + t('btnDiff') + '</span>' +
          '</button>' +
          '<button class="card-action-btn btn-approve" data-action="approve" data-id="' + s.id + '" title="' + t('btnApprove') + '">' +
            '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>' +
            '<span>' + t('btnApprove') + '</span>' +
          '</button>';
      } else if (s.isNeedReview) {
        actionButtons =
          '<button class="card-action-btn btn-review" data-action="open" data-id="' + s.id + '" title="' + t('btnReview') + '">' +
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>' +
            '<span>' + t('btnReview') + '</span>' +
          '</button>';
      } else if (s.status === 'failed') {
        actionButtons =
          '<button class="card-action-btn btn-retry" data-action="open" data-id="' + s.id + '" title="' + t('btnRetry') + '">' +
            '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path></svg>' +
            '<span>' + t('btnRetry') + '</span>' +
          '</button>';
      } else if (s.status === 'done') {
        actionButtons =
          '<button class="card-action-btn btn-review-again" data-action="unmark-reviewed" data-id="' + s.id + '" title="' + t('btnReviewAgain') + '">' +
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>' +
            '<span>' + t('btnReviewAgain') + '</span>' +
          '</button>';
      }

      let statusBadge = '';
      if (s.status === 'need_accept') {
        statusBadge = '<span class="status-badge badge-need-accept">' + (currentLang === 'en' ? 'Need Approval' : 'Chờ duyệt') + '</span>';
      } else if (s.status === 'running') {
        statusBadge = '<span class="status-badge badge-running"><span class="pulse-dot"></span> ' + (currentLang === 'en' ? 'Running' : 'Đang chạy') + '</span>';
      } else if (s.status === 'failed') {
        const errLabel = s.errorDetail || (currentLang === 'en' ? 'Limit / Error' : 'Bị limit / Lỗi');
        statusBadge = '<span class="status-badge badge-failed">' + escapeHtml(errLabel) + '</span>';
      } else if (s.isNeedReview) {
        statusBadge = '<span class="status-badge badge-need-review">' + (currentLang === 'en' ? 'Need Review' : 'Cần review') + '</span>';
      } else if (s.status === 'done') {
        statusBadge = '<span class="status-badge badge-done">' + (currentLang === 'en' ? 'Done' : 'Đã xong') + '</span>';
      }
      
      const branchFooterItem = s.branch ? (
        '<span class="footer-meta-item branch-info ' + (s.isWorktree ? 'is-worktree' : '') + '" data-action="filter-worktree" data-branch="' + escapeHtml(s.branch) + '" title="' + (s.isWorktree ? ((currentLang === 'en' ? 'Git Worktree: ' : 'Git Worktree: ') + escapeHtml(s.branch)) : ((currentLang === 'en' ? 'Click to filter branch: ' : 'Click để lọc theo branch: ') + escapeHtml(s.branch))) + '">' +
          '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"></line><circle cx="18" cy="6" r="3"></circle><circle cx="18" cy="6" r="3"></circle><path d="M18 9a9 9 0 0 1-9 9"></path></svg>' +
          (s.isWorktree ? 'worktree: ' : 'branch: ') + '<span class="branch-name">' + escapeHtml(s.branch) + '</span>' +
        '</span>'
      ) : '';

      let subSessionsToggle = '';
      let subSessionsListHtml = '';
      if (Array.isArray(s.subSessions) && s.subSessions.length > 0) {
        const isExpanded = expandedGroupIds.has(s.id);
        const subCount = s.subSessions.length;
        const toggleIcon = isExpanded ? '▴' : '▾';
        const toggleLabel = currentLang === 'en'
          ? (toggleIcon + ' ' + subCount + ' earlier')
          : (toggleIcon + ' ' + subCount + ' phiên trước');

        subSessionsToggle = '<button class="sub-sessions-toggle ' + (isExpanded ? 'active' : '') + '" data-action="toggle-sub-sessions" data-group-id="' + s.id + '" title="' + (currentLang === 'en' ? 'Click to show/hide earlier sessions' : 'Bấm để xem/ẩn các phiên trước') + '">' +
          toggleLabel +
        '</button>';

        if (isExpanded) {
          let itemsHtml = '';
          for (const sub of s.subSessions) {
            let subBadge = '';
            if (sub.status === 'failed') {
              subBadge = '<span class="sub-session-badge failed">' + (sub.errorDetail ? escapeHtml(sub.errorDetail) : (currentLang === 'en' ? 'Limit/Err' : 'Lỗi')) + '</span>';
            } else if (sub.status === 'done') {
              subBadge = '<span class="sub-session-badge done">' + (currentLang === 'en' ? 'Done' : 'Xong') + '</span>';
            } else if (sub.status === 'running') {
              subBadge = '<span class="sub-session-badge running">' + (currentLang === 'en' ? 'Run' : 'Chạy') + '</span>';
            } else if (sub.status === 'need_accept') {
              subBadge = '<span class="sub-session-badge need_accept">' + (currentLang === 'en' ? 'Wait' : 'Chờ') + '</span>';
            }

            const promptSnippet = sub.lastUserPrompt ? escapeHtml(sub.lastUserPrompt.replace(/^>\s*/, '').trim().slice(0, 90)) : '';
            const displayTitle = (sub.title && !sub.title.toLowerCase().startsWith('session '))
              ? sub.title
              : (promptSnippet ? promptSnippet.slice(0, 50) : ('Session ' + (sub.shortId || sub.id.slice(0, 8))));

            const promptPreviewHtml = (promptSnippet && promptSnippet !== displayTitle)
              ? ('<div class="sub-session-prompt">&gt; ' + promptSnippet + (sub.lastUserPrompt && sub.lastUserPrompt.length > 90 ? '...' : '') + '</div>')
              : '';

            const tokenStr = (sub.totalTokens && sub.totalTokens > 0)
              ? ('<span style="opacity: 0.35;">•</span><span class="sub-session-token">' + formatTokensSimple(sub.totalTokens) + ' tok</span>')
              : '';
            const costStr = sub.costUSD
              ? ('<span style="opacity: 0.35;">•</span><span style="color: #10b981; font-weight: 600;">' + escapeHtml(sub.costUSD) + '</span>')
              : '';

            itemsHtml += '<div class="sub-session-item" data-action="open" data-id="' + sub.id + '" title="' + (promptSnippet ? ('&gt; ' + promptSnippet) : escapeHtml(displayTitle)) + '">' +
              '<div class="sub-session-top-row">' +
                '<div class="sub-session-title-wrap">' +
                  subBadge +
                  '<span class="sub-session-title" title="' + escapeHtml(displayTitle) + '">' + escapeHtml(displayTitle) + '</span>' +
                '</div>' +
                '<div class="sub-session-right">' +
                  '<button class="sub-session-btn" data-action="open" data-id="' + sub.id + '" title="' + (currentLang === 'en' ? 'Open earlier session' : 'Mở phiên trước này') + '">' +
                    (t('btnOpen') || (currentLang === 'en' ? 'Open' : 'Mở')) +
                  '</button>' +
                  '<button class="sub-session-btn delete" data-action="delete" data-id="' + sub.id + '" data-title="' + escapeHtml(displayTitle) + '" data-path="' + encodeURIComponent(sub.filePath || '') + '" title="' + t('btnDelete') + '">' +
                    '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                      '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>' +
                    '</svg>' +
                  '</button>' +
                '</div>' +
              '</div>' +
              promptPreviewHtml +
              '<div class="sub-session-bottom-row">' +
                '<span class="sub-session-time">' + escapeHtml(sub.statusMessage) + '</span>' +
                '<span style="opacity: 0.35;">•</span>' +
                '<span class="sub-session-meta">' + escapeHtml(sub.modelName || 'Claude') + '</span>' +
                tokenStr +
                costStr +
              '</div>' +
            '</div>';
          }

          subSessionsListHtml = '<div class="sub-sessions-list">' + itemsHtml + '</div>';
        }
      }

      const footerMetaRow = '<div class="footer-meta-row">' +
        '<div class="footer-stats-row">' +
          '<span class="footer-meta-item">' + escapeHtml(s.statusMessage) + '</span>' +
          '<span style="opacity: 0.35;">•</span>' +
          '<span class="footer-meta-item">' + escapeHtml(s.modelName) + '</span>' +
          '<span style="opacity: 0.35;">•</span>' +
          '<span class="footer-meta-item token">in: ' + escapeHtml(s.inputTokensFormatted) + '</span>' +
          '<span style="opacity: 0.35;">•</span>' +
          '<span class="footer-meta-item token">out: ' + escapeHtml(s.outputTokensFormatted) + '</span>' +
          (s.costUSD ? '<span style="opacity: 0.35;">•</span><span class="footer-meta-item cost">' + escapeHtml(s.costUSD) + '</span>' : '') +
        '</div>' +
        '<div class="footer-bottom-row">' +
          '<div class="footer-bottom-left">' + branchFooterItem + '</div>' +
          (subSessionsToggle ? '<div class="footer-bottom-right">' + subSessionsToggle + '</div>' : '') +
        '</div>' +
      '</div>';

      let cleanTitle = (s.title || '').trim();
      let issueTag = '';
      if (s.issueId) {
        const normId = s.issueId.startsWith('#') ? s.issueId : ('#' + s.issueId);
        if (cleanTitle.startsWith('[' + normId + ']')) {
          cleanTitle = cleanTitle.substring(normId.length + 2).trim();
        } else if (cleanTitle.startsWith('(' + normId + ')')) {
          cleanTitle = cleanTitle.substring(normId.length + 2).trim();
        } else if (cleanTitle.startsWith(normId)) {
          cleanTitle = cleanTitle.substring(normId.length).trim();
        }
        if (cleanTitle.startsWith(':') || cleanTitle.startsWith('-')) {
          cleanTitle = cleanTitle.substring(1).trim();
        }
        if (cleanTitle.startsWith('[]') || cleanTitle.startsWith('()')) {
          cleanTitle = cleanTitle.substring(2).trim();
        }
        if (!cleanTitle) {
          cleanTitle = s.title || normId;
        }
        issueTag = '[' + normId + ']';
      }

      const plainTitle = issueTag ? (issueTag + ' ' + cleanTitle) : cleanTitle;
      const titleHtml = issueTag 
        ? '<span class="title-issue">' + escapeHtml(issueTag) + '</span> ' + escapeHtml(cleanTitle)
        : escapeHtml(cleanTitle);

      return '<div class="session-card ' + cardStatusClass + '" data-action="open" data-id="' + s.id + '">' +
        '<div class="card-top-row">' +
          '<div class="card-badges-wrap">' +
            '<span class="status-dot ' + dotClass + '"></span>' +
            '<span class="repo-badge">' + escapeHtml(s.repo) + '</span>' +
            statusBadge +
          '</div>' +
          '<div class="card-top-actions">' +
            actionButtons +
            '<button class="card-delete-btn" title="' + t('btnDelete') + '" data-action="delete" data-id="' + s.id + '" data-title="' + escapeHtml(plainTitle) + '" data-path="' + encodeURIComponent(s.filePath || '') + '">' +
              '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>' +
              '</svg>' +
            '</button>' +
          '</div>' +
        '</div>' +
        '<div class="card-title-row">' +
          '<span class="title-text" title="' + escapeHtml(plainTitle) + '">' + titleHtml + '</span>' +
        '</div>' +
        (s.lastUserPrompt ? '<div class="user-prompt">&gt; ' + escapeHtml(s.lastUserPrompt.replace(/^>\s*/, '')) + '</div>' : '') +
        footerMetaRow +
        subSessionsListHtml +
      '</div>';
      } catch (err) {
        console.error('Error rendering card for session:', s, err);
        return '';
      }
    }

    function renderTokenStats() {
      const rows = (tokenStats && tokenStats[statsPeriod]) || [];
      const totCost = rows.reduce((s, r) => s + (r.costUSD || 0), 0);
      const totTok = rows.reduce((s, r) => s + (r.totalTokens || 0), 0);
      const totReq = rows.reduce((s, r) => s + (r.requests || 0), 0);
      const fmtNum = n => Number(n || 0).toLocaleString('en-US');
      const fmtCompact = n => {
        if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
        if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
        if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
        return String(n || 0);
      };
      const isEn = currentLang === 'en';
      const labels = {
        day: isEn ? 'Daily' : 'Theo ngày',
        week: isEn ? 'Weekly' : 'Theo tuần',
        month: isEn ? 'Monthly' : 'Theo tháng',
        totalCost: isEn ? 'Total Cost' : 'Tổng Cost',
        totalTokens: isEn ? 'Total Tokens' : 'Tổng Token',
        requests: 'Requests',
        period: isEn ? 'Period' : 'Thời gian',
        empty: isEn ? 'No token usage data found' : 'Chưa có dữ liệu token'
      };
      const rowsHtml = rows.map(r => \`
        <tr>
          <td>\${r.period}</td>
          <td>\${fmtNum(r.requests)}</td>
          <td title="\${fmtNum(r.inputTokens)}">\${fmtCompact(r.inputTokens)}</td>
          <td title="\${fmtNum(r.outputTokens)}">\${fmtCompact(r.outputTokens)}</td>
          <td title="Read: \${fmtNum(r.cacheReadTokens)} / Write: \${fmtNum(r.cacheWriteTokens)}">\${fmtCompact((r.cacheReadTokens || 0) + (r.cacheWriteTokens || 0))}</td>
          <td title="\${fmtNum(r.totalTokens)}">\${fmtCompact(r.totalTokens)}</td>
          <td class="cost">$\${Number(r.costUSD || 0).toFixed(2)}</td>
        </tr>
      \`).join('');

      const limitCount = statsChartLimit > 0 ? statsChartLimit : rows.length;
      const chartRows = rows.slice(0, limitCount).reverse();
      const maxCost = Math.max(...chartRows.map(r => r.costUSD || 0), 0.01);
      const midCost = maxCost / 2;
      const barBg = CHART_THEMES[statsChartColor] || CHART_THEMES.emerald;
      const colorSwatches = Object.entries(CHART_THEMES).map(([k, bg]) =>
        \`<button class="stats-color-dot \${statsChartColor === k ? 'active' : ''}" data-chart-color="\${k}" style="background:\${bg}" title="\${k}"></button>\`
      ).join('');
      const xAxisTitle = statsPeriod === 'day'
        ? (isEn ? 'X: Date (DD)' : 'Trục X: Ngày')
        : (statsPeriod === 'week' ? (isEn ? 'X: ISO Week' : 'Trục X: Tuần (ISO)') : (isEn ? 'X: Month' : 'Trục X: Tháng'));
      const yAxisTitle = isEn ? 'Y: Cost (USD)' : 'Trục Y: Chi phí (USD)';

      const buildChartInner = (showValues) => \`
        <div class="stats-y-axis" title="\${yAxisTitle}">
          <span>$\${maxCost >= 10 ? maxCost.toFixed(0) : maxCost.toFixed(2)}</span>
          <span>$\${midCost >= 10 ? midCost.toFixed(0) : midCost.toFixed(2)}</span>
          <span>$0</span>
        </div>
        <div class="stats-bars-wrap">
          \${chartRows.map(r => {
            const pct = Math.max(3, Math.round(((r.costUSD || 0) / maxCost) * 100));
            const shortLabel = showValues ? r.period : (statsPeriod === 'day' ? r.period.slice(8) : r.period);
            const costLabel = '$' + (r.costUSD >= 10 ? r.costUSD.toFixed(0) : r.costUSD.toFixed(1));
            return \`
              <div class="stats-bar-col" title="\${r.period} | $\${Number(r.costUSD || 0).toFixed(2)} | \${fmtCompact(r.totalTokens)} tokens">
                <div class="stats-bar-track">
                  \${showValues ? \`<div class="stats-bar-val">\${costLabel}</div>\` : ''}
                  <div class="stats-bar" style="height: \${pct}%; background: \${barBg};"></div>
                </div>
                <div class="stats-bar-label">\${shortLabel}</div>
              </div>
            \`;
          }).join('')}
        </div>
      \`;

      const zoomOptions = [7, 14, 30, 0];
      const zoomButtons = zoomOptions.map(n => {
        const lbl = n === 0 ? (isEn ? 'All' : 'Tất cả') : String(n);
        return \`<button class="stats-mini-btn \${statsChartLimit === n ? 'active' : ''}" data-chart-limit="\${n}">\${lbl}</button>\`;
      }).join('');

      const chartHtml = chartRows.length ? \`
        <div class="stats-toolbar">
          <div class="stats-zoom-group">
            <span>\${isEn ? 'Range:' : 'Cột:'}</span>
            \${zoomButtons}
            <button class="stats-mini-btn" id="statsZoomOpenBtn" title="\${isEn ? 'Expand chart' : 'Phóng to biểu đồ'}">⛶ \${isEn ? 'Zoom' : 'Phóng to'}</button>
          </div>
          <div class="stats-color-bar">
            <span>\${isEn ? 'Color:' : 'Màu:'}</span>
            \${colorSwatches}
          </div>
        </div>
        <div class="stats-chart">\${buildChartInner(false)}</div>
        <div class="stats-axis-caption">
          <span>\${yAxisTitle}</span>
          <span>\${xAxisTitle}</span>
        </div>
      \` : '';

      const getIsoWeekKey = (date) => {
        const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
        const dayNum = d.getUTCDay() || 7;
        d.setUTCDate(d.getUTCDate() + 4 - dayNum);
        const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
        const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
        return \`\${d.getUTCFullYear()}-W\${String(weekNo).padStart(2, '0')}\`;
      };
      const now = new Date();
      const todayKey = \`\${now.getFullYear()}-\${String(now.getMonth() + 1).padStart(2, '0')}-\${String(now.getDate()).padStart(2, '0')}\`;
      const weekKey = getIsoWeekKey(now);
      const monthKey = todayKey.slice(0, 7);
      const todayRow = (tokenStats.day || []).find(r => r.period === todayKey) || { costUSD: 0, totalTokens: 0 };
      const weekRow = (tokenStats.week || []).find(r => r.period === weekKey) || { costUSD: 0, totalTokens: 0 };
      const monthRow = (tokenStats.month || []).find(r => r.period === monthKey) || { costUSD: 0, totalTokens: 0 };
      const todayCost = todayRow.costUSD || 0;
      const weekCost = weekRow.costUSD || 0;
      const syncTokensBadge = (tokCount) => {
        if (wsTokensNum && typeof tokCount === 'number' && tokCount > 0) {
          wsTokensNum.textContent = fmtCompact(tokCount);
        }
      };
      syncTokensBadge(todayRow.totalTokens);

      const renderBudget = (label, spent, limit) => {
        if (!limit || limit <= 0) return '';
        const pct = Math.min(100, Math.round((spent / limit) * 100));
        const cls = spent >= limit ? 'over' : (spent >= limit * 0.8 ? 'warn' : '');
        return \`
          <div class="stats-budget-box">
            <div class="stats-budget-row">
              <span>\${label}</span>
              <span><strong>$\${spent.toFixed(2)}</strong> / $\${Number(limit).toFixed(2)} (\${Math.round((spent / limit) * 100)}%)</span>
            </div>
            <div class="stats-budget-bar"><div class="stats-budget-fill \${cls}" style="width:\${pct}%"></div></div>
          </div>
        \`;
      };

      const renderBreakdown = (title, items, showAllToggle) => {
        const list = (items || []).slice(0, 5);
        if (!list.length) return '';
        const totalB = items.reduce((s, x) => s + (x.costUSD || 0), 0) || 1;
        const allBtn = showAllToggle
          ? \`<button class="stats-mini-btn \${statsBreakdownScope === 'all' ? 'active' : ''}" data-breakdown-scope="all">\${isEn ? 'All' : 'Tất cả'}</button>\`
          : '';
        return \`
          <div class="stats-breakdown">
            <div class="stats-breakdown-title"><span>\${title}</span>\${allBtn}</div>
            \${list.map(x => {
              const rawPct = ((x.costUSD || 0) / totalB) * 100;
              const barPct = Math.max(2, Math.round(rawPct));
              const labelPct = rawPct > 0 && rawPct < 1 ? '<1%' : \`\${Math.round(rawPct)}%\`;
              return \`
                <div class="stats-breakdown-item">
                  <div class="stats-breakdown-head">
                    <span class="stats-breakdown-name" title="\${x.name}">\${x.name}</span>
                    <span>$\${Number(x.costUSD || 0).toFixed(2)} (\${labelPct})</span>
                  </div>
                  <div class="stats-breakdown-bar"><div class="stats-breakdown-fill" style="width:\${barPct}%"></div></div>
                </div>
              \`;
            }).join('')}
          </div>
        \`;
      };

      const monthCost = monthRow.costUSD || 0;
      const budgetHtml = renderBudget(isEn ? 'Daily Budget' : 'Ngân sách hôm nay', todayCost, dailyBudgetUSD)
        + renderBudget(isEn ? 'Monthly Budget' : 'Ngân sách tháng này', monthCost, monthlyBudgetUSD);
      const scopedData = (tokenStats.scoped && tokenStats.scoped[statsBreakdownScope])
        || { models: tokenStats.models || [], projects: tokenStats.projects || [] };
      const scopeLabels = {
        today: isEn ? 'Today' : 'Hôm nay',
        week: isEn ? 'Week' : 'Tuần này',
        month: isEn ? 'Month' : 'Tháng này',
        all: isEn ? 'All' : 'Tất cả'
      };
      const modelsHtml = renderBreakdown((isEn ? 'Cost by Model' : 'Chi phí theo Model') + \` (\${scopeLabels[statsBreakdownScope]})\`, scopedData.models, true);
      const projectsHtml = renderBreakdown((isEn ? 'Cost by Project' : 'Chi phí theo Project') + \` (\${scopeLabels[statsBreakdownScope]})\`, scopedData.projects, false);
      const modalHtml = statsModalOpen && chartRows.length ? \`
        <div class="stats-modal-overlay" id="statsModalOverlay">
          <div class="stats-modal-box">
            <div class="stats-modal-head">
              <span>\${yAxisTitle} — \${xAxisTitle}</span>
              <button class="stats-mini-btn" id="statsZoomCloseBtn">✕ \${isEn ? 'Close' : 'Đóng'}</button>
            </div>
            <div class="stats-chart">\${buildChartInner(true)}</div>
          </div>
        </div>
      \` : '';

      const targetEl = statsContainer || contentContainer;
      targetEl.innerHTML = \`
        <div class="stats-subtabs">
          <button class="stats-subtab-btn \${statsPeriod === 'day' ? 'active' : ''}" data-stats-period="day">\${labels.day}</button>
          <button class="stats-subtab-btn \${statsPeriod === 'week' ? 'active' : ''}" data-stats-period="week">\${labels.week}</button>
          <button class="stats-subtab-btn \${statsPeriod === 'month' ? 'active' : ''}" data-stats-period="month">\${labels.month}</button>
        </div>
        \${budgetHtml}
        <div class="stats-summary-grid">
          <div class="stats-summary-card \${statsBreakdownScope === 'today' ? 'active' : ''}" data-breakdown-scope="today">
            <div class="stats-summary-label">\${isEn ? 'Today' : 'Hôm nay'}</div>
            <div class="stats-summary-val cost">$\${todayCost.toFixed(2)}</div>
            <div class="stats-summary-sub">\${fmtCompact(todayRow.totalTokens)} tok</div>
          </div>
          <div class="stats-summary-card \${statsBreakdownScope === 'week' ? 'active' : ''}" data-breakdown-scope="week">
            <div class="stats-summary-label">\${isEn ? 'This Week' : 'Tuần này'}</div>
            <div class="stats-summary-val cost">$\${weekCost.toFixed(2)}</div>
            <div class="stats-summary-sub">\${fmtCompact(weekRow.totalTokens)} tok</div>
          </div>
          <div class="stats-summary-card \${statsBreakdownScope === 'month' ? 'active' : ''}" data-breakdown-scope="month">
            <div class="stats-summary-label">\${isEn ? 'This Month' : 'Tháng này'}</div>
            <div class="stats-summary-val cost">$\${monthCost.toFixed(2)}</div>
            <div class="stats-summary-sub">\${fmtCompact(monthRow.totalTokens)} tok</div>
          </div>
        </div>
        \${chartHtml}
        <div class="stats-table-wrap">
          <table class="stats-table">
            <thead>
              <tr>
                <th>\${labels.period}</th>
                <th>Reqs</th>
                <th>In</th>
                <th>Out</th>
                <th>Cache</th>
                <th>Total</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              \${rowsHtml || \`<tr><td colspan="7" style="text-align:center;color:var(--vscode-descriptionForeground);">\${labels.empty}</td></tr>\`}
            </tbody>
          </table>
        </div>
        \${modelsHtml}
        \${projectsHtml}
        \${modalHtml}
      \`;

      targetEl.querySelectorAll('.stats-subtab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          statsPeriod = btn.getAttribute('data-stats-period');
          statsBreakdownScope = statsPeriod === 'day' ? 'today' : statsPeriod;
          saveState();
          renderTokenStats();
        });
      });
      targetEl.querySelectorAll('.stats-color-dot').forEach(btn => {
        btn.addEventListener('click', () => {
          statsChartColor = btn.getAttribute('data-chart-color');
          saveState();
          renderTokenStats();
        });
      });
      targetEl.querySelectorAll('[data-chart-limit]').forEach(btn => {
        btn.addEventListener('click', () => {
          statsChartLimit = Number(btn.getAttribute('data-chart-limit'));
          saveState();
          renderTokenStats();
        });
      });
      targetEl.querySelectorAll('[data-breakdown-scope]').forEach(btn => {
        btn.addEventListener('click', () => {
          statsBreakdownScope = btn.getAttribute('data-breakdown-scope');
          saveState();
          renderTokenStats();
        });
      });
      const zoomOpenBtn = targetEl.querySelector('#statsZoomOpenBtn');
      if (zoomOpenBtn) {
        zoomOpenBtn.addEventListener('click', () => {
          statsModalOpen = true;
          renderTokenStats();
        });
      }
      const zoomCloseBtn = targetEl.querySelector('#statsZoomCloseBtn');
      if (zoomCloseBtn) {
        zoomCloseBtn.addEventListener('click', () => {
          statsModalOpen = false;
          renderTokenStats();
        });
      }
      const modalOverlay = targetEl.querySelector('#statsModalOverlay');
      if (modalOverlay) {
        modalOverlay.addEventListener('click', (e) => {
          if (e.target === modalOverlay) {
            statsModalOpen = false;
            renderTokenStats();
          }
        });
      }
    }

    let lastRenderedNonStatsFilter = null;
    function renderSessions() {
      try {
        updateLanguageUI();
        modeBtns.forEach(b => b.classList.toggle('active', b.getAttribute('data-mode') === currentMode));
        filterBtns.forEach(b => b.classList.toggle('active', b.getAttribute('data-filter') === currentFilter));
        if (currentMode === 'stats') {
          if (sessionsPane) sessionsPane.style.display = 'none';
          if (statsContainer) statsContainer.style.display = 'block';
          renderTokenStats();
          return;
        }
        if (statsContainer) statsContainer.style.display = 'none';
        if (sessionsPane) sessionsPane.style.display = 'block';
        const query = (searchInput ? searchInput.value : '').toLowerCase().trim();
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);

        // Update workspace bar UI & token count
        if (workspaceBar) {
          workspaceBar.style.display = 'flex';
          if (currentWorkspace && currentWorkspace.name) {
            if (wsBtnCurrent) {
              wsBtnCurrent.style.display = 'inline-flex';
              if (wsCurrentName) wsCurrentName.textContent = currentWorkspace.name;
            }
            if (wsMode === 'current') {
              wsBtnCurrent?.classList.add('active');
              wsBtnAll?.classList.remove('active');
            } else {
              wsBtnAll?.classList.add('active');
              wsBtnCurrent?.classList.remove('active');
            }
          } else {
            if (wsBtnCurrent) wsBtnCurrent.style.display = 'none';
            wsBtnAll?.classList.add('active');
          }
        }

        // Cập nhật dòng bộ lọc Worktree (tách dòng riêng)
        const hasAnyWorktree = allSessions.some(s => !!s.branch) || !!hasWorkspaceWorktrees || !!currentWorktree;
        if (worktreeFilterRow) {
          if (hasAnyWorktree) {
            worktreeFilterRow.style.display = 'inline-flex';
            if (currentWorktree) {
              wsBtnWorktree?.classList.add('active');
              if (wsWorktreeLabel) wsWorktreeLabel.textContent = currentWorktree;
              if (wsWorktreeClear) wsWorktreeClear.style.display = 'inline-flex';
            } else {
              wsBtnWorktree?.classList.remove('active');
              if (wsWorktreeLabel) wsWorktreeLabel.textContent = (currentLang === 'en' ? 'All ▾' : 'Tất cả ▾');
              if (wsWorktreeClear) wsWorktreeClear.style.display = 'none';
            }
          } else {
            worktreeFilterRow.style.display = 'none';
          }
        }

        // Tính tổng token đã dùng hôm nay theo phạm vi lọc
        const todaySessions = allSessions.filter(s => s.updatedAt >= startOfToday.getTime());
        let tokenSessions = (wsMode === 'current' && currentWorkspace && currentWorkspace.name)
          ? todaySessions.filter(s => {
              if (!s.repo) return true;
              const targetRepo = currentWorkspace.name.toLowerCase();
              return s.repo.toLowerCase() === targetRepo || (s.cwd && s.cwd.toLowerCase().includes(targetRepo));
            })
          : todaySessions;

        if (currentWorktree) {
          const targetWt = currentWorktree.toLowerCase();
          tokenSessions = tokenSessions.filter(s => {
            return (s.branch && s.branch.toLowerCase() === targetWt) || (s.cwd && s.cwd.toLowerCase().includes(targetWt));
          });
        }

        let todayTotalTokens = 0;
        let todayInTokens = 0;
        let todayOutTokens = 0;
        tokenSessions.forEach(s => {
          todayTotalTokens += (s.totalTokens || 0);
          todayInTokens += (s.rawInputTokens || 0);
          todayOutTokens += (s.rawOutputTokens || 0);
          if (Array.isArray(s.subSessions)) {
            s.subSessions.forEach(sub => {
              if (sub.updatedAt >= startOfToday.getTime()) {
                todayTotalTokens += (sub.totalTokens || 0);
                todayInTokens += (sub.rawInputTokens || 0);
                todayOutTokens += (sub.rawOutputTokens || 0);
              }
            });
          }
        });

        function formatTokensSimple(n) {
          if (!n || n <= 0) return '0';
          if (n >= 1000000000) return (n / 1000000000).toFixed(1).replace(/\.0$/, '') + 'B';
          if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
          if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
          return n.toString();
        }

        if (wsTokensNum) {
          wsTokensNum.textContent = formatTokensSimple(todayTotalTokens);
        }
        if (wsTokensBadge) {
          let scopeLabel = (wsMode === 'current' && currentWorkspace && currentWorkspace.name) ? currentWorkspace.name : (t('wsAll') || 'Tất cả dự án');
          if (currentWorktree) {
            scopeLabel += ' • ' + currentWorktree;
          }
          const inFormatted = formatTokensSimple(todayInTokens);
          const outFormatted = formatTokensSimple(todayOutTokens);
          const numFormatted = todayTotalTokens.toLocaleString();
          wsTokensBadge.title = (currentLang === 'en')
            ? ('Today tokens (' + scopeLabel + '): ' + numFormatted + ' (in: ' + inFormatted + ', out: ' + outFormatted + ')')
            : ('Tổng token hôm nay (' + scopeLabel + '): ' + numFormatted + ' (in: ' + inFormatted + ', out: ' + outFormatted + ')');
        }

        // Bổ sung cờ isNeedReview: các task hoàn thành trong ngày hôm nay nhưng người dùng CHƯA bấm xem
        const enrichedSessions = allSessions.map(s => {
          const isNeedReview = s.status === 'done' && !reviewedIds.has(s.id) && s.updatedAt >= startOfToday.getTime();
          return {
            ...s,
            isNeedReview
          };
        });
        let filtered = enrichedSessions;

        // Lọc theo Workspace (nếu người dùng chọn tab Dự án này và đang mở 1 workspace)
        if (wsMode === 'current' && currentWorkspace && currentWorkspace.name) {
          const targetRepo = currentWorkspace.name.toLowerCase();
          filtered = filtered.filter(s => {
            if (!s.repo) return true;
            const sRepo = s.repo.toLowerCase();
            return sRepo === targetRepo || (s.cwd && s.cwd.toLowerCase().includes(targetRepo));
          });
        }

        // Lọc theo Git Worktree / Nhánh (nếu người dùng chọn 1 worktree cụ thể)
        if (currentWorktree) {
          const targetWt = currentWorktree.toLowerCase();
          filtered = filtered.filter(s => {
            return (s.branch && s.branch.toLowerCase() === targetWt) || (s.cwd && s.cwd.toLowerCase().includes(targetWt));
          });
        }

        // Lọc theo Search Query hoặc Tab lọc
        if (query) {
          // Khi tìm kiếm: tự động tìm kiếm trên TOÀN BỘ lịch sử sessions (không bị giới hạn bởi tab)
          filtered = filtered.filter(s => {
            const matchSelf = (
              (s.title && s.title.toLowerCase().includes(query)) ||
              (s.issueId && s.issueId.toLowerCase().includes(query)) ||
              (s.repo && s.repo.toLowerCase().includes(query)) ||
              (s.branch && s.branch.toLowerCase().includes(query)) ||
              (s.lastUserPrompt && s.lastUserPrompt.toLowerCase().includes(query))
            );
            if (matchSelf) return true;
            if (Array.isArray(s.subSessions)) {
              return s.subSessions.some(sub => (
                (sub.title && sub.title.toLowerCase().includes(query)) ||
                (sub.issueId && sub.issueId.toLowerCase().includes(query)) ||
                (sub.repo && sub.repo.toLowerCase().includes(query)) ||
                (sub.branch && sub.branch.toLowerCase().includes(query)) ||
                (sub.lastUserPrompt && sub.lastUserPrompt.toLowerCase().includes(query))
              ));
            }
            return false;
          });
        } else {
          // Khi không tìm kiếm: áp dụng tab lọc đang chọn
          if (currentFilter === 'today') {
            filtered = filtered.filter(s => s.updatedAt >= startOfToday.getTime());
          }
          // 'all': giữ nguyên toàn bộ sessions
        }

        const needAcceptList = filtered.filter(s => s.status === 'need_accept');
        const runningList = filtered.filter(s => s.status === 'running');
        const failedList = filtered.filter(s => s.status === 'failed');
        const needReviewList = filtered.filter(s => s.isNeedReview);
        const doneList = filtered.filter(s => s.status === 'done' && !s.isNeedReview);

        let html = '';

        if (needAcceptList.length > 0) {
          const isOpen = query ? true : sectionState.need_accept;
          html += '<div class="section-header" data-action="toggle-section" data-section="need_accept">' +
            '<span class="chevron ' + (isOpen ? 'open' : 'closed') + '">' +
              '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
            '</span>' +
            '<span style="color: #f59e0b; font-weight: 700;">' + t('secNeedAccept') + '</span>' +
            '<span class="count-badge">' + needAcceptList.length + '</span>' +
          '</div>' +
          '<div class="section-content ' + (isOpen ? '' : 'collapsed') + '">';
          needAcceptList.forEach(s => html += renderCard(s));
          html += '</div>';
        }

        if (runningList.length > 0) {
          const isOpen = query ? true : sectionState.running;
          html += '<div class="section-header" data-action="toggle-section" data-section="running">' +
            '<span class="chevron ' + (isOpen ? 'open' : 'closed') + '">' +
              '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
            '</span>' +
            '<span style="color: #3b82f6; font-weight: 700;">' + t('secRunning') + '</span>' +
            '<span class="count-badge">' + runningList.length + '</span>' +
          '</div>' +
          '<div class="section-content ' + (isOpen ? '' : 'collapsed') + '">';
          runningList.forEach(s => html += renderCard(s));
          html += '</div>';
        }

        if (failedList.length > 0) {
          const isOpen = query ? true : (sectionState.failed !== false);
          html += '<div class="section-header" data-action="toggle-section" data-section="failed">' +
            '<span class="chevron ' + (isOpen ? 'open' : 'closed') + '">' +
              '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
            '</span>' +
            '<span style="color: #ef4444; font-weight: 700;">' + t('secFailed') + '</span>' +
            '<span class="count-badge" style="background: rgba(239, 68, 68, 0.2); color: #f87171;">' + failedList.length + '</span>' +
          '</div>' +
          '<div class="section-content ' + (isOpen ? '' : 'collapsed') + '">';
          failedList.forEach(s => html += renderCard(s));
          html += '</div>';
        }

        if (needReviewList.length > 0) {
          const isOpen = query ? true : sectionState.need_review;
          html += '<div class="section-header" data-action="toggle-section" data-section="need_review">' +
            '<span class="chevron ' + (isOpen ? 'open' : 'closed') + '">' +
              '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
            '</span>' +
            '<span style="color: #c084fc; font-weight: 700;">' + t('secNeedReview') + '</span>' +
            '<span class="count-badge" style="background: rgba(168, 85, 247, 0.25); color: #e9d5ff;">' + needReviewList.length + '</span>' +
          '</div>' +
          '<div class="section-content ' + (isOpen ? '' : 'collapsed') + '">';
          needReviewList.forEach(s => html += renderCard(s));
          html += '</div>';
        }

        if (doneList.length > 0) {
          const isOpen = query ? true : sectionState.done;
          html += '<div class="section-header" data-action="toggle-section" data-section="done">' +
            '<span class="chevron ' + (isOpen ? 'open' : 'closed') + '">' +
              '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
            '</span>' +
            '<span style="color: #10b981; font-weight: 700;">' + t('secDone') + '</span>' +
            '<span class="count-badge">' + doneList.length + '</span>' +
          '</div>' +
          '<div class="section-content ' + (isOpen ? '' : 'collapsed') + '">';
          doneList.forEach(s => html += renderCard(s));
          html += '</div>';
        }

        if (filtered.length === 0) {
          if (currentWorktree) {
            html = '<div style="text-align: center; color: var(--text-muted); padding: 30px 16px; font-size: 12px; line-height: 1.6;">' +
              '<div style="margin-bottom: 8px; color: var(--text-muted);">' +
                '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"></line><circle cx="18" cy="6" r="3"></circle><circle cx="18" cy="6" r="3"></circle><path d="M18 9a9 9 0 0 1-9 9"></path></svg>' +
              '</div>' +
              '<div style="font-weight: 600; color: var(--text-main); margin-bottom: 4px;">' + (currentLang === 'en' ? 'Worktree: ' : 'Git Worktree: ') + escapeHtml(currentWorktree) + '</div>' +
              '<div>' + (currentLang === 'en' ? 'No Claude sessions recorded for this worktree yet.' : 'Chưa có phiên làm việc Claude nào trong worktree này.') + '</div>' +
              '<div style="margin-top: 8px; font-size: 11px; opacity: 0.8;">' + (currentLang === 'en' ? 'Run <code>claude</code> in this folder to start a new task.' : 'Mở terminal tại thư mục worktree này và gõ <code>claude</code> để bắt đầu task mới!') + '</div>' +
              '</div>';
          } else if (currentFilter === 'today') {
            html = '<div style="text-align: center; color: #64748b; padding: 24px;">' + t('noSessionsToday') + '</div>';
          } else {
            html = '<div style="text-align: center; color: #64748b; padding: 24px;">' + t('noSessionsFound') + '</div>';
          }
        }

        if (contentContainer) {
          contentContainer.innerHTML = html;
        }
      } catch (err) {
        console.error('Lỗi khi renderSessions:', err);
      }
    }

    // 5. Gắn sự kiện (Event Listeners)
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        renderSessions();
      });
    }

    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        const svg = refreshBtn.querySelector('svg');
        if (svg) svg.classList.add('spin');
        vscode.postMessage({ type: 'refresh' });
        setTimeout(() => {
          if (svg) svg.classList.remove('spin');
        }, 600);
      });
    }

    if (settingsBtn) {
      settingsBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'openSettings' });
      });
    }

    if (wsBtnCurrent) {
      wsBtnCurrent.addEventListener('click', () => {
        wsMode = 'current';
        saveState();
        renderSessions();
      });
    }

    if (wsBtnAll) {
      wsBtnAll.addEventListener('click', () => {
        wsMode = 'all';
        saveState();
        renderSessions();
      });
    }

    if (wsBtnWorktree) {
      wsBtnWorktree.addEventListener('click', (e) => {
        if (e.target.closest('#wsWorktreeClear')) {
          e.stopPropagation();
          currentWorktree = null;
          saveState();
          renderSessions();
          vscode.postMessage({ type: 'clearWorktreeFilter' });
          return;
        }
        vscode.postMessage({ type: 'openWorktreePicker' });
      });
    }

    modeBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        currentMode = btn.getAttribute('data-mode');
        saveState();
        renderSessions();
      });
    });

    filterBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        filterBtns.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentFilter = btn.getAttribute('data-filter');
        saveState();
        renderSessions();
      });
    });

    // Event Delegation cho Content Container: xử lý click Card, Delete, Diff, Approve, Toggle Header, Review, Filter Worktree
    if (contentContainer) {
      contentContainer.addEventListener('click', (e) => {
        const actionEl = e.target.closest('[data-action]');
        if (!actionEl) return;
        const action = actionEl.getAttribute('data-action');
        const id = actionEl.getAttribute('data-id');

        if (action === 'filter-worktree') {
          e.stopPropagation();
          const branch = actionEl.getAttribute('data-branch');
          if (branch) {
            currentWorktree = branch;
            saveState();
            renderSessions();
            vscode.postMessage({ type: 'setWorktreeFromCard', branch });
          }
          return;
        }

        if (action === 'toggle-section') {
          const section = actionEl.getAttribute('data-section');
          if (section) toggleSection(section);
          return;
        }

        if (action === 'delete') {
          e.stopPropagation();
          const title = actionEl.getAttribute('data-title') || '';
          const rawPath = actionEl.getAttribute('data-path') || '';
          const filePath = decodeURIComponent(rawPath);
          deleteSession(id, title, filePath);
          return;
        }

        if (action === 'diff') {
          e.stopPropagation();
          if (id) {
            openSession(id);
          }
          return;
        }

        if (action === 'approve') {
          e.stopPropagation();
          if (id) approveSession(id);
          return;
        }

        if (action === 'mark-reviewed') {
          e.stopPropagation();
          if (id) markSessionReviewed(id);
          return;
        }

        if (action === 'unmark-reviewed') {
          e.stopPropagation();
          if (id) unmarkSessionReviewed(id);
          return;
        }

        if (action === 'toggle-sub-sessions') {
          e.stopPropagation();
          const groupId = actionEl.getAttribute('data-group-id');
          if (groupId) {
            if (expandedGroupIds.has(groupId)) {
              expandedGroupIds.delete(groupId);
            } else {
              expandedGroupIds.add(groupId);
            }
            saveState();
            renderSessions();
          }
          return;
        }

        if (action === 'open') {
          e.stopPropagation();
          if (id) {
            openSession(id);
          }
          return;
        }
      });
    }

    window.addEventListener('message', event => {
      const message = event.data;
      if (message.type === 'switchTab' && message.tab) {
        if (message.tab === 'stats') {
          currentMode = 'stats';
        } else {
          currentMode = 'sessions';
          currentFilter = message.tab;
        }
        saveState();
        renderSessions();
        return;
      }
      if (message.type === 'setWorktreeFilter') {
        currentWorktree = message.branch || null;
        saveState();
        renderSessions();
        return;
      }
      if (message.type === 'updateTokenStats') {
        if (message.tokenStats) tokenStats = message.tokenStats;
        if (message.dailyBudgetUSD !== undefined) dailyBudgetUSD = message.dailyBudgetUSD;
        if (message.monthlyBudgetUSD !== undefined) monthlyBudgetUSD = message.monthlyBudgetUSD;
        saveState();
        if (currentMode === 'stats') renderTokenStats();
      } else if (message.type === 'updateSessions') {
        allSessions = Array.isArray(message.sessions) ? message.sessions : [];
        if (Array.isArray(message.reviewedIds)) {
          message.reviewedIds.forEach(id => reviewedIds.add(id));
        }
        if (message.currentWorkspace !== undefined) {
          currentWorkspace = message.currentWorkspace;
        }
        if (message.lang) {
          currentLang = message.lang;
        }
        if (message.worktreeFilter !== undefined) {
          currentWorktree = message.worktreeFilter || null;
        }
        if (message.hasWorktrees !== undefined) {
          hasWorkspaceWorktrees = !!message.hasWorktrees;
        }
        saveState();
        renderSessions();
      }
    });

    // 6. Khởi động render
    if (allSessions && allSessions.length > 0) {
      renderSessions();
    }

    // Thông báo cho extension biết Webview đã sẵn sàng
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
    }
}
exports.IssuesViewProvider = IssuesViewProvider;
//# sourceMappingURL=issuesViewProvider.js.map