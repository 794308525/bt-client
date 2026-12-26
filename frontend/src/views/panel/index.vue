<template>
	<div class="panel px-[3.6rem] pt-[2.4rem]">
		<template v-if="isShow">
			<div class="panel__header flex justify-between items-center mb-[2.4rem]">
				<div class="panel-primary-actions flex items-center flex-shrink-0">
					<div class="panel-brand flex items-center">
						<img :src="AppLogo" class="panel-brand__logo" :alt="pub.lang('寰宇运维')" />
						<div class="panel-brand__content">
							<div class="panel-brand__name">{{ pub.lang('寰宇运维') }}</div>
							<a
								class="panel-brand__site"
								href="https://www.bt.cn/u/XbfWPO"
								target="_blank"
								rel="noopener noreferrer">
								{{ pub.lang('宝塔官网') }}
								<el-icon><TopRight /></el-icon>
							</a>
						</div>
					</div>
					<el-button type="primary" size="large" @click="addPanel">{{
						pub.lang('添加面板')
					}}</el-button>
					<el-button text class="panel-secondary-action" @click="importPanel">{{ pub.lang('导入') }}</el-button>
					<el-button text class="panel-secondary-action" @click="exportPanel">{{ pub.lang('导出') }}</el-button>
					<el-tooltip v-if="loadProgress.total && (loadProgress.mode !== 'background' || loadProgress.completed < loadProgress.total)" :content="loadProgressTooltip" :show-after="100" :enterable="false" placement="bottom">
					<div class="panel-load-progress" :class="{ 'panel-load-progress--background': loadProgress.mode === 'background' }" aria-live="polite">
						<div v-if="loadProgress.mode !== 'background'" class="panel-load-progress__text">
							<strong>{{ loadProgress.completed === loadProgress.total ? pub.lang('检测完成') : pub.lang('正在检测') }} {{ loadProgress.completed }}/{{ loadProgress.total }}</strong>
							<span>{{ pub.lang('进行中') }} {{ loadProgress.running }}</span>
							<span>{{ pub.lang('排队') }} {{ loadProgress.queued }}</span>
							<span v-if="loadProgress.failed" class="panel-load-progress__failed">{{ pub.lang('异常') }} {{ loadProgress.failed }}</span>
						</div>
						<div class="panel-load-progress__track" role="progressbar" :aria-label="pub.lang('面板检测进度')" :aria-valuenow="loadProgress.completed" :aria-valuemax="loadProgress.total" aria-valuemin="0">
							<div class="panel-load-progress__fill" :style="{ width: `${loadProgress.completed / loadProgress.total * 100}%` }" />
						</div>
					</div>
					</el-tooltip>
				</div>
				<div class="panel-toolbar flex items-center min-w-0">
					<div class="panel-control panel-control--group flex items-center">
						<span class="panel-control__label">{{ pub.lang('分组') }}</span>
						<div ref="groupSegmentRef" class="panel-segmented panel-group-segmented flex items-center">
							<el-radio-group
								:model-value="currentGroupID"
								@input="switchGroup"
								class="panel-segmented__group">
								<span
									class="panel-segmented__indicator"
									:style="groupIndicatorStyle" />
								<el-radio-button
									v-for="item in groupList"
									:key="item.group_id"
									:label="item.group_name"
									:value="item.group_id">
									<span>{{ item.group_name }}</span>
									<span v-if="showGroupCount" class="panel-segmented__count">
										{{ item.panel_count || 0 }}
									</span>
								</el-radio-button>
							</el-radio-group>
							<el-tooltip
								class="box-item"
								effect="dark"
								:content="pub.lang('管理分组')"
								:enterable="false"
								placement="bottom">
								<el-button
									text
									:icon="Setting"
									class="panel-segmented__tool"
									@click="groupManageVisible = true" />
								</el-tooltip>
						</div>
						<div class="panel-group-select">
							<el-select v-model="currentGroupID" @change="switchGroup">
								<el-option
									v-for="item in groupList"
									:key="item.group_id"
									:label="showGroupCount ? `${item.group_name} ${item.panel_count || 0}` : item.group_name"
									:value="item.group_id" />
							</el-select>
							<el-tooltip
								:content="pub.lang('管理分组')"
								:enterable="false"
								placement="bottom">
								<el-button
									text
									:icon="Setting"
									class="panel-segmented__tool"
									@click="groupManageVisible = true" />
							</el-tooltip>
						</div>
					</div>
					<el-divider direction="vertical" class="panel-toolbar-divider"></el-divider>
					<div class="panel-control panel-control--sort flex items-center flex-shrink-0">
						<span class="panel-control__label">{{ pub.lang('排序') }}</span>
						<div ref="sortSegmentRef" class="panel-segmented flex items-center">
							<el-radio-group
								:model-value="sortMode"
								class="panel-segmented__group"
								@change="changeSortMode">
								<span
									class="panel-segmented__indicator"
									:style="sortIndicatorStyle" />
								<el-radio-button
									v-for="item in sortOptions"
									:key="item.value"
									:label="item.label"
									:value="item.value" />
							</el-radio-group>
						</div>
					</div>
					<el-divider direction="vertical" class="panel-toolbar-divider"></el-divider>
					<div class="panel-utility-actions">
						<el-switch
							v-model="isShowIP"
							inline-prompt
							:active-text="pub.lang('隐藏IP')"
							:inactive-text="pub.lang('显示IP')"
							:active-action-icon="Hide"
							:inactive-action-icon="View"
							@change="isShowIP = !!isShowIP" />
						<el-divider direction="vertical" class="panel-utility-divider"></el-divider>
						<el-tooltip :content="pub.lang('刷新')" :enterable="false" placement="bottom">
							<el-button
								text
								:icon="Refresh"
								class="panel-tool-icon"
								@click="getPanelList()" />
						</el-tooltip>
					</div>
					<div :class="['panel-search', { 'panel-search--active': isActive }]">
						<el-icon :size="24" class="mr-[1.6rem]">
							<svg width="24" height="24" viewBox="0 0 24 24" focusable="false" class="NMm5M">
								<path
									d="M20.49 19l-5.73-5.73C15.53 12.2 16 10.91 16 9.5A6.5 6.5 0 1 0 9.5 16c1.41 0 2.7-.47 3.77-1.24L19 20.49 20.49 19zM5 9.5C5 7.01 7.01 5 9.5 5S14 7.01 14 9.5 11.99 14 9.5 14 5 11.99 5 9.5z"></path>
							</svg>
						</el-icon>
						<el-input
							v-model="searchServic"
							clearable
							:placeholder="pub.lang('跨组搜索 IP/名称')"
							@keydown.enter="getPanelList()"
							@focus="isActive = true"
							@blur="isActive = false" />
					</div>
				</div>
			</div>
			<div ref="panelContentRef" class="panel__content">
				<el-scrollbar :height="mainHeight - 100">
					<el-row class="cardList w-full" :gutter="10">
						<div class="panel-card-group">
						<el-col
							v-for="(item, index) in showListArray"
							:key="item.panel_id"
							:data-panel-id="item.panel_id"
							v-memo="[
								item.panel_id,
								item.panelInfo,
								item.device_status,
								item.current_disk,
								item.is_open,
								item.ov,
								item.title,
								item.url,
								item.is_demo,
								isShowIP,
								canDragSort,
								isReconnecting(item.panel_id),
								draggedPanelID === item.panel_id,
							]"
							:xs="24"
							:sm="12"
							:md="8"
							:lg="6"
							:xl="4"
							class="mb-[1rem] panel-card-col"
							:class="{
								'panel-card-col--dragging': draggedPanelID === item.panel_id,
							}"
							@dragover.prevent="queuePanelMove(item.panel_id, $event)"
							@drop.stop.prevent="finishPanelDrag"
							@click="openPanelView(item, $event)"
							@contextmenu.prevent="openPanelContextMenu(item)">
							<el-card
								class="card-panel-item "
								:class="{
									isError:
										item.device_status === 'offline' ||
										(item.panelInfo.isError && item.device_status !== 'online'),
									isWarning: item.panelInfo.isError && item.device_status === 'online',
									isNoOpen: !item.is_open,
								}">
								<template #header>
									<!-- <div class="card-panel-header flex justify-between items-center w-full"> -->
									<div class="flex flex-1 items-center min-w-0 pl-[.75rem] py-[.75rem]">
										<span
											class="panel-drag-handle mr-2 flex-shrink-0"
											:class="{ 'panel-drag-handle--disabled': !canDragSort }"
											:draggable="canDragSort"
											:title="dragHandleTitle"
											@click.stop
											@dragstart.stop="startPanelDrag(index, $event)"
											@dragend.stop="finishPanelDrag">
											<bt-icon name="sort" size="16" color="#939393" />
										</span>
										<div class="flex flex-1 flex-col min-w-0">
											<template v-if="isShowIP">
												<div class="flex items-center">
													<span class="truncate max-w-[200px]">{{ item.title }}</span>
													<span
														class="ml-2 text-[.8rem] py-[.2rem] px-[.4rem] rounded-[4px] flex-shrink-0"
														:class="[authType[item.ov].text, authType[item.ov].bg]"
														>{{ authType[item.ov].name }}</span
													>
												</div>
												<button
													type="button"
													class="panel-copy-address"
													:title="pub.lang('复制IP')"
													@click.stop="copyPanelAddress(item.url)">
													<span>[{{ getUrlLink(item.url) }}]</span>
													<el-icon><CopyDocument /></el-icon>
												</button>
											</template>
											<template v-else>
												<!-- 兼容标题是IP的情况 -->
												<span v-show="!checkIp(item.title)" class="truncate max-w-[200px]">{{ item.title }}</span>
											</template>
										</div>
									</div>
									<span
										class="panel-device-status flex-shrink-0"
										:class="`panel-device-status--${getDeviceStatusClass(item)}`">
										<i></i>{{ getDeviceStatusText(item) }}
									</span>
								<el-dropdown v-if="!item.is_demo" class="align-right cursor-pointer" trigger="click">
										<el-button :icon="Setting" size="small" class="card-btn-style text-primary" />
										<template #dropdown>
											<el-dropdown-menu>
												<el-dropdown-item
													v-if="item.is_open"
													:disabled="item.panelInfo.isError"
													@click="openPanelView(item)"
													>{{ pub.lang('打开') }}</el-dropdown-item
												>
												<el-dropdown-item @click="editPanelInfo(item)">{{
													pub.lang('编辑')
												}}</el-dropdown-item>
												<el-dropdown-item v-if="[2, 3].includes(Number(item.auth_type))" @click="openPanelSsh(item.panel_id)">SSH 授权与连接</el-dropdown-item>
												<el-dropdown-item @click="removePanel(item)">{{
													pub.lang('删除')
												}}</el-dropdown-item>
											</el-dropdown-menu>
									</template>
								</el-dropdown>
								<span v-else class="panel-demo-badge">{{ pub.lang('演示') }}</span>
									<!-- </div> -->
								</template>
								<template v-if="!item.panelInfo.isError">
									<div class="card-content">
										<div class="rows">
											<span class="label">{{ pub.lang('负载') }}：</span>
											<span class="value">{{ createLoadInfo(item.panelInfo.load) }}</span>
										</div>
										<div class="rows">
											<span class="label">{{ pub.lang('网络') }}：</span>
											<span class="value">
												<span class="mr-4">
													<el-icon color="#F7B851" :size="14"><Top /></el-icon>
													{{ getByteUnit(item.panelInfo.up) }}
												</span>
												<span>
													<el-icon color="#52A9FF" :size="14"><Bottom /></el-icon>
													{{ getByteUnit(item.panelInfo.down) }}
												</span>
											</span>
										</div>
										<div class="rows">
											<span class="label">CPU：</span>
											<span class="value"
												>{{ pub.lang('{}核', item.panelInfo.cpu[1]) }} ({{
													item.panelInfo.cpu[0]
												}}%)</span
											>
											<el-progress
												:percentage="Number(item.panelInfo.cpu[0])"
												:show-text="false"
												status="success" />
										</div>
										<div class="rows">
											<span class="label">{{ pub.lang('内存') }}：</span>
											<span class="value"
												>{{ item.panelInfo.mem.memRealUsed }} / {{ item.panelInfo.mem.memTotal }}MB
												({{ createMemoryInfo(item.panelInfo.mem) }}%)</span
											>
											<el-progress
												:percentage="createMemoryInfo(item.panelInfo.mem)"
												:show-text="false"
												status="success" />
										</div>
									</div>
									<div class="rows">
										<span class="label">
											<div class="flex">
												<span>{{ pub.lang('磁盘') }}：</span>
												<el-select
													v-model="item.current_disk"
													size="small"
													class="flex-1 disk-card-select"
													@click.native.stop
													@change="onChangeDiskPath($event, item)"
													placeholder=" ">
													<el-option
														v-for="(items, index) in item.panelInfo.disk"
														:key="index"
														:label="diskTitle(items)"
														:value="items.path"
														class="disk-card-option" />
												</el-select>
											</div>
										</span>
										<span class="value">
											<el-progress
												:percentage="diskProgress(item, item.current_disk)"
												:show-text="false"
												status="success" />
										</span>
									</div>
								</template>
								<template v-else>
									<div class="panel-error-state h-[14rem]">
										<div class="panel-error-message">
											<span
											v-if="item.panelInfo.isError"
											:class="item.device_status === 'online' ? 'text-amber-500' : 'text-red-500'"
											>[{{ getDeviceStatusText(item) }}] {{ item.panelInfo.errorMsg }}</span
										>
										</div>
										<el-tooltip
											:content="pub.lang('重新检测当前地址，并自动尝试备用协议和设备可达性')"
											:enterable="false"
											placement="top">
											<el-button
												class="panel-reconnect-button"
												:icon="Refresh"
												:loading="isReconnecting(item.panel_id)"
												@click.stop="reconnectPanel(item)">
												{{ isReconnecting(item.panel_id) ? pub.lang('正在尝试') : pub.lang('手动重连') }}
											</el-button>
										</el-tooltip>
									</div>
								</template>
							</el-card>
						</el-col>
						</div>
					</el-row>
				</el-scrollbar>
			</div>
		</template>
		<template v-else>
			<div class="welcome flex flex-col items-center justify-center" :style="{ height: '600px' }">
				<el-image :src="AppLogo" class="w-[20rem] h-[20rem] rounded-[22%] overflow-hidden" :alt="pub.lang('寰宇运维')" />
				<span class="text-[1.6rem] my-4">{{ pub.lang('欢迎来到面板管理系统') }}</span>
				<div>
					<el-button type="primary" @click="addPanel">{{ pub.lang('点击添加面板') }}</el-button>
					<el-button @click="importPanel">{{ pub.lang('导入文件') }}</el-button>
				</div>
			</div>
		</template>

		<!-- 添加、编辑面板 -->
		<addPanelDialog @refresh="getPanelList" @ssh-config="openPanelSsh" />
		<panelSshDialog ref="panelSshRef" @connected="launchPanelTerminal" />
		<!-- 分组管理 -->
		<groupManageDialog @refresh="getPanelList" />
		<!-- 创建、编辑分组-->
		<AddGroup @refresh="getPanelList" />
		<!-- 安装并绑定-进度 -->
		<installLog @refresh="getPanelList" />
		<!-- 安装并绑定-结果 -->
		<installResults />
	</div>
</template>

<script setup lang="ts">
defineOptions({
	name: 'Home',
})
import { usePanelBase } from '@store/panel'
import { Setting, Refresh, Hide, View, TopRight, CopyDocument } from '@element-plus/icons-vue'
import { useSettingStore } from '@store/setting'
import { ElMessageBox, ElCheckbox } from 'element-plus'
import { h } from 'vue'
import { useMessage } from '@utils/hooks/message'
import { useRouter } from 'vue-router'
import addPanelDialog from './components/AddPanel/index.vue'
import panelSshDialog from './components/PanelSsh.vue'
import { useXtermBase } from '@store/xterm'
import groupManageDialog from './components/GroupManage/index.vue'
import installLog from './components/AddPanel/installLog.vue'
import installResults from './components/AddPanel/installResults.vue'
import AddGroup from '@views/panel/components/AddGroup/index.vue'
import AppLogo from '@/assets/images/logo.png'
import { pub, getByteUnit, copyText } from '@utils/tools'
import { record_disk, set_panel_sort, type Panel_Params } from './controller'
import { checkIp } from '@utils/is'

import { common, routes, ipc } from '@api/http'
import { openPanelWindow } from '@utils/panelWindow'

const router = useRouter()
const Message = useMessage() // 消息提示

const useStore = useSettingStore()
const { mainHeight, panelList } = storeToRefs(useStore)

const {
	isShowIP,
	showGroupCount,
	groupList,
	groupManageVisible,
	currentGroupID,
	addPanelVisible,
	isEdit,
	panelParams,
} = storeToRefs(usePanelBase())

const isActive = ref(false)
const searchServic = ref('')
const searchKeyword = computed(() => searchServic.value.trim())
const firstLoad = ref(true)
const allPanelList = ref([]) as any
const loadProgress = ref({ total: 0, completed: 0, running: 0, queued: 0, failed: 0, mode: 'foreground' })
const loadProgressTooltip = computed(() => {
	if (loadProgress.value.mode !== 'background') return pub.lang('面板检测进度；异常表示本轮检测未成功')
	const { completed, total, running, queued, failed } = loadProgress.value
	const scope = searchKeyword.value ? pub.lang('后台刷新搜索结果') : pub.lang('后台刷新当前分组')
	return `${scope} · ${pub.lang('已检测')} ${completed}/${total} · ${pub.lang('进行中')} ${running} · ${pub.lang('排队')} ${queued} · ${pub.lang('异常')} ${failed}`
})
let panelLoadCycle = ''
type SortMode = 'default' | 'latest' | 'earliest'
const sortMode = ref<SortMode>('default')
const sortOptions = [
	{ label: pub.lang('默认排序'), value: 'default' },
	{ label: pub.lang('最新添加'), value: 'latest' },
	{ label: pub.lang('最早添加'), value: 'earliest' },
]
const groupSegmentRef = ref<HTMLElement | null>(null)
const sortSegmentRef = ref<HTMLElement | null>(null)
const panelContentRef = ref<HTMLElement | null>(null)
const groupIndicatorStyle = ref<Record<string, string>>({ opacity: '0', width: '0px' })
const sortIndicatorStyle = ref<Record<string, string>>({ opacity: '0', width: '0px' })
let sortAnimations: Animation[] = []
let sortSwitchToken = 0
let dragAnimations: Animation[] = []

const updateSegmentIndicator = async (
	segmentRef: typeof groupSegmentRef,
	indicatorStyle: typeof groupIndicatorStyle
) => {
	await nextTick()
	const group = segmentRef.value?.querySelector<HTMLElement>('.panel-segmented__group')
	const activeItem = group?.querySelector<HTMLElement>('.el-radio-button.is-active')
	if (!activeItem) {
		indicatorStyle.value = { opacity: '0', width: '0px' }
		return
	}
	indicatorStyle.value = {
		opacity: '1',
		width: `${activeItem.offsetWidth}px`,
		transform: `translate3d(${activeItem.offsetLeft}px, 0, 0)`,
	}
}

watch(
	[currentGroupID, groupList, showGroupCount],
	() => updateSegmentIndicator(groupSegmentRef, groupIndicatorStyle),
	{ flush: 'post' }
)
watch(sortMode, () => updateSegmentIndicator(sortSegmentRef, sortIndicatorStyle), { flush: 'post' })
const draggedPanelID = ref<number | null>(null)
const reconnectingPanelIDs = ref<Set<number>>(new Set())
let dragOrderChanged = false
let dragMoveFrame: number | null = null
let pendingDragMove: {
	targetID: number
	clientX: number
	clientY: number
	targetElement: HTMLElement
} | null = null
let lastPanelMove = { from: -1, to: -1, time: 0 }

const authType = [
	{ name: pub.lang('免费版'), bg: 'bg-[#e7e7e7]', text: 'text-[#909399]' },
	{ name: pub.lang('专业版'), bg: 'bg-[#fbe239]', text: 'text-[#b68115]' },
	{ name: pub.lang('企业版'), bg: 'bg-[#474745]', text: 'text-[#d1ad68]' },
	{ name: pub.lang('获取中'), bg: 'bg-[#e7e7e7]', text: 'text-[#909399]' },
]
const diskTitle = computed(() => (item: any) => {
	return `[${item.path}] ${item.size[1]} / ${item.size[0]} (${item.size[3]})`
})
const diskProgress = (item: any, path: string) => {
	if (item.isError || typeof item.panelInfo.disk === 'undefined') return 0
	let diskSize = item.panelInfo.disk.find((items: any) => items.path === path)
	if (typeof diskSize === 'undefined') return 0
	return Number(diskSize.size[3].replace('%', ''))
}

const getDeviceStatusText = (item: any) => {
	if (isReconnecting(item.panel_id)) return pub.lang('重连中')
	if (item.device_status === 'online') {
		return item.panelInfo.isError ? pub.lang('设备在线 / 面板异常') : pub.lang('在线')
	}
	if (item.device_status === 'offline') return pub.lang('设备不可达')
	return item.panelInfo.isError ? pub.lang('连接异常') : pub.lang('检测中')
}
const getDeviceStatusClass = (item: any) => {
	if (isReconnecting(item.panel_id)) return 'checking'
	if (item.device_status === 'online' && item.panelInfo.isError) return 'warning'
	if (item.device_status === 'online') return 'online'
	if (item.device_status === 'offline' || item.panelInfo.isError) return 'offline'
	if (!item.device_status || item.device_status === 'unknown') return 'checking'
	return 'unknown'
}

const isShow = computed(() => {
	let status = true
	if (allPanelList.value.length > 0 || searchKeyword.value) {
		status = true
	} else if (allPanelList.value.length === 0 && currentGroupID.value === -1 && isRquest.value) {
		status = false
	}
	return status
})

const canDragSort = computed(
	() => sortMode.value === 'default' && !searchKeyword.value && isRquest.value
)
const dragHandleTitle = computed(() => {
	if (sortMode.value !== 'default') return pub.lang('切换到默认排序后可拖动')
	if (searchKeyword.value) return pub.lang('清空搜索后可拖动')
	return pub.lang('拖动排序')
})

const showListArray = computed(() => {
	let list = allPanelList.value
	const keyword = searchKeyword.value.toLowerCase()
	if (keyword) {
		list = list.filter((item: any) =>
			item.title?.toLowerCase().includes(keyword) || item.url?.toLowerCase().includes(keyword)
		)
	} else if (currentGroupID.value !== -1) {
		// 清空搜索时立即隐藏其他分组的卡片，等待当前分组列表返回。
		list = list.filter((item: any) => item.group_id === currentGroupID.value)
	}
	if (sortMode.value === 'latest') {
		return [...list].sort((a: any, b: any) => Number(b.addtime) - Number(a.addtime))
	}
	if (sortMode.value === 'earliest') {
		return [...list].sort((a: any, b: any) => Number(a.addtime) - Number(b.addtime))
	}
	return list
})
const panelByID = computed(
	() => new Map<number, any>(allPanelList.value.map((item: any) => [item.panel_id, item]))
)

const clearSortAnimations = () => {
	sortAnimations.forEach(animation => animation.cancel())
	sortAnimations = []
}

const createSortedCardAnimations = () => {
	const container = panelContentRef.value
	if (!container) return []

	const containerRect = container.getBoundingClientRect()
	const animations: Animation[] = []
	const rows: HTMLElement[][] = []
	let lastRowTop: number | null = null

	container.querySelectorAll<HTMLElement>('.panel-card-group > .panel-card-col').forEach(card => {
		const rect = card.getBoundingClientRect()
		if (
			rect.bottom <= containerRect.top ||
			rect.top >= containerRect.bottom ||
			rect.right <= containerRect.left ||
			rect.left >= containerRect.right
		) {
			return
		}
		if (lastRowTop === null || Math.abs(rect.top - lastRowTop) > 2) {
			rows.push([])
			lastRowTop = rect.top
		}
		rows[rows.length - 1].push(card)
	})

	let rowStartDelay = 0
	rows.forEach(row => {
		row.forEach((card, columnIndex) => {
			animations.push(
				card.animate(
					[
						{ opacity: 0, transform: 'translate3d(0, 6px, 0)' },
						{ opacity: 1, transform: 'translate3d(0, 0, 0)' },
					],
					{
						duration: 180,
						delay: rowStartDelay + columnIndex * 28,
						easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
						fill: 'both',
					}
				)
			)
		})
		rowStartDelay += Math.max(0, row.length - 1) * 28 + 60
	})

	return animations
}

const changeSortMode = async (value: unknown) => {
	if (value !== 'default' && value !== 'latest' && value !== 'earliest') return
	if (value === sortMode.value) return

	const token = ++sortSwitchToken
	clearSortAnimations()

	const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
	const cardList = panelContentRef.value?.querySelector<HTMLElement>('.cardList')
	if (!cardList || typeof cardList.animate !== 'function' || reduceMotion) {
		sortMode.value = value
		return
	}

	const hideAnimation = cardList.animate([{ opacity: 1 }, { opacity: 0 }], {
		duration: 70,
		easing: 'ease-out',
		fill: 'forwards',
	})
	sortAnimations = [hideAnimation]
	try {
		await hideAnimation.finished
	} catch {
		return
	}
	if (token !== sortSwitchToken) return

	sortMode.value = value
	await nextTick()
	if (token !== sortSwitchToken) return

	const enterAnimations = createSortedCardAnimations()
	hideAnimation.cancel()
	sortAnimations = enterAnimations
	await Promise.allSettled(sortAnimations.map(animation => animation.finished))
	if (token === sortSwitchToken) {
		clearSortAnimations()
	}
}

const getVisiblePanelRects = () => {
	const container = panelContentRef.value
	const positions = new Map<string, DOMRect>()
	if (!container) return positions

	const containerRect = container.getBoundingClientRect()
	container.querySelectorAll<HTMLElement>('.panel-card-group > .panel-card-col').forEach(card => {
		const rect = card.getBoundingClientRect()
		if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) {
			positions.set(card.dataset.panelId || '', rect)
		}
	})
	return positions
}

const animatePanelDrag = async (previousPositions: Map<string, DOMRect>) => {
	await nextTick()
	dragAnimations.forEach(animation => animation.cancel())
	dragAnimations = []
	panelContentRef.value
		?.querySelectorAll<HTMLElement>('.panel-card-group > .panel-card-col')
		.forEach(card => {
			const previousRect = previousPositions.get(card.dataset.panelId || '')
			if (!previousRect) return
			const currentRect = card.getBoundingClientRect()
			const offsetX = previousRect.left - currentRect.left
			const offsetY = previousRect.top - currentRect.top
			if (!offsetX && !offsetY) return
			dragAnimations.push(
				card.animate(
					[
						{ transform: `translate3d(${offsetX}px, ${offsetY}px, 0)` },
						{ transform: 'translate3d(0, 0, 0)' },
					],
					{ duration: 160, easing: 'cubic-bezier(0.2, 0, 0, 1)' }
				)
			)
		})
}

const startPanelDrag = (index: number, event: DragEvent) => {
	if (!canDragSort.value) {
		event.preventDefault()
		return
	}
	draggedPanelID.value = showListArray.value[index].panel_id
	dragOrderChanged = false
	if (event.dataTransfer) {
		event.dataTransfer.effectAllowed = 'move'
		event.dataTransfer.setData('text/plain', String(draggedPanelID.value))
		const handle = event.currentTarget as HTMLElement
		const card = handle.closest('.panel-card-col') as HTMLElement | null
		if (card) {
			const rect = card.getBoundingClientRect()
			event.dataTransfer.setDragImage(
				card,
				Math.max(0, event.clientX - rect.left),
				Math.max(0, event.clientY - rect.top)
			)
		}
	}
}

const queuePanelMove = (targetID: number, event: DragEvent) => {
	if (!canDragSort.value || draggedPanelID.value === null) return
	pendingDragMove = {
		targetID,
		clientX: event.clientX,
		clientY: event.clientY,
		targetElement: event.currentTarget as HTMLElement,
	}
	if (dragMoveFrame !== null) return
	dragMoveFrame = requestAnimationFrame(() => {
		const move = pendingDragMove
		dragMoveFrame = null
		pendingDragMove = null
		if (move) movePanel(move)
	})
}

const movePanel = ({ targetID, clientX, clientY, targetElement }: NonNullable<typeof pendingDragMove>) => {
	if (!canDragSort.value || draggedPanelID.value === null || targetID === draggedPanelID.value) return
	const currentIndex = allPanelList.value.findIndex(
		(item: any) => item.panel_id === draggedPanelID.value
	)
	const targetIndex = allPanelList.value.findIndex((item: any) => item.panel_id === targetID)
	if (currentIndex < 0 || targetIndex < 0 || currentIndex === targetIndex) return

	const now = performance.now()
	if (
		now - lastPanelMove.time < 180 &&
		currentIndex === lastPanelMove.to &&
		targetIndex === lastPanelMove.from
	) {
		return
	}

	const targetRect = targetElement.getBoundingClientRect()
	const draggedElement = document.querySelector('.panel-card-col--dragging') as HTMLElement | null
	const draggedRect = draggedElement?.getBoundingClientRect()
	const isSameRow = draggedRect
		? Math.abs(targetRect.top - draggedRect.top) < Math.min(targetRect.height, draggedRect.height) / 2
		: true
	const pointerPosition = isSameRow ? clientX : clientY
	const targetMiddle = isSameRow
		? targetRect.left + targetRect.width / 2
		: targetRect.top + targetRect.height / 2
	const isMovingForward = currentIndex < targetIndex

	if ((isMovingForward && pointerPosition < targetMiddle) || (!isMovingForward && pointerPosition > targetMiddle)) {
		return
	}

	const previousPositions = getVisiblePanelRects()
	const [draggedPanel] = allPanelList.value.splice(currentIndex, 1)
	allPanelList.value.splice(targetIndex, 0, draggedPanel)
	void animatePanelDrag(previousPositions)
	dragOrderChanged = true
	lastPanelMove = { from: currentIndex, to: targetIndex, time: now }
}

const finishPanelDrag = () => {
	const finalMove = pendingDragMove
	if (dragMoveFrame !== null) {
		cancelAnimationFrame(dragMoveFrame)
		dragMoveFrame = null
	}
	pendingDragMove = null
	if (finalMove) movePanel(finalMove)
	if (dragOrderChanged) {
		set_panel_sort(allPanelList.value.map((item: any) => item.panel_id))
	}
	dragOrderChanged = false
	lastPanelMove = { from: -1, to: -1, time: 0 }
	draggedPanelID.value = null
}

// 获取链接
const getUrlLink = (url: string) => {
	if (!url) return ''
	// 过滤https/ http,返回剩余部分
	const reg = /(http|https):\/\/([\w.]+\/?)\S*/
	return url.replace(reg, '$2')
}
const copyPanelAddress = (url: string) => {
	copyText({ value: getUrlLink(url), success: pub.lang('IP复制成功') })
}
const isReconnecting = (panelID: number) => reconnectingPanelIDs.value.has(panelID)
const reconnectPanel = async (item: any) => {
	if (isReconnecting(item.panel_id)) return
	reconnectingPanelIDs.value = new Set([...reconnectingPanelIDs.value, item.panel_id])
	try {
		if (item.is_demo) {
			await new Promise(resolve => setTimeout(resolve, 1200))
			const demoSuccess = createDemoPanels(1)[0]
			item.device_status = demoSuccess.device_status
			item.panel_status = demoSuccess.panel_status
			item.is_open = demoSuccess.is_open
			item.panelInfo = demoSuccess.panelInfo
			Message.success(pub.lang('演示：面板已重新连接，刷新列表后可再次体验'))
			return
		}
		const result: any = await common.sendAsync({
			route: routes.panel.reconnect.path,
			data: { panel_id: item.panel_id },
			timeout: 30000,
		})
		if (result.protocol_changed) {
			item.url = result.protocol_changed.url
			if (result.protocol_changed.protocol === 'http') Message.warn(result.protocol_changed.msg)
			else Message.success(result.protocol_changed.msg)
		}
		applyPanelUpdate(result)
		if (result.status === 0 && !result.data?.msg) {
			Message.success(pub.lang('面板已重新连接'))
		} else {
			Message.error(result.data?.msg || result.msg || pub.lang('重连失败，请检查面板配置和网络状态'))
		}
	} catch (error: any) {
		Message.error(error?.message === '请求超时' ? pub.lang('重连超时，请稍后再试') : pub.lang('重连失败'))
	} finally {
		const nextIDs = new Set(reconnectingPanelIDs.value)
		nextIDs.delete(item.panel_id)
		reconnectingPanelIDs.value = nextIDs
	}
}
// 设置磁盘路径
const onChangeDiskPath = (val: any, item: any) => {
	if (item.is_demo) return
	record_disk({ panel_id: item.panel_id, disk_path: val })
}

// 添加面板
const panelSshRef = ref()
const openPanelSsh = (panelId: number) => panelSshRef.value?.open(panelId)
const launchPanelTerminal = async (data: any) => {
	const store = useXtermBase()
	store.queueLaunch(data)
	try {
		const failure = await router.push('/xterm')
		if (failure || router.currentRoute.value.path !== '/xterm') throw new Error('终端页面未打开')
	} catch {
		store.consumeLaunch()
		common.send(routes.panel.ssh_cancel.path, { ticket: data.ticket })
		Message.error(pub.lang('终端页面打开失败，请重新连接'))
	}
}

const addPanel = () => {
	isEdit.value = false
	addPanelVisible.value = true
}

// 编辑面板
const editPanelInfo = (item: Panel_Params) => {
	panelParams.value = Object.assign({},{
		title: item.title,
		panel_id: item.panel_id,
		auth_type: item.auth_type,
		url: item.url,
		group_id: item.group_id,
		proxy_id: item.proxy_id || -1,
		api_token:''
	},{
		token: item.auth_type !== 1 ? item.api_token : '',
	})
	isEdit.value = true
	addPanelVisible.value = true
}
// 打开面板
const openPanelView = (item: any, ev?: any) => {
	if (item.is_demo) return
	if (ev) {
		const targetName = ev.target.localName
		const isButtonOrIcon = targetName === 'button' || targetName === 'path' || targetName === 'svg'

		if (!item.is_open || item.panelInfo.isError) {
			if (!isButtonOrIcon) {
				if (item.panelInfo.isError) {
					Message.error(pub.lang('无法连接到面板，请检查网络或服务状态'))
				}
			}
			return
		}

		if (isButtonOrIcon) {
			return
		}
	}
	const existingPanel = panelList.value.find(panel => String(panel.id) === String(item.panel_id))
	router.push({
		name: 'details',
		params: { id: item.panel_id, key: existingPanel?.key || String(Date.now()) },
	})
}
const openPanelContextMenu = (item: any) => {
	if (item.is_demo || !item.is_open || item.panelInfo.isError) return
	ipc.send('panel-card-menu', item.panel_id)
}
const openPanelInNewWindow = (_event: any, id: number) => {
	openPanelWindow(id).catch((error: any) => Message.error(error?.message || '独立窗口打开失败'))
}
// 删除面板
const removingPanelIds = new Set<number>()
const removePanel = async (item: any) => {
	if (removingPanelIds.has(item.panel_id)) return
	const removeSsh = ref(false)
	const supportsSsh = [2, 3].includes(Number(item.auth_type))
	const content = h({ setup: () => () => h('div', [
		h('p', pub.lang('是否将【{}】从列表中删除?', item.title)),
		...(supportsSsh ? [
			h(ElCheckbox, { modelValue: removeSsh.value, 'onUpdate:modelValue': (value: boolean) => { removeSsh.value = value } }, () => '同时撤销服务器 SSH 公钥并清理本机配置'),
			h('p', { style: 'margin-top: 8px; color: #888; line-height: 1.5' }, '不勾选时保留 SSH 授权，并将密钥保存至终端列表；已有同地址和端口的同账号记录会更新。相同地址和账号会共用密钥，撤销可能影响其他面板。'),
		] : []),
	]) })
	try { await ElMessageBox.confirm(content, pub.lang('删除面板'), { confirmButtonText: pub.lang('确认'), cancelButtonText: pub.lang('取消'), type: 'warning' }) } catch { return }
	removingPanelIds.add(item.panel_id)
	try {
		const res: any = await common.sendAsync({ route: routes.panel.remove.path, data: { panel_id: item.panel_id, delete_ssh_auth: removeSsh.value }, timeout: 180000 })
		Message.request(res)
		if (res.status) await getPanelList()
	} catch (error: any) { Message.error(error?.message || pub.lang('删除失败')) }
	finally { removingPanelIds.delete(item.panel_id) }
}
const isRquest = ref(false)
const createDemoPanels = (count: number) => {
	const now = Math.floor(Date.now() / 1000)
	const areas = ['华东', '华南', '华北', '西南']

	return Array.from({ length: count }, (_, index) => {
		const sequence = index + 1
		const hasError = sequence % 17 === 0
		const cpuPercent = 8 + ((sequence * 13) % 83)
		const memoryTotal = 8192 + (sequence % 3) * 8192
		const memoryUsed = Math.round(memoryTotal * (0.22 + ((sequence * 7) % 55) / 100))
		const diskPercent = 18 + ((sequence * 11) % 73)
		const diskTotal = 200 + (sequence % 5) * 100
		const diskUsed = Math.round((diskTotal * diskPercent) / 100)
		const ageIndex = (index * 37) % count

		return {
			panel_id: -sequence,
			group_id: 0,
			title: `[演示] ${areas[index % areas.length]}节点 ${String(sequence).padStart(3, '0')}`,
			url: `http://demo-${String(sequence).padStart(3, '0')}.local:8888`,
			auth_type: 1,
			addtime: now - ageIndex * 3600,
			status: hasError ? 1 : 0,
			ov: index % 3,
			proxy_id: 0,
			common_use: 0,
			sort: count - index,
			area: areas[index % areas.length],
			current_disk: '/',
			device_status: hasError ? 'offline' : sequence % 11 === 0 ? 'unknown' : 'online',
			panel_status: hasError ? 'error' : 'online',
			is_open: !hasError,
			is_demo: true,
			panelInfo: hasError
				? {
					load: { one: 0, five: 0, fifteen: 0 },
					cpu: [0, 0, 0, 0, 0, 0],
					mem: { memRealUsed: 0, memTotal: 0 },
					up: 0,
					down: 0,
					disk: [],
					isError: true,
					errorMsg: pub.lang('演示设备暂时不可达'),
				}
				: {
					load: {
						one: cpuPercent / 20,
						five: cpuPercent / 24,
						fifteen: cpuPercent / 28,
					},
					cpu: [cpuPercent, 2 + (sequence % 8), 0, 0, 0, 0],
					mem: { memRealUsed: memoryUsed, memTotal: memoryTotal },
					up: 1024 * 1024 * (1 + (sequence % 8)),
					down: 1024 * 1024 * (5 + (sequence % 20)),
					disk: [
						{
							path: '/',
							size: [`${diskTotal} GB`, `${diskUsed} GB`, '', `${diskPercent}%`],
						},
					],
					isError: false,
					errorMsg: '',
				},
		}
	})
}

let panelListRequestVersion = 0
let searchTimer: ReturnType<typeof setTimeout> | undefined
watch(searchKeyword, keyword => {
	clearTimeout(searchTimer)
	if (keyword) searchTimer = setTimeout(() => getPanelList(), 200)
	else getPanelList()
})

const getPanelList = async (Gid?: number) => {
	clearTimeout(searchTimer)
	const requestVersion = ++panelListRequestVersion
	const search = searchKeyword.value
	panelLoadCycle = ''
	loadProgress.value = { total: 0, completed: 0, running: 0, queued: 0, failed: 0, mode: 'foreground' }
	isRquest.value = false
	try {
		if (Gid === currentGroupID.value) currentGroupID.value = -1 //当前分组被删除恢复至全部
		const res: any = await common.sendAsync({
			route: routes.panel.list.path,
			data: { limit: 9999, group_id: search ? -1 : currentGroupID.value, search },
		})
		if (requestVersion !== panelListRequestVersion || search !== searchKeyword.value) return
		if (!res.data.groups.some((group: any) => group.group_id === currentGroupID.value)) currentGroupID.value = -1
		const demoPanelRows = import.meta.env.DEV
			? res.data.data.filter((item: any) => item.title?.startsWith('[演示]'))
			: []
		const demoPanelIndex = new Map(
			demoPanelRows.map((item: any, index: number) => [item.panel_id, index])
		)
		const demoPanelPresets = createDemoPanels(demoPanelRows.length)
		const nextPanelList = res.data.data.map((item: any) => {
			const demoIndex = demoPanelIndex.get(item.panel_id)
			if (typeof demoIndex === 'number') {
				return {
					...demoPanelPresets[demoIndex],
					panel_id: item.panel_id,
					group_id: item.group_id,
					title: item.title,
					url: item.url,
					addtime: item.addtime,
					sort: item.sort,
				}
			}
			const existingPanel = panelByID.value.get(item.panel_id)
			// Initialize with default panelInfo structure
			let defaultPanelInfo = {
				load: { one: 0, five: 0, fifteen: 0 },
				cpu: [0, 0, 0, 0, 0, 0],
				mem: { memRealUsed: 0, memTotal: 0 },
				up: 0,
				down: 0,
				isError: false,
				errorMsg: '',
			};
			item.device_status = existingPanel?.device_status || 'unknown'
			item.panel_status = existingPanel?.panel_status || 'unknown'

			// If status is 1, it means connection error, so set isError to true and add error message
			if (item.status === 1) {
				item.panelInfo = { ...defaultPanelInfo, isError: true, errorMsg: pub.lang('连接失败：') };
			} else {
				// Try to preserve existing live panelInfo if available and not in an error state
				if (existingPanel && !existingPanel.panelInfo.isError) {
					item.panelInfo = existingPanel.panelInfo;
				} else {
					// Otherwise, initialize with default values
					item.panelInfo = defaultPanelInfo;
				}
			}

			item.ov = cutAuthStatus(item.ov)
			return item
		})
		allPanelList.value = nextPanelList
		groupList.value = res.data.groups
		panelLoadCycle = `${Date.now()}-${requestVersion}`
		common.send(routes.panel.start_load.path, {
			any_channel: 'panel_loads_recv',
			cycle: panelLoadCycle,
			panel_ids: showListArray.value.filter((item: any) => !item.is_demo).map((item: any) => item.panel_id),
		}, () => {})
		if (firstLoad.value) {
			firstLoad.value = false
		}
	} finally {
		if (requestVersion === panelListRequestVersion) isRquest.value = true
	}
}
// 授权状态异常处理
const cutAuthStatus = (val: any) => {
	// 数字类型
	if (typeof val === 'number') {
		if (val === -1) return 3
		return val
	} else {
		if(val === null) getPanelList()  //检测到存在null，刷新当前列表
		return 3
	}
}
// 切换分组
const switchGroup = (val: any) => {
	currentGroupID.value = val?.target?._value ?? val
	getPanelList()
}
// 负载状态
const updateBuffer = new Map(); // 同一面板只保留最新结果
let updateFrame: number | null = null
const BATCH_SIZE = 10; // 每次处理的面板数量

const applyPanelUpdate = (bufferedResult: any) => {
	const item = panelByID.value.get(bufferedResult.panel_id)
	if (!item || item.is_demo || !bufferedResult.data) return
	item.device_status = bufferedResult.device_status || item.device_status || 'unknown'
	item.panel_status = bufferedResult.panel_status || item.panel_status || 'unknown'
	item.panelInfo = bufferedResult.data.msg
		? Object.assign({}, { isError: true, errorMsg: bufferedResult.data.msg })
		: bufferedResult.data
	if (typeof bufferedResult.is_open === 'boolean') item.is_open = bufferedResult.is_open
	if (item.current_disk === '' && typeof bufferedResult.data.msg === 'undefined') {
		item.current_disk = bufferedResult.data.disk[0].path
	}
	if (bufferedResult.ov === -1 && typeof bufferedResult.data.msg === 'undefined') {
		item.ov = 0
	} else if (typeof bufferedResult.ov !== 'undefined') {
		item.ov = cutAuthStatus(bufferedResult.ov)
	}
	const urlMatch = item.url.match(/\/\/(.*?):/)
	if (urlMatch && urlMatch[1] && item.title === urlMatch[1] && typeof item.panelInfo.isError === 'undefined') {
		item.title = bufferedResult.data.title
	}
	if (item.ov > 0) item.is_open = true
}

const processUpdatesInBatches = () => {
	updateFrame = null
	let processed = 0
	for (const [id, result] of updateBuffer) {
		updateBuffer.delete(id)
		applyPanelUpdate(result)
		if (++processed >= BATCH_SIZE) break
	}
	if (updateBuffer.size) updateFrame = requestAnimationFrame(processUpdatesInBatches)
};

const loadStatusSync = () => {
	const any_channel = 'panel_loads_recv'
	ipc.on(any_channel, (event: any, result: any) => {
		if (result.protocol_changed) {
			const changedPanel = panelByID.value.get(result.panel_id)
			if (changedPanel?.is_demo) return
			if (changedPanel) changedPanel.url = result.protocol_changed.url
			if (result.protocol_changed.protocol === 'http') {
				Message.warn(result.protocol_changed.msg)
			} else {
				Message.success(result.protocol_changed.msg)
			}
		}
		updateBuffer.set(result.panel_id, result);
		if (updateFrame === null) updateFrame = requestAnimationFrame(processUpdatesInBatches)
	});
}
const onPanelLoadProgress = (_event: any, result: any) => {
	if (panelLoadCycle && result.cycle === panelLoadCycle) loadProgress.value = result
}
/**
 * @description 生成负载加载参数
 * @param  load 负载数据
 * @returns void
 */
const createLoadInfo = (load: any) => {
	const { one, five, fifteen } = load
	return `${one.toFixed(2)} / ${five.toFixed(2)} / ${fifteen.toFixed(2)}`
}

/**
 * @description 生成内存参数
 * @returns void
 */
const createMemoryInfo = (memory: any) => {
	const { memRealUsed, memTotal } = memory
	if (memTotal === 0) return 0
	return Math.round((memRealUsed / memTotal) * 1000) / 10
}

// 导出面板
const exportPanel = () => {
	common.send(routes.panel.export.path, {}, (res: any) => {
		Message.request(res)
	})
}
// 导入面板
const importPanel = () => {
	common.send(routes.panel.import.path, {}, (res: any) => {
		Message.request(res)
		if (res.status) {
			getPanelList()
		}
	})
}

// 初始化
onMounted(() => {
	ipc.on('panel-card-new-window', openPanelInNewWindow)
	ipc.on('panel_load_progress', onPanelLoadProgress)
	// 监听请求负载状态
	loadStatusSync()
	getPanelList()
	updateSegmentIndicator(groupSegmentRef, groupIndicatorStyle)
	updateSegmentIndicator(sortSegmentRef, sortIndicatorStyle)
})
onUnmounted(() => {
	clearTimeout(searchTimer)
	panelListRequestVersion++
	if (updateFrame !== null) cancelAnimationFrame(updateFrame)
	updateBuffer.clear()
	ipc.removeListener('panel-card-new-window', openPanelInNewWindow)
	ipc.removeListener('panel_load_progress', onPanelLoadProgress)
	sortSwitchToken += 1
	clearSortAnimations()
	dragAnimations.forEach(animation => animation.cancel())
	dragAnimations = []
	// 关闭负载状态
	common.send(routes.panel.stop_load.path, {}, (result: any) => {})
	// 关闭事件
	ipc.removeAllListeners('panel_loads_recv')
})
</script>
<style lang="scss" scoped>
:deep(.el-card) {
	cursor: pointer;
	border-radius: 10px;
	.el-card__header {
		background-color: #fcfcfd;
		// font-weight: 500;
		color: #000;
		border-top-left-radius: 10px;
		border-top-right-radius: 10px;
	}
	.el-card__body {
		padding: 0.5rem 1.2rem 1.2rem;
		.rows {
			line-height: 2;
		}
	}
}
:deep(.el-progress.is-success) {
	.el-progress-bar__inner {
		background-color: #20a53a !important;
	}
}
.welcome {
	text-align: center;
	color: #bdbdbd;
}
.panel__header {
	min-width: 0;
	gap: 2.4rem;
	flex-wrap: wrap;
}
.panel-primary-actions {
	min-width: 0;
	flex-wrap: wrap;
	row-gap: 0.6rem;

	.panel-brand {
		margin-right: 1.6rem;
		padding-right: 1.6rem;
		border-right: 1px solid var(--el-border-color-lighter);
	}

	.panel-brand__logo {
		width: 3rem;
		height: 3rem;
		border-radius: 22%;
		margin-right: 0.9rem;
		object-fit: contain;
	}

	.panel-brand__content {
		display: flex;
		flex-direction: column;
		line-height: 1.2;
	}

	.panel-brand__name {
		color: var(--el-text-color-primary);
		font-size: 1.4rem;
		font-weight: 600;
		white-space: nowrap;
	}

	.panel-brand__site {
		display: inline-flex;
		align-items: center;
		width: fit-content;
		margin-top: 0.3rem;
		color: var(--el-text-color-secondary);
		font-size: 1.1rem;
		text-decoration: none;

		.el-icon {
			margin-left: 0.3rem;
		}

		&:hover {
			color: var(--el-color-primary);
		}
	}

	.panel-secondary-action {
		color: var(--el-text-color-regular);

		&:hover {
			color: var(--el-color-primary);
			background-color: var(--el-color-primary-light-9);
		}
	}
}
.panel-load-progress {
	width: 25rem;
	max-width: 100%;
	margin-left: 2rem;
	color: var(--el-text-color-secondary);
	font-size: 1.1rem;
	font-variant-numeric: tabular-nums;
}
.panel-load-progress__text {
	display: flex;
	justify-content: space-between;
	gap: 0.7rem;
	white-space: nowrap;
	strong { color: var(--el-text-color-regular); font-weight: 600; }
}
.panel-load-progress__failed { color: var(--el-color-danger); }
.panel-load-progress__track {
	height: 0.4rem;
	margin-top: 0.6rem;
	overflow: hidden;
	border-radius: 1rem;
	background: var(--el-fill-color-light);
}
.panel-load-progress__fill {
	height: 100%;
	border-radius: inherit;
	background: #20a53a;
	transition: width 0.2s ease;
}
.panel-load-progress--background {
	display: flex;
	align-items: center;
	width: 12rem;
	min-height: 2.4rem;
	opacity: 0.55;
	.panel-load-progress__track { width: 100%; margin-top: 0; }
}
.panel-toolbar {
	max-width: 100%;
	gap: 0.4rem;
}
.panel-control {
	min-width: 0;
	gap: 0.8rem;
}
.panel-control__label {
	color: var(--el-text-color-primary);
	font-size: 1.3rem;
	font-weight: 600;
	white-space: nowrap;
}
.panel-segmented {
	box-sizing: border-box;
	height: 3.4rem;
	min-width: 0;
	flex-shrink: 0;
	padding: 0.3rem;
	border: 1px solid var(--el-border-color);
	border-radius: 999px;
	background-color: transparent;

	.panel-segmented__group {
		position: relative;
		display: flex;
		height: 2.6rem;
		min-width: 0;
		flex-wrap: nowrap;
		padding: 0;
		border: 0;
		border-radius: 999px;
		background-color: transparent;
		gap: 0.2rem;
	}

	.panel-segmented__indicator {
		position: absolute;
		top: 0;
		left: 0;
		z-index: 0;
		height: 2.6rem;
		border-radius: 999px;
		background-color: #20a43a;
		box-shadow: 0 2px 5px rgba(14, 102, 32, 0.28);
		pointer-events: none;
		transition: transform 0.22s cubic-bezier(0.4, 0, 0.2, 1),
			width 0.18s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.12s ease;
	}

	:deep(.el-radio-button) {
		z-index: 1;
		flex: 0 0 auto;
	}

	:deep(.el-radio-button__inner) {
		height: 2.6rem;
		padding: 0 1.1rem;
		border: 0 !important;
		outline: 0 !important;
		border-radius: 999px !important;
		color: var(--el-text-color-regular);
		line-height: 2.6rem;
		background-color: transparent;
		box-shadow: none !important;
		transition: color 0.15s ease;
	}

	:deep(.el-radio-button__inner:hover) {
		color: #20a43a;
		background-color: transparent;
	}

	:deep(.el-radio-button.is-active .el-radio-button__inner) {
		color: #ffffff !important;
		font-weight: 600;
		background-color: transparent !important;
		box-shadow: none !important;
	}

	.panel-segmented__count {
		margin-left: 0.4rem;
		font-size: 1.1rem;
		font-variant-numeric: tabular-nums;
		opacity: 0.58;
	}

	:deep(.el-radio-button.is-active) .panel-segmented__count {
		opacity: 0.86;
	}
}
.panel-group-segmented {
	max-width: 42rem;

	.panel-segmented__group {
		overflow-x: auto;
		overflow-y: hidden;
		scrollbar-width: none;

		&::-webkit-scrollbar {
			display: none;
		}
	}
}
.panel-group-select {
	display: none;
	min-width: 0;
	align-items: center;
	flex: 1;
	gap: 0.4rem;

	:deep(.el-select) {
		min-width: 0;
		flex: 1;
	}
}
.panel-segmented__tool {
	width: 2.6rem;
	height: 2.6rem;
	margin-left: 0.2rem;
	padding: 0;
	border: 0;
	border-radius: 50%;
	color: var(--el-text-color-regular);

	&:hover {
		color: #20a43a;
		background-color: var(--el-bg-color);
	}
}
.panel-utility-actions {
	display: flex;
	align-items: center;
	flex: 0 0 auto;
	gap: 0.4rem;
}
.panel-utility-divider {
	margin: 0 0.4rem;
}
.panel-tool-icon {
	width: 3.2rem;
	height: 3.2rem;
	padding: 0;
	color: var(--el-text-color-secondary);

	&:hover {
		color: var(--el-color-primary);
		background-color: var(--el-color-primary-light-9);
	}
}
.panel-search {
	width: clamp(16rem, 18vw, 28rem);
	min-width: 0;
	flex: 0 1 auto;
	background-color: #f2f2f2;
	border-radius: 8px;
	display: flex;
	align-items: center;
	padding-left: 1rem;
	:deep(.el-input) {
		width: 100%;
		min-width: 0;
		height: 3.8rem;
		.el-input__wrapper {
			background-color: #f2f2f2;
			padding-left: 0;
			padding-right: 0;
			box-shadow: 0 0 0 0px var(--el-input-border-color, var(--el-border-color)) inset;
			input {
				font-size: 1.6rem;
				&::placeholder {
					color: #000;
					font-weight: 500;
				}
			}
		}
	}
	&--active {
		background-color: white;
		box-shadow:
			rgba(65, 69, 73, 0.3) 0 1px 1px 0,
			rgba(65, 69, 73, 0.15) 0 1px 3px 1px;
		:deep(.el-input) {
			.el-input__wrapper {
				background-color: white;
			}
		}
	}
}
@media (max-width: 1500px) {
	.panel__header {
		align-items: flex-start;
		flex-direction: column;
		gap: 1.4rem;
	}

	.panel-primary-actions,
	.panel-toolbar {
		width: 100%;
	}
	.panel-load-progress { margin-left: auto; }

	.panel-toolbar {
		justify-content: flex-start;
		flex-wrap: wrap;
		gap: 0.8rem;
	}

	.panel-search {
		margin-left: auto;
	}
}
@media (max-width: 1280px) {
	.panel {
		padding-right: 2rem;
		padding-left: 2rem;
	}

	.panel-brand__site {
		display: none !important;
	}

	.panel-group-segmented,
	.panel-toolbar-divider {
		display: none;
	}

	.panel-control--group {
		flex: 1 1 20rem;
	}

	.panel-group-select {
		display: flex;
		max-width: 28rem;
	}

	.panel-search {
		max-width: 100%;
		flex: 1 1 22rem;
		margin-left: 0;
	}
}
@media (max-width: 1080px) {
	.panel-toolbar {
		display: grid;
		grid-template-areas:
			'group sort utility'
			'search search search';
		grid-template-columns: minmax(18rem, 1fr) auto auto;
		align-items: center;
	}

	.panel-control--group {
		grid-area: group;
	}

	.panel-control--sort {
		grid-area: sort;
	}

	.panel-utility-actions {
		grid-area: utility;
	}

	.panel-search {
		grid-area: search;
		width: 100%;
		max-width: none;
	}

	.panel-group-select {
		max-width: none;
	}

	.panel-segmented :deep(.el-radio-button__inner) {
		padding-right: 0.85rem;
		padding-left: 0.85rem;
	}
}
@media (max-width: 760px) {
	.panel-load-progress { width: 100%; margin-left: 0; }
	.panel-load-progress--background { width: 12rem; }
	.panel-primary-actions {
		align-items: flex-start;
		flex-wrap: wrap;
		gap: 0.6rem;
	}

	.panel-primary-actions .panel-brand {
		width: 100%;
		margin-right: 0;
		margin-bottom: 0.4rem;
		padding-right: 0;
		border-right: 0;
	}

	.panel-toolbar {
		grid-template-areas:
			'group'
			'sort'
			'utility'
			'search';
		grid-template-columns: minmax(0, 1fr);
	}

	.panel-control--sort {
		overflow-x: auto;
	}

	.panel-utility-actions {
		justify-content: flex-end;
	}
}
.panel__content {
	.el-scrollbar {
		:deep(.el-scrollbar__wrap) {
			overflow-x: hidden;
		}
	}
	.el-row {
		padding: 5px;
	}
}
.card-panel-item {
	box-shadow: rgba(0, 0, 0, 0.08) 0px 2px 12px;
	// transition: all 0.3s ease;
	// &:hover {
	// 	transform: translateY(-5px);
	// 	box-shadow: rgba(0, 0, 0, 0.12) 0px 8px 24px;
	// }
	&.isNoOpen:not(.isError):not(.isWarning) {
		opacity: 0.5;
	}
	&.isError {
		border-left: 3px solid #f56c6c;
		cursor: not-allowed !important;
	}
	&.isWarning {
		border-left: 3px solid #e6a23c;
		cursor: not-allowed !important;
	}
	:deep(.disk-card-select) {
		.el-select__wrapper {
			padding: 0;
			height: 1rem;
			font-size: 1.2rem;
			box-shadow: none;
			.el-input__inner {
				padding: 0;
			}
		}
	}
	.card-btn-style{
		font-size: 1.6rem;
	}
}
.panel-copy-address {
	display: inline-flex;
	align-items: center;
	gap: 0.35rem;
	max-width: 100%;
	padding: 0;
	border: 0;
	color: #6b7280;
	background: transparent;
	font-size: 0.9rem;
	letter-spacing: 1px;
	cursor: pointer;
	transition: color 0.15s ease;

	span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.el-icon {
		flex-shrink: 0;
		font-size: 1.2rem;
	}

	&:hover,
	&:focus-visible {
		color: var(--el-color-primary);
	}
}
.panel-error-state {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	justify-content: space-between;
	padding: 0.8rem 0 0.4rem;
}
.panel-error-message {
	max-width: 100%;
	line-height: 1.7;
	overflow-wrap: anywhere;
}
.panel-reconnect-button {
	align-self: center;
	min-width: 10rem;
	color: var(--el-color-primary);
	border-color: var(--el-color-primary-light-5);
	background-color: var(--el-color-primary-light-9);

	&:hover,
	&:focus-visible {
		color: #ffffff;
		border-color: var(--el-color-primary);
		background-color: var(--el-color-primary);
	}
}
.panel-device-status {
	display: inline-flex;
	align-items: center;
	margin-right: 0.8rem;
	padding: 0.25rem 0.65rem;
	border-radius: 999px;
	font-size: 1rem;
	white-space: nowrap;
	transition: color 0.2s ease, background-color 0.2s ease;

	i {
		width: 0.55rem;
		height: 0.55rem;
		margin-right: 0.4rem;
		border-radius: 50%;
		background-color: currentColor;
	}

	&--online {
		color: #20a53a;
		background-color: #eaf7ed;
	}

	&--warning {
		color: #e6a23c;
		background-color: #fdf6ec;
	}

	&--offline {
		color: #f56c6c;
		background-color: #fef0f0;
	}

	&--checking {
		color: #409eff;
		background-color: #ecf5ff;

		i {
			animation: panel-status-pulse 1.6s ease-out infinite;
		}
	}

	&--unknown {
		color: #909399;
		background-color: #f4f4f5;
	}
}
@keyframes panel-status-pulse {
	0% {
		box-shadow: 0 0 0 0 rgba(64, 158, 255, 0.4);
	}
	70%,
	100% {
		box-shadow: 0 0 0 0.5rem rgba(64, 158, 255, 0);
	}
}
@media (prefers-reduced-motion: reduce) {
	.panel-device-status--checking i {
		animation: none;
	}
}
.panel-demo-badge {
	margin-right: 0.8rem;
	padding: 0.25rem 0.65rem;
	border-radius: 999px;
	color: var(--el-color-primary);
	background-color: var(--el-color-primary-light-9);
	font-size: 1rem;
}
.panel-card-col {
	transition: opacity 0.15s ease;

	&--dragging {
		opacity: 0.25;
	}
}
.panel-card-group {
	display: contents;
}
.panel-drag-handle {
	display: inline-flex;
	align-items: center;
	cursor: grab;

	&:active {
		cursor: grabbing;
	}

	&--disabled {
		cursor: not-allowed;
		opacity: 0.45;
	}
}
.disk-card-option {
	height: 2rem;
	line-height: 2rem;
	font-size: 1.2rem;
	padding: 0 10px 0 10px;
}
</style>
