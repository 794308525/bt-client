import { common, routes, ipc } from '@api/http'

interface PendingPanelWindow {
	id: number | string
	key: string
	window_id: number
}

// 新窗口先显示加载状态，连接任务不改变主窗口当前页面。
export const connectPanelWindow = async (panel: PendingPanelWindow) => {
	const update = (data: Record<string, unknown>) => ipc.invoke('panel-window-update', { window_id: panel.window_id, key: panel.key, ...data })
	try {
		const info: any = await common.sendAsync({ route: routes.panel.find.path, data: { panel_id: panel.id }, timeout: 5000 })
		if (!info?.status || !info.data) throw new Error(info?.msg || '获取面板信息失败')
		if (!await update({ label: info.data.title, loadingText: '正在获取面板登录地址' })) return
		const token: any = await common.sendAsync({ route: routes.panel.get_tmp_token.path, data: { panel_id: panel.id }, timeout: 12000 })
		if (!token?.status || !token.data) throw new Error(token?.msg || '获取面板登录地址失败')
		if (!await update({ loadingText: '正在加载面板页面' })) return
		const view: any = await common.sendAsync({
			route: routes.window.create.path,
			data: { view_key: panel.key, url: token.data, owner_window_id: panel.window_id, show: false, proxy_id: info.data.proxy_id || 0, auto_resize: { width: true, height: true, horizontal: true, vertical: true } },
			timeout: 25000,
		})
		if (!view?.status || view.data?.view_key !== panel.key) throw new Error(view?.msg || '面板窗口创建失败')
		await update({ ready: true })
	} catch (error: any) {
		await update({ error: error?.message || '面板打开失败' })
	}
}

export const openPanelWindow = async (id: number | string) => {
	const panel: PendingPanelWindow | false = await ipc.invoke('panel-window-create', id)
	if (panel) await connectPanelWindow(panel)
}
