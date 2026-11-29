'use strict';

const { BrowserWindow, ipcMain, Menu, screen } = require('electron');
const Services = require('ee-core/services');
const { pub } = require('../class/public.js');
const path = require('path');

// 面板网页始终保留原 BrowserView，只改变它所属的窗口。
class PanelWindows {
    constructor() {
        this.children = new Map();
        this.drag = null;
        this.dragTimer = null;
        this.dragPreview = null;
    }

    init(main) {
        this.main = main;
        const senderWindow = event => BrowserWindow.fromWebContents(event.sender);
        const trusted = event => senderWindow(event) === main || this.children.has(senderWindow(event));
        ipcMain.on('panel-card-menu', (event, id) => {
            if (senderWindow(event) !== main || !Number.isFinite(Number(id))) return;
            Menu.buildFromTemplate([{ label: '在新窗口打开', click: () => main.webContents.send('panel-card-new-window', id) }]).popup({ window: main });
        });
        ipcMain.handle('panel-window-create', (event, id) => {
            if (senderWindow(event) !== main) return false;
            if (!Number.isFinite(Number(id)) || Number(id) <= 0) return false;
            const key = require('crypto').randomUUID();
            const win = this.createWindow();
            const state = this.children.get(win);
            state.tabs.push({ id, key, label: '正在连接面板', loading: true, loadingText: '正在获取面板信息', error: '' });
            state.active = key;
            return { id, key, window_id: win.id };
        });
        ipcMain.handle('panel-window-update', (event, data) => {
            if (senderWindow(event) !== main || !data) return false;
            const win = this.getLoadingWindow(data.window_id, data.key);
            if (!win) return false;
            const state = this.children.get(win);
            const tab = state.tabs.find(item => item.key === data.key);
            if (typeof data.label === 'string') tab.label = data.label;
            if (typeof data.loadingText === 'string') tab.loadingText = data.loadingText;
            if (typeof data.error === 'string' && data.error) {
                tab.error = data.error;
                tab.loading = false;
            }
            if (data.ready) {
                const view = global.PanelViews[data.key];
                if (!view || !view.loaded || view.ownerWindow !== win) return false;
                tab.loading = false;
                tab.error = '';
                if (state.active === data.key) this.select(win, data.key);
            }
            this.render(win);
            return true;
        });
        ipcMain.on('panel-window-drag-start', (event, tab, nativeDrag = false) => {
            if (!trusted(event)) return;
            this.clearDrag();
            const source = senderWindow(event);
            const view = global.PanelViews[tab && tab.key];
            if (!view || !view.loaded || view.ownerWindow !== source) return;
            this.drag = { source, nativeDrag: nativeDrag === true, tab: { key: String(tab.key), id: tab.id, label: String(tab.label || '') } };
            this.notifyDrag(true, source);
        });
        ipcMain.on('panel-window-drop', (event, key) => {
            const target = senderWindow(event);
            if (!trusted(event) || !this.drag || this.drag.tab.key !== key || target === this.drag.source) return;
            const { source, tab } = this.drag;
            this.clearDrag();
            this.transfer(source, target, tab);
        });
        ipcMain.on('panel-window-drag-move', (event, point) => {
            if (!this.drag || senderWindow(event) !== this.drag.source || this.drag.nativeDrag) return;
            if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
            const bounds = this.drag.source.getBounds();
            const inHeader = point.x >= bounds.x && point.x < bounds.x + bounds.width && point.y >= bounds.y && point.y < bounds.y + 40;
            if (inHeader) return this.hideDragPreview();
            this.showDragPreview(point, this.drag.tab.label);
        });
        ipcMain.on('panel-window-drag-end', event => {
            if (!this.drag || senderWindow(event) !== this.drag.source) return;
            const drag = this.drag;
            const point = screen.getCursorScreenPoint();
            // 跨渲染进程的 drop 和 dragend 可能先后抵达，优先处理接收方的 drop。
            this.dragTimer = setTimeout(() => {
                if (this.drag !== drag) return;
                const { source, tab } = drag;
                this.clearDrag();
                const windows = [main, ...this.children.keys()].filter(win => !win.isDestroyed() && win.isVisible() && !win.isMinimized());
                const contains = (win, headerOnly) => {
                    const b = win.getBounds();
                    return point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + (headerOnly ? 40 : b.height);
                };
                // 原窗口标题栏内的拖动用于排序；其他窗口的标题栏可覆盖原窗口内容区。
                if (contains(source, true)) return;
                const target = windows.find(win => win !== source && contains(win, true));
                if (target) this.transfer(source, target, tab, point);
                else if (!contains(source, false) && !windows.some(win => win !== source && contains(win, false))) this.transfer(source, null, tab, point);
            }, drag.nativeDrag ? 80 : 0);
        });
        ipcMain.on('panel-window-action', (event, action, key) => {
            const win = senderWindow(event);
            const state = this.children.get(win);
            if (!state) return;
            if (action === 'minimize') return win.minimize();
            if (action === 'maximize') return win.isMaximized() ? win.unmaximize() : win.maximize();
            if (action === 'close-window') return win.close();
            if (!state.tabs.some(tab => tab.key === key)) return;
            if (action === 'retry') {
                const tab = state.tabs.find(item => item.key === key);
                if (!tab.error) return;
                tab.loading = true;
                tab.error = '';
                tab.loadingText = '正在获取面板信息';
                this.render(win);
                return main.webContents.send('panel-window-retry', { id: tab.id, key, window_id: win.id });
            }
            if (action === 'select') this.select(win, key);
            if (action === 'reload') global.PanelViews[key]?.webContents.reload();
            if (action === 'close') this.remove(win, key, true);
        });
        ipcMain.on('panel-window-reorder', (event, key, targetKey) => {
            const win = senderWindow(event);
            const state = this.children.get(win);
            if (!state) return;
            const from = state.tabs.findIndex(tab => tab.key === key);
            const to = state.tabs.findIndex(tab => tab.key === targetKey);
            if (from < 0 || to < 0 || from === to) return;
            if (this.drag?.source === win && this.drag.tab.key === key) this.clearDrag();
            state.tabs.splice(to, 0, state.tabs.splice(from, 1)[0]);
            this.render(win);
        });
    }

    getLoadingWindow(windowId, key) {
        const win = BrowserWindow.fromId(Number(windowId));
        const state = win && this.children.get(win);
        return state && !win.isDestroyed() && state.tabs.some(tab => tab.key === key && tab.loading) ? win : null;
    }

    notifyDrag(active, source) {
        for (const win of [this.main, ...this.children.keys()]) {
            if (win && !win.isDestroyed() && (!active || win !== source)) win.webContents.send('panel-window-dragging', active);
        }
    }

    clearDrag() {
        if (this.dragTimer) clearTimeout(this.dragTimer);
        this.dragTimer = null;
        if (this.drag) this.notifyDrag(false);
        this.hideDragPreview();
        this.drag = null;
    }

    showDragPreview(point, label) {
        if (!this.dragPreview || this.dragPreview.isDestroyed()) {
            const preview = new BrowserWindow({ width: 210, height: 40, frame: false, transparent: true, resizable: false, focusable: false, alwaysOnTop: true, skipTaskbar: true, show: false, webPreferences: { nodeIntegration: false, contextIsolation: true } });
            this.dragPreview = preview;
            preview.setIgnoreMouseEvents(true);
            const text = JSON.stringify(String(label || '')).replace(/</g, '\\u003c');
            const html = '<html><style>body{margin:0;font:13px sans-serif}.tab{height:36px;display:flex;align-items:center;padding:0 14px;background:#fff;border:1px solid #aac4eb;border-radius:6px;box-shadow:0 2px 6px #0003;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}</style><div class="tab"></div><script>document.querySelector(".tab").textContent=' + text + '</script></html>';
            preview.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
            preview.once('ready-to-show', () => { if (!preview.isDestroyed() && this.dragPreview === preview) preview.showInactive(); });
        }
        this.dragPreview.setPosition(Math.round(point.x - 35), Math.round(point.y - 18), false);
    }

    hideDragPreview() {
        const preview = this.dragPreview;
        this.dragPreview = null;
        if (preview && !preview.isDestroyed()) preview.destroy();
    }

    createWindow(point) {
        const win = new BrowserWindow({
            width: 1100, height: 750, minWidth: 480, minHeight: 300, frame: false, show: false,
            ...(point ? { x: Math.round(point.x - 130), y: Math.round(point.y - 20) } : {}),
            webPreferences: { nodeIntegration: true, contextIsolation: false }
        });
        const state = { tabs: [], active: '', ready: false };
        this.children.set(win, state);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', event => event.preventDefault());
        win.loadFile(path.join(pub.get_public_path(), 'html', 'panel-window.html'));
        win.webContents.once('did-finish-load', () => { state.ready = true; this.render(win); win.show(); });
        win.on('resize', () => this.layout(win));
        win.on('close', () => {
            for (const tab of [...state.tabs]) this.dispose(tab.key, win);
            state.tabs.length = 0;
        });
        win.on('closed', () => this.children.delete(win));
        return win;
    }

    render(win) {
        const state = this.children.get(win);
        if (state?.ready && !win.isDestroyed()) win.webContents.send('panel-window-state', { tabs: state.tabs, active: state.active });
    }

    layout(win) {
        const state = this.children.get(win);
        const view = state && global.PanelViews[state.active];
        if (!view || win.isDestroyed()) return;
        const [width, height] = win.getContentSize();
        view.setBounds({ x: 0, y: 40, width, height: Math.max(0, height - 40) });
        view.setAutoResize({ width: true, height: true });
    }

    select(win, key) {
        const state = this.children.get(win);
        const view = global.PanelViews[key];
        if (!state || !state.tabs.some(tab => tab.key === key)) return;
        const previous = global.PanelViews[state.active];
        if (previous?.searchViewObj) Services.get('window').closeSearchView(previous);
        state.active = key;
        if (!view || view.ownerWindow !== win || !view.loaded) {
            win.setBrowserView(null);
            this.render(win);
            return;
        }
        win.setBrowserView(view);
        this.layout(win);
        this.render(win);
        view.webContents.focus();
    }

    dispose(key, win) {
        const view = global.PanelViews[key];
        if (!view || view.ownerWindow !== win) return;
        if (view.searchViewObj) Services.get('window').closeSearchView(view);
        win.removeBrowserView(view);
        if (!view.webContents.isDestroyed()) view.webContents.destroy();
        delete global.PanelViews[key];
    }

    remove(win, key, destroy) {
        const state = this.children.get(win);
        if (!state) return;
        const index = state.tabs.findIndex(tab => tab.key === key);
        if (index < 0) return;
        if (destroy) this.dispose(key, win);
        state.tabs.splice(index, 1);
        if (!state.tabs.length) { win.close(); return; }
        if (state.active === key) this.select(win, state.tabs[Math.min(index, state.tabs.length - 1)].key);
        else this.render(win);
    }

    transfer(source, target, tab, point) {
        const view = global.PanelViews[tab && tab.key];
        if (!view || !view.loaded || view.ownerWindow !== source || source.isDestroyed()) return false;
        if (source !== this.main && !this.children.get(source)?.tabs.some(item => item.key === tab.key)) return false;
        if (target && target !== this.main && !this.children.has(target)) return false;
        if (!target) target = this.createWindow(point);
        if (view.searchViewObj) Services.get('window').closeSearchView(view);
        source.removeBrowserView(view);
        view.ownerWindow = target;
        view.is_show = false;
        if (target === this.main) {
            this.main.webContents.send('panel-window-attached', { key: String(tab.key), id: tab.id, label: String(tab.label || '') });
            this.main.show();
            this.main.focus();
        } else {
            const state = this.children.get(target);
            state.tabs.push({ key: String(tab.key), id: tab.id, label: String(tab.label || '') });
            this.select(target, tab.key);
            if (state.ready) { target.show(); target.focus(); }
        }
        if (source === this.main) this.main.webContents.send('panel-window-removed', String(tab.key));
        else this.remove(source, tab.key, false);
        return true;
    }
}

module.exports = { panelWindows: new PanelWindows() };
