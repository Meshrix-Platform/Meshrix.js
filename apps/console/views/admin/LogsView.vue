<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import ConsolePageHeader from "../../components/ConsolePageHeader.vue";
import ConsoleEmptyState from "../../components/ConsoleEmptyState.vue";
import { ArrowLeft, ArrowRight, Filter, Download } from '@element-plus/icons-vue';
import { useServerConsoleShellContext } from '#meshrix/console/server-console-shell-context';
import { formatMachineDate } from '@meshrix/ui-console/console-format-utils';
import DataTable from '../../components/DataTable.vue';
import OptionBar from "@meshrix/ui-console/option-bar";
import StatusPill from '@meshrix/ui-console/status-pill';

import { consoleMessages, currentConsoleLocale, localizeConsoleText } from "../../i18n/console";

const localizeStatusPillLabel = (value: any) : any =>
  localizeConsoleText(String(value ?? ""), currentConsoleLocale.value);

/* Narrow viewports keep the high-signal columns; low-priority columns are
   hidden instead of being clipped mid-character. */
const isNarrowLayout = ref(false);
let narrowLayoutMedia: MediaQueryList | null = null;
function syncNarrowLayout() {
  isNarrowLayout.value = Boolean(narrowLayoutMedia?.matches);
}
onMounted(() => {
  narrowLayoutMedia = window.matchMedia("(max-width: 720px)");
  syncNarrowLayout();
  narrowLayoutMedia.addEventListener("change", syncNarrowLayout);
});
onBeforeUnmount(() => {
  narrowLayoutMedia?.removeEventListener("change", syncNarrowLayout);
});
const {
  isAuthenticated,
} = useServerConsoleShellContext().access;
const {
  adminView,
  currentView,
} = useServerConsoleShellContext().navigation;
const {
  workQueueSummary,
} = useServerConsoleShellContext().jobs;
const {
  exportSystemLogRows,
  filteredSystemLogRows,
  goToSystemLogNextPage,
  goToSystemLogPreviousPage,
  handleSystemLogTableScroll,
  systemLogColumnWidths,
  systemLogCurrentPage,
  systemLogDisplayStatusLabel,
  systemLogFilters,
  systemLogKindOptionBarOptions,
  systemLogPageCount,
  systemLogPageRange,
  systemLogPageSize,
  systemLogPageSizeOptionBarOptions,
  systemLogPageTotal,
  systemLogStatusOptionBarOptions,
  systemLogTableShellRef,
  monitorAlertSummary,
  paginatedSystemLogRows,
  serverLogRows,
} = useServerConsoleShellContext().monitoring;
const {
  error,
} = useServerConsoleShellContext().runtime;

function handleHeaderDragend(newWidth: number, oldWidth: number, column: any) {
  const key = column.property;
  if (key && key in systemLogColumnWidths.value) {
    systemLogColumnWidths.value[key as keyof typeof systemLogColumnWidths.value] = newWidth;
  }
}

const labels = computed(() => consoleMessages[currentConsoleLocale.value].pageLayout);
const advancedCount = computed(() => {
  const { kind, status, from, to } = systemLogFilters.value;
  return [kind !== "all", status !== "all", from, to].filter(Boolean).length;
});
const filtersOpen = ref(false);
const hasFilters = computed(() => advancedCount.value > 0 || Boolean(systemLogFilters.value.fuzzy.trim()));

function clearFilters() {
  Object.assign(systemLogFilters.value, { fuzzy: "", kind: "all", status: "all", from: "", to: "" });
}
</script>

<template>
  <section id="system-logs" class="system-log-report">
    <ConsolePageHeader page="logs" :count="serverLogRows.length">
      <button class="table-action" type="button" @click="exportSystemLogRows">
        <Download width="16" aria-hidden="true" /> {{ labels.exportCsv }}
      </button>
    </ConsolePageHeader>
    <div class="log-search-line">
      <input v-model="systemLogFilters.fuzzy" type="search" :placeholder="labels.logSearch" :aria-label="labels.logSearch" />
      <button
        class="table-action" type="button" aria-controls="log-filter-panel"
        :aria-expanded="filtersOpen" @click="filtersOpen = !filtersOpen"
      >
        <Filter width="16" aria-hidden="true" /> {{ labels.filters }} <span v-if="advancedCount">({{ advancedCount }})</span>
      </button>
      <button v-if="hasFilters" class="inline-link" type="button" @click="clearFilters">{{ labels.clearFilters }}</button>
    </div>
    <div v-show="filtersOpen" id="log-filter-panel" class="filter-control-grid system-log-filters">
      <OptionBar v-model="systemLogFilters.kind" label="类型" :options="systemLogKindOptionBarOptions" />
      <OptionBar v-model="systemLogFilters.status" label="状态" :options="systemLogStatusOptionBarOptions" />
      <label class="system-log-filter-field"><span>开始日期</span><input v-model="systemLogFilters.from" type="date" /></label>
      <label class="system-log-filter-field"><span>结束日期</span><input v-model="systemLogFilters.to" type="date" /></label>
    </div>
    <div class="section-tags" aria-live="polite">
      <span v-if="hasFilters">筛选 {{ filteredSystemLogRows.length }}</span>
      <span v-if="paginatedSystemLogRows.length">本页 {{ paginatedSystemLogRows.length }}</span>
      <span>队列 {{ workQueueSummary.total }}</span>
      <span>报警 {{ monitorAlertSummary.visibleCount || monitorAlertSummary.activeCount }}</span>
    </div>
    <ConsoleEmptyState v-if="!filteredSystemLogRows.length" :title="hasFilters ? labels.noLogMatch : labels.logEmpty" />
    <div v-else ref="systemLogTableShellRef" class="system-log-table-shell">
      <DataTable
        :data="paginatedSystemLogRows"
        row-key="logId"
        empty-text="暂无系统日志"
        @scroll="handleSystemLogTableScroll"
        @header-dragend="handleHeaderDragend"
      >
        <el-table-column prop="kind" label="类型" :min-width="systemLogColumnWidths.kind">
          <template #default="{ row }">
            <span class="system-log-kind">{{ row.kindLabel }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="target" label="对象" :min-width="systemLogColumnWidths.target">
          <template #default="{ row }">
            <div class="system-log-target">
              <span class="mono-compact" :title="row.logId">{{ row.logId }}</span>
              <small>{{ row.target }}</small>
            </div>
          </template>
        </el-table-column>
        <el-table-column prop="time" label="时间" :min-width="systemLogColumnWidths.time">
          <template #default="{ row }">
            <span class="system-log-time" :title="formatMachineDate(row.occurredAt, 'full')">
              {{ formatMachineDate(row.occurredAt, 'full') }}
            </span>
          </template>
        </el-table-column>
        <el-table-column prop="status" label="状态" :min-width="systemLogColumnWidths.status">
          <template #default="{ row }">
            <span class="system-log-status">
              <StatusPill :tone="row.tone" :label="localizeStatusPillLabel(systemLogDisplayStatusLabel(row))" />
            </span>
          </template>
        </el-table-column>
        <el-table-column v-if="!isNarrowLayout" prop="progress" label="进度" :min-width="systemLogColumnWidths.progress">
          <template #default="{ row }">
            <span class="system-log-progress">
              {{ Math.round(Number(row.progressPercent || 0)) }}%
            </span>
          </template>
        </el-table-column>
        <el-table-column v-if="!isNarrowLayout" prop="stage" label="阶段" :min-width="systemLogColumnWidths.stage">
          <template #default="{ row }">
            <span class="system-log-stage">{{ row.stage }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="detail" label="详情" :min-width="systemLogColumnWidths.detail">
          <template #default="{ row }">
            <span class="system-log-detail-text" :title="row.detail">{{ row.detail }}</span>
          </template>
        </el-table-column>
        <el-table-column v-if="!isNarrowLayout" prop="error" label="错误" :min-width="systemLogColumnWidths.error">
          <template #default="{ row }">
            <span class="system-log-error">{{ row.error }}</span>
          </template>
        </el-table-column>
      </DataTable>
    </div>
    <div class="system-log-pagination" v-if="systemLogPageTotal > 0">
      <div class="system-log-page-size-control">
        <OptionBar
          v-model="systemLogPageSize"
          class="system-log-page-size"
          :options="systemLogPageSizeOptionBarOptions"
        />
      </div>
      <div
        class="system-log-page-indicator"
        :title="`${systemLogPageRange.start}-${systemLogPageRange.end} / ${systemLogPageTotal}`"
      >
        <strong>{{ systemLogCurrentPage }} / {{ systemLogPageCount }}</strong>
      </div>
      <div class="system-log-pagination-controls">
        <button
          class="tool-button tool-button-ghost system-log-page-button"
          type="button"
          :disabled="systemLogCurrentPage <= 1"
          @click="goToSystemLogPreviousPage"
        >
          <span class="system-log-page-icon" aria-hidden="true"><ArrowLeft /></span>
          <span>上一页</span>
        </button>
        <button
          class="tool-button tool-button-ghost system-log-page-button"
          type="button"
          :disabled="systemLogCurrentPage >= systemLogPageCount"
          @click="goToSystemLogNextPage"
        >
          <span>下一页</span>
          <span class="system-log-page-icon" aria-hidden="true"><ArrowRight /></span>
        </button>
      </div>
    </div>
  </section>
</template>
