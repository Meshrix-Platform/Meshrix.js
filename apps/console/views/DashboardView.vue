<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { ArrowRight, CircleCheck, Coin, Monitor, Plus, Tickets, Warning } from "@element-plus/icons-vue";
import { usePageRefreshHandler } from "@meshrix/ui-console/page-refresh";
import StatusPill from "@meshrix/ui-console/status-pill";
import { useServerConsoleShellContext } from "#meshrix/console/server-console-shell-context";
import DashboardPluginCard from "../components/dashboard/DashboardPluginCard.vue";
import DashboardServices from "../components/dashboard/DashboardServices.vue";
import SegmentedToggle from "../components/SegmentedToggle.vue";
import { useApprovalFlowViewController, type ApprovalFlowCard } from "../composables/console-approval-flow-view-controller";
import { consoleMessages, currentConsoleLocale, resolveEffectiveConsoleLocale } from "../i18n/console";
import type { DashboardAlert } from "../types/app";

const { access, dashboard, refresh, runtime } = useServerConsoleShellContext();
const { dashboardAlertInboxId, dashboardAlerts, dismissDashboardAlert, openDashboardAlert } = dashboard;
const { isBusy, consoleState, error } = runtime;
const { canAccessAdminView, canAccessView } = access;
const msg = computed(() => consoleMessages[resolveEffectiveConsoleLocale(currentConsoleLocale.value)]);
const copy = computed(() => msg.value.dashboard);
const canReview = computed(() => canAccessView("approval"));
const { approvalFlowCards, approvalFlowLoading, refreshApprovalFlow } = useApprovalFlowViewController(canReview);

usePageRefreshHandler(detail => detail.viewId === "dashboard", () => Promise.all([
  refresh.refreshState({ silent: true }),
  canReview.value && refreshApprovalFlow({ reset: true }),
]));

const clients = computed(() => consoleState.value?.clients?.summary);
const jobs = computed(() => consoleState.value?.jobs?.summary);
const storage = computed(() => consoleState.value?.storage);
const plugins = computed(() => {
  const info = consoleState.value?.features?.plugins;
  const effective = new Set((info?.effectivePlugins ?? []).map((plugin: { id: string }) => plugin.id));
  return (info?.loadedPlugins ?? []).map((plugin: { id: string }) => ({
    ...plugin, effective: effective.has(plugin.id),
  }));
});

const approvals = computed<ApprovalFlowCard[]>(() => canReview.value ? approvalFlowCards.value : []);
const alerts = computed<DashboardAlert[]>(() => dashboardAlerts.value);
const filter = ref("all");
const showAll = ref(false);
const filters = computed(() => [
  { value: "all", label: copy.value.all },
  { value: "alert", label: copy.value.alerts + " " + alerts.value.length },
  { value: "approval", label: copy.value.approvals + " " + approvals.value.length },
]);
const mixed = computed(() => alerts.value.length > 0 && approvals.value.length > 0);
watch(mixed, available => { if (!available) filter.value = "all"; });
watch(filter, () => { showAll.value = false; });

const items = computed(() => [
  ...alerts.value.map(alert => ({
    key: "alert:" + dashboardAlertInboxId(alert),
    kind: "alert" as const,
    title: alert.title,
    label: alert.category,
    summary: alert.detail,
    meta: [alert.status || (alert.live === false ? copy.value.pendingAck : "")].filter(Boolean),
    tone: alert.tone,
    alert,
  })),
  ...approvals.value.map(card => ({
    key: "approval:" + card.key,
    kind: "approval" as const,
    title: card.title,
    label: copy.value.approval,
    summary: card.summary,
    meta: [card.label, ...card.meta],
    tone: card.tone,
  })),
]);
const filtered = computed(() => items.value.filter(item => filter.value === "all" || item.kind === filter.value));
const previewSize = 4;
const visible = computed(() => showAll.value ? filtered.value : filtered.value.slice(0, previewSize));

function isDismissBusy(alert: DashboardAlert) {
  return isBusy("monitor-alert:ack:" + alert.alertId);
}
function isAlertBusy(alert: DashboardAlert) {
  return alert.actionKind === "recover-supervisor" ? isBusy("background-supervisor:recover") : isDismissBusy(alert);
}
function alertAction(alert: DashboardAlert) {
  if (isAlertBusy(alert) && alert.actionKind === "recover-supervisor") return copy.value.recovering;
  return alert.actionLabel || (alert.tone === "success" ? copy.value.recovered : copy.value.inspect);
}
</script>

<template>
  <section class="dashboard-view workbench">
    <header class="workbench-heading">
      <h2>{{ copy.overview }}</h2>
      <RouterLink v-if="canAccessAdminView('upstreamServicePublish')" class="primary-action console-create-action" to="/admin/publish-upstream-service">
        <Plus aria-hidden="true" /> {{ msg.nav.upstreamServicePublish }}
      </RouterLink>
    </header>

    <section v-if="items.length" class="workbench-section">
      <header class="workbench-heading">
        <h3>{{ copy.inbox }} <StatusPill tone="warning" :label="String(items.length)" :show-dot="false" /></h3>
        <SegmentedToggle v-if="mixed" v-model="filter" size="small" :options="filters" :aria-label="copy.inbox" />
      </header>
      <div class="workbench-panel dashboard-todo-list">
        <article v-for="todo in visible" :key="todo.key" class="workbench-row dashboard-todo-item" :data-kind="todo.kind">
          <details>
            <summary>
              <StatusPill :tone="todo.tone" :label="todo.label" />
              <strong>{{ todo.title }}</strong>
              <ArrowRight class="workbench-arrow" aria-hidden="true" />
            </summary>
            <p>{{ todo.summary }}</p>
            <small>{{ todo.meta.join(" · ") }}</small>
          </details>
          <div v-if="todo.kind === 'alert'" class="horizontal-action-group dashboard-todo-actions">
            <button v-if="todo.alert.live !== false" class="table-action" type="button" :disabled="isAlertBusy(todo.alert)" @click="openDashboardAlert(todo.alert)">
              {{ alertAction(todo.alert) }}
            </button>
            <button class="table-action dashboard-todo-dismiss" type="button" :disabled="isDismissBusy(todo.alert)" @click="dismissDashboardAlert(todo.alert)">
              {{ isDismissBusy(todo.alert) ? copy.acknowledging : todo.alert.live === false ? copy.recovered : copy.dismiss }}
            </button>
          </div>
          <RouterLink v-else class="table-action" to="/approval" data-action="open-approval-center" :title="copy.reviewTitle" :aria-label="copy.reviewTitle">
            {{ copy.review }}
          </RouterLink>
        </article>
        <button v-if="filtered.length > previewSize" class="workbench-more" type="button" :aria-expanded="showAll" @click="showAll = !showAll">
          {{ showAll ? copy.less : copy.more + " (" + filtered.length + ")" }}
        </button>
      </div>
    </section>
    <div v-else class="workbench-panel workbench-row workbench-inbox" role="status">
      <Warning v-if="error" class="workbench-warning" />
      <CircleCheck v-else-if="!approvalFlowLoading" class="workbench-ok" />
      <span>{{ error ? copy.pendingUnavailable : approvalFlowLoading ? copy.loading : canReview ? copy.clear : copy.clearAlerts }}</span>
      <RouterLink v-if="canReview" to="/approval" class="workbench-link">{{ msg.nav.approvalFlow }} <ArrowRight /></RouterLink>
    </div>

    <DashboardServices v-if="canAccessAdminView('upstreamServices')" />

    <section class="workbench-section">
      <header class="workbench-heading">
        <h3>{{ copy.runtime }}</h3>
        <RouterLink v-if="canAccessAdminView('opsMonitor')" class="workbench-link" to="/admin/ops-monitor">{{ msg.nav.opsMonitor }} <ArrowRight /></RouterLink>
      </header>
      <div class="workbench-panel">
        <div v-if="clients || jobs || storage" class="workbench-metrics">
          <div v-if="clients">
            <span><Monitor /> {{ copy.clients }}</span>
            <strong>{{ clients.totalCount?.toLocaleString() ?? "—" }}</strong>
            <small>{{ clients.offlineCount ?? "—" }} {{ copy.offline }}<template v-if="clients.unknownCount"> · {{ clients.unknownCount }} {{ copy.unknown }}</template></small>
          </div>
          <component :is="canAccessAdminView('jobs') ? RouterLink : 'div'" v-if="jobs" :to="canAccessAdminView('jobs') ? '/admin/jobs' : undefined">
            <span><Tickets /> {{ copy.queue }} <ArrowRight v-if="canAccessAdminView('jobs')" class="workbench-arrow" /></span>
            <strong>{{ ((jobs.queuedCount ?? 0) + (jobs.runningCount ?? 0)).toLocaleString() }}</strong>
            <small>{{ jobs.runningCount ?? "—" }} {{ copy.running }} · {{ jobs.completedCount ?? "—" }} {{ copy.completed }}</small>
          </component>
          <component :is="canAccessAdminView('storage') ? RouterLink : 'div'" v-if="storage" :to="canAccessAdminView('storage') ? '/admin/storage' : undefined">
            <span><Coin /> {{ copy.objects }} <ArrowRight v-if="canAccessAdminView('storage')" class="workbench-arrow" /></span>
            <strong>{{ storage.objectCount?.toLocaleString() ?? "—" }}</strong>
            <small>{{ storage.objectFileCount?.toLocaleString() ?? "—" }} {{ copy.files }}</small>
          </component>
        </div>
        <DashboardPluginCard :plugins="plugins" />
      </div>
    </section>
  </section>
</template>
