<template>
	<el-dialog v-model="visible" :title="`SSH 授权与连接 · ${title}`" width="min(680px, 95vw)" :close-on-click-modal="false" :close-on-press-escape="!busy" :show-close="!busy" :before-close="close">
		<el-alert v-if="busy" :title="busyText" type="info" :closable="false" show-icon />
		<el-alert v-if="message" :title="message" :type="messageType" :closable="false" show-icon class="ssh-alert" />
		<el-alert v-if="info.panel_http" title="此面板使用 HTTP，请先确认网络可信；SSH 地址也需要确认与此面板属于同一台服务器。" type="warning" :closable="false" show-icon class="ssh-alert" />
		<el-form label-width="100px" :disabled="busy" class="ssh-form">
			<el-form-item label="SSH 地址"><el-input v-model="form.host" placeholder="服务器 IP 或可直连域名" /></el-form-item>
			<el-form-item label="SSH 端口"><el-input-number v-model="form.port" :min="1" :max="65535" :controls="false" /></el-form-item>
			<el-form-item label="用户名"><el-input v-model="form.username" placeholder="root" /></el-form-item>
			<el-form-item label="SSH 代理"><el-select v-model="form.proxy_id" class="ssh-full"><el-option label="直接连接" :value="0" /><el-option v-for="proxy in info.proxies || []" :key="proxy.id" :label="proxy.name" :value="proxy.id" /></el-select></el-form-item>
			<el-form-item label="使用范围"><el-radio-group v-model="scope"><el-radio value="system" :disabled="!info.system_available">简易全局（系统终端和本软件）</el-radio><el-radio value="app">仅本软件</el-radio></el-radio-group></el-form-item>
		</el-form>
		<div class="ssh-status">
			<div><strong>面板接口：</strong>{{ panelStatus }}</div>
			<div><strong>本机密钥：</strong>{{ info.key_exists ? '已生成' : '未配置' }}</div>
			<div><strong>公钥授权：</strong>{{ authorizationText }}</div>
			<div><strong>临时任务：</strong>{{ info.pending ? '待核对或清理' : '无待处理任务' }}</div>
			<div><strong>SSH 连接：</strong>{{ connectionText }}</div>
		</div>
		<p class="ssh-help">地址可能经过代理或端口映射，请确认连接的 SSH 服务器与当前面板属于同一台机器。授权会向服务器用户的 authorized_keys 添加本机公钥，不修改 SSH 设置或防火墙。</p>
		<p class="ssh-help">{{ info.system_available ? '选择简易全局后，验证连接成功时会为此地址添加系统 SSH 配置；选择仅本软件会移除本软件此前创建的对应配置。' : '商店版受系统沙盒限制，只能使用本软件连接。' }}</p>
		<p v-if="info.key_exists" class="ssh-help">私钥保存在本机应用数据中，由本机文件权限保护。删除面板并保留授权时，会将凭据加密保存至终端列表，该记录可随业务数据备份。</p>
		<p v-if="info.pending_task" class="ssh-help">待处理任务：{{ info.pending_task }}</p>
		<el-collapse v-if="info.public_key"><el-collapse-item title="查看本机公钥（用于人工核查）"><el-input :model-value="info.public_key" type="textarea" :rows="3" readonly /></el-collapse-item></el-collapse>
		<el-input v-if="command" :model-value="command" readonly class="ssh-command" />
		<p v-if="command && form.proxy_id" class="ssh-help">此命令不包含客户端中的代理，系统 SSH 需要自行配置代理。</p>
		<section v-if="fingerprint" class="ssh-fingerprint">
			<strong>{{ fingerprintChanged ? '服务器主机指纹已变化' : '首次连接，请核对服务器主机指纹' }}</strong>
			<code>{{ fingerprint }}</code>
			<p>请通过独立可信渠道与服务器核对；确认后才会使用本机私钥登录。</p>
			<el-button type="warning" :disabled="busy" @click="connect(true)">确认指纹并连接</el-button>
		</section>
		<template #footer>
			<div class="ssh-footer">
				<div><el-button v-if="mutating" :disabled="cancelling" @click="cancelOperation">{{ cancelling ? '正在取消' : '取消并清理' }}</el-button><el-button v-if="info.pending || (info.authorization === 'revoked' && (info.system_configured || info.system_cleanup_pending))" :disabled="busy" @click="cleanup">重试清理</el-button><el-button v-if="info.authorization === 'unknown' && !info.pending" :disabled="busy" @click="acknowledge">已人工核查</el-button><el-button v-if="info.authorization === 'written'" :disabled="busy || info.pending" @click="revoke">撤销本机授权</el-button></div>
				<div><el-button :disabled="busy" @click="close()">关闭</el-button><el-button :disabled="busy" @click="probe">检查网络</el-button><el-button :disabled="busy || info.pending" @click="authorize">{{ info.authorization === 'written' ? '再次授权' : '开始授权' }}</el-button><el-button v-if="connection" type="primary" :disabled="busy" @click="openTerminal">打开终端</el-button><el-button v-else type="primary" :disabled="busy || !info.key_exists || !!fingerprint" @click="connect(false)">验证连接</el-button></div>
			</div>
		</template>
	</el-dialog>
</template>

<script setup lang="ts">
import { ElMessageBox } from 'element-plus'
import { common, routes } from '@api/http'

const emit = defineEmits<{ (event: 'connected', data: any): void }>()
const visible = ref(false), title = ref(''), panelId = ref(0), busyText = ref(''), message = ref(''), messageType = ref<'success' | 'warning' | 'error' | 'info'>('info')
const panelStatus = ref('未检查'), connectionText = ref('未检查'), fingerprint = ref(''), fingerprintChanged = ref(false), command = ref('')
const connection = ref<any>()
const mutating = ref(false), cancelling = ref(false)
const info = ref<any>({}), scope = ref<'system' | 'app'>('system'), form = reactive({ host: '', port: 22, username: 'root', proxy_id: 0 })
const busy = computed(() => !!busyText.value)
const authorizationText = computed(() => ({ none: '尚未授权', pending: '处理中', written: '公钥已写入，需通过连接确认', failed: '写入失败', unknown: '结果待确认', revoked: '已撤销' } as Record<string, string>)[info.value.authorization || 'none'] || '未检查')
const call = async (name: string, data: any = {}) => {
	const result: any = await common.sendAsync({ route: (routes.panel as any)[name].path, data: { panel_id: panelId.value, ...data }, timeout: 90000 })
	if (!result?.status) throw new Error(result?.msg || '操作失败')
	return result.data
}
const fields = () => ({ host: form.host.trim(), port: form.port, username: form.username.trim(), proxy_id: form.proxy_id, scope: scope.value })
const updateInfo = (value: any, resetForm = false) => {
	info.value = value || {}
	if (resetForm && value?.defaults) { Object.assign(form, value.defaults); scope.value = value.system_available ? (value.scope || 'system') : 'app' }
}
const fail = (error: unknown) => { message.value = error instanceof Error ? error.message : '操作失败'; messageType.value = 'error' }
const open = async (id: number) => {
	if (busy.value) return
	cancelConnection()
	panelId.value = id; visible.value = true; title.value = ''; message.value = ''; fingerprint.value = ''; command.value = ''; connectionText.value = '未检查'; panelStatus.value = '检查中'; info.value = {}
	busyText.value = '正在读取本机配置并检查面板接口…'
	try {
		const result = await call('ssh_info'); updateInfo(result, true); title.value = result.title
		try { await call('ssh_verify'); panelStatus.value = '计划任务接口可访问' }
		catch (error) { panelStatus.value = '不可用'; fail(error) }
	} catch (error) { panelStatus.value = '不可用'; fail(error) }
	finally { busyText.value = '' }
}
const probe = async () => {
	cancelConnection()
	busyText.value = '正在检查 SSH 网络…'; message.value = ''; connectionText.value = '检查中'
	try { const result = await call('ssh_probe', fields()); connectionText.value = result.reachable ? '端口可连接，尚未验证身份' : '网络不可达'; message.value = result.reachable ? 'SSH 端口可以建立 TCP 连接，仍需验证主机和密钥。' : result.message; messageType.value = result.reachable ? 'success' : 'warning' }
	catch (error) { connectionText.value = '检查失败'; fail(error) }
	finally { busyText.value = '' }
}
const authorize = async () => {
	try { await ElMessageBox.confirm(`将通过此面板的临时计划任务，为服务器账号 ${form.username} 添加本机公钥。${scope.value === 'system' ? '验证连接成功后还会为该地址修改本机 SSH 配置。' : '使用范围为本软件。'}请确认 SSH 地址与该面板指向同一服务器。`, '确认 SSH 授权', { type: 'warning', confirmButtonText: '开始授权', cancelButtonText: '取消' }) } catch { return }
	cancelConnection(); mutating.value = true; cancelling.value = false; busyText.value = '正在创建临时任务并核对授权结果，请勿关闭…'; message.value = ''; fingerprint.value = ''
	try { const result = await call('ssh_authorize', fields()); updateInfo(result); message.value = result.message; messageType.value = result.last_result?.ok && result.authorization === 'written' && !result.pending ? 'success' : 'warning'; connectionText.value = '尚未验证' }
	catch (error) { fail(error); try { updateInfo(await call('ssh_info')) } catch {} }
	finally { busyText.value = ''; mutating.value = false; cancelling.value = false }
}
const revoke = async () => {
	try { await ElMessageBox.confirm('将移除本功能为当前账号添加的本机公钥，以及本软件创建的对应系统 SSH 配置；已有连接可能需要其他凭据才能再次登录。', '撤销 SSH 授权', { type: 'warning', confirmButtonText: '确认撤销', cancelButtonText: '取消' }) } catch { return }
	cancelConnection(); mutating.value = true; cancelling.value = false; busyText.value = '正在撤销公钥并清理临时任务…'; message.value = ''; fingerprint.value = ''
	try { const result = await call('ssh_revoke', fields()); updateInfo(result); message.value = result.message; messageType.value = result.authorization === 'revoked' && !result.pending && !result.system_configured && !result.system_cleanup_pending ? 'success' : 'warning'; connectionText.value = '未检查' }
	catch (error) { fail(error); try { updateInfo(await call('ssh_info')) } catch {} }
	finally { busyText.value = ''; mutating.value = false; cancelling.value = false }
}
const cancelOperation = async () => {
	cancelling.value = true; busyText.value = '正在取消后续步骤并清理任务；已经开始的服务器操作可能仍会完成…'
	try { await call('ssh_cancel_authorization') } catch (error) { fail(error); cancelling.value = false }
}
const cleanup = async () => {
	busyText.value = '正在核对并清理本次临时任务…'; message.value = ''
	try { updateInfo(await call('ssh_cleanup')); message.value = '临时任务已核对并清理，请检查公钥授权状态。'; messageType.value = 'success' }
	catch (error) { fail(error); try { updateInfo(await call('ssh_info')) } catch {} }
	finally { busyText.value = '' }
}
const acknowledge = async () => {
	try { await ElMessageBox.confirm('上次任务是否写入或撤销公钥无法确定。请先在服务器检查该账号的 authorized_keys，确认后再解除待确认状态。', '确认已人工核查', { type: 'warning', confirmButtonText: '已核查', cancelButtonText: '取消' }) } catch { return }
	busyText.value = '正在更新状态…'
	try { updateInfo(await call('ssh_acknowledge')); message.value = '已解除待确认状态，可以重新授权。'; messageType.value = 'info' } catch (error) { fail(error) }
	finally { busyText.value = '' }
}
const shellQuote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"
const connect = async (accept: boolean) => {
	if (!accept && (scope.value === 'system' || info.value.system_configured)) {
		const description = scope.value === 'system' ? '连接验证成功后，会为此服务器修改本机 SSH 配置。配置冲突时会尝试恢复原内容。' : '连接验证成功后，会移除本软件此前为此服务器创建的系统 SSH 配置。'
		try { await ElMessageBox.confirm(description, '确认系统 SSH 配置', { type: 'warning', confirmButtonText: '继续', cancelButtonText: '取消' }) } catch { return }
	}
	cancelConnection()
	busyText.value = '正在验证 SSH 主机身份并连接…'; message.value = ''; connectionText.value = '连接中'
	try {
		const result = await call('ssh_connect', { ...fields(), accept_fingerprint: accept ? fingerprint.value : '' })
		if (result.state !== 'ready') { fingerprint.value = result.fingerprint || ''; fingerprintChanged.value = !!result.fingerprint_changed; connectionText.value = '连接失败'; message.value = result.message; messageType.value = fingerprint.value ? 'warning' : 'error'; return }
		fingerprint.value = ''; connectionText.value = '认证成功'; info.value.system_configured = result.system_present; command.value = result.system_configured ? `ssh ${form.username}@${form.host}` : `ssh -i ${shellQuote(result.key_path)} -p ${form.port} ${form.username}@${form.host}`
		connection.value = result; message.value = `SSH 认证成功。${result.system_message ? result.system_message + '。' : ''}连接会短暂保留，请及时打开终端。`; messageType.value = (scope.value === 'system' && !result.system_configured) || (scope.value === 'app' && result.system_present) ? 'warning' : 'success'
	} catch (error) { connectionText.value = '连接失败'; fail(error) }
	finally { busyText.value = '' }
}
const cancelConnection = () => { if (connection.value?.ticket) call('ssh_cancel', { ticket: connection.value.ticket }).catch(() => {}); connection.value = undefined }
const openTerminal = () => { if (!connection.value) return; const value = connection.value; connection.value = undefined; visible.value = false; emit('connected', value) }
const close = (done?: () => void) => { if (busy.value) return; cancelConnection(); visible.value = false; done?.() }
watch(() => [form.host, form.port, form.username, form.proxy_id, scope.value], () => { if (!busy.value) { cancelConnection(); fingerprint.value = ''; connectionText.value = '未检查'; command.value = '' } })
onBeforeUnmount(cancelConnection)
defineExpose({ open })
</script>

<style scoped>
.ssh-alert { margin-bottom: 1rem; }
.ssh-form { margin-top: 1.2rem; }
.ssh-full { width: 100%; }
.ssh-status { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .8rem; padding: 1rem; background: var(--el-fill-color-light); border-radius: .5rem; }
.ssh-help { color: var(--el-text-color-secondary); line-height: 1.6; margin: 1rem 0; }
.ssh-command { margin-bottom: 1rem; }
.ssh-fingerprint { padding: 1rem; border: 1px solid var(--el-border-color); border-radius: .5rem; }
.ssh-fingerprint code { display: block; margin: .8rem 0; overflow-wrap: anywhere; }
.ssh-fingerprint p { margin: .8rem 0; }
.ssh-footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .8rem; }
</style>
