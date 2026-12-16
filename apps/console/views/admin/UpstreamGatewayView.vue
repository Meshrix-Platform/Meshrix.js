<script setup lang="ts">
import { computed, ref } from "vue";
import { RouterLink } from "vue-router";
import { Plus } from "@element-plus/icons-vue";
import StatusPill from "@meshrix/ui-console/status-pill";
import { useUpstreamGatewayView } from "./upstream-gateway/useUpstreamGatewayView";
import { readinessStateLabelKey, useServiceReadiness } from "./upstream-gateway/useServiceReadiness";
import { useServerConsoleShellContext } from "#meshrix/console/server-console-shell-context";
import ConsoleEmptyState from "../../components/ConsoleEmptyState.vue";
import ConsoleInlineAlert from "../../components/ConsoleInlineAlert.vue";
import { consoleMessages, currentConsoleLocale } from "../../i18n/console";
import type { UpstreamGatewayService } from "../../lib/upstream-gateway-client";

const { canAccessAdminView } = useServerConsoleShellContext().access;
const canPublish = computed(() => canAccessAdminView("upstreamServicePublish"));
const {
  audit, error, gatewayAuditStatus, gatewayAuditTime, loading, metrics, refreshGateway,
  selectedService, selectedServiceId, services, status,
} = useUpstreamGatewayView();
const { readinessStages } = useServiceReadiness({ services, audit, selectedService });
const msg = computed(() => consoleMessages[currentConsoleLocale.value]);
const copy = computed(() => msg.value.gatewayOverview);
const search = ref("");
const matchingServices = computed(() => {
  const query = search.value.trim().toLowerCase();
  return services.value.filter((service: UpstreamGatewayService) =>
    !query || [service.label, service.serviceId].some(value => value?.toLowerCase().includes(query)),
  );
});

function stageLabel(key: string): string {
  return msg.value.readiness[key] || key;
}
function stateLabel(state: string): string {
  return stageLabel(readinessStateLabelKey(state as any));
}
</script>

<template>
  <section class="upstream-gateway-layout">
    <header class="gateway-toolbar">
      <h2>{{ msg.nav.upstreamServices }} <span v-if="services.length">{{ services.length }}</span></h2>
      <span v-if="status" role="status" class="gateway-sync">{{ copy.synced }}</span>
      <div class="gateway-service-actions horizontal-action-group">
        <button class="table-action" type="button" :disabled="loading" :aria-busy="loading" @click="refreshGateway">
          {{ loading ? msg.actions.refreshing : msg.actions.refresh }}
        </button>
        <RouterLink v-if="canPublish" class="primary-action console-create-action" to="/admin/publish-upstream-service">
          <Plus width="16" aria-hidden="true" /> {{ msg.nav.upstreamServicePublish }}
        </RouterLink>
      </div>
    </header>
    <ConsoleInlineAlert v-if="error" tone="danger">
      {{ error }}
      <template #action>
        <button class="table-action" type="button" :disabled="loading" @click="refreshGateway">{{ msg.dashboard.retry }}</button>
      </template>
    </ConsoleInlineAlert>
    <ConsoleEmptyState
      v-if="!services.length && !loading && !error"
      class="gateway-start"
      :title="msg.dashboard.noServices"
      :description="copy.published"
    />
    <div v-if="services.length" class="gateway-grid">
      <section class="gateway-panel">
        <input
          v-if="services.length > 1 || search" v-model="search" class="gateway-search"
          type="search" :placeholder="copy.search" :aria-label="copy.search" @keydown.esc="search = ''"
        />
        <div class="gateway-service-list">
          <button
            v-for="service in matchingServices" :key="service.serviceId"
            class="service-row" :class="{ active: selectedService?.serviceId === service.serviceId }"
            type="button" :aria-pressed="selectedService?.serviceId === service.serviceId"
            :title="service.serviceId"
            @click="selectedServiceId = service.serviceId"
          >
            <span>
              <strong>{{ service.label || service.serviceId }}</strong>
              <small><template v-if="service.serviceProtocol">{{ service.serviceProtocol.toUpperCase() }} · </template>{{ service.operations?.length ?? 0 }} {{ service.operations?.length === 1 ? msg.dashboard.operation : msg.dashboard.operations }}</small>
            </span>
            <StatusPill :enabled="!service.disabled" :label="service.disabled ? msg.dashboard.disabled : msg.dashboard.enabled" />
          </button>
        </div>
        <ConsoleEmptyState v-if="!matchingServices.length" compact :title="copy.noMatch">
          <template #action>
            <button class="table-action" type="button" @click="search = ''">{{ copy.clearSearch }}</button>
          </template>
        </ConsoleEmptyState>
      </section>

      <section v-if="selectedService && matchingServices.includes(selectedService)" class="gateway-stack">
        <section class="gateway-panel">
          <div class="section-header gateway-selection">
            <div>
              <h3>{{ selectedService.label || selectedService.serviceId }}</h3>
              <p v-if="selectedService.baseUrl">{{ selectedService.baseUrl }}</p>
            </div>
            <RouterLink
              v-if="canPublish" class="table-action"
              :to="{ path: '/admin/publish-upstream-service', query: { serviceId: selectedService.serviceId } }"
            >
              {{ copy.manage }}
            </RouterLink>
          </div>
          <div class="gateway-readiness">
            <span class="gateway-readiness-heading">{{ msg.readiness.title }}</span>
            <div class="gateway-readiness-strip" role="group" :aria-label="msg.readiness.title">
              <template v-for="stage in readinessStages" :key="stage.id">
                <RouterLink
                  v-if="stage.link"
                  class="gateway-readiness-segment"
                  :data-state="stage.state"
                  :to="stage.link"
                  :aria-label="`${stageLabel(stage.label)} ${stateLabel(stage.state)}`"
                  :title="stateLabel(stage.state)"
                >
                  <span class="gateway-readiness-bar" aria-hidden="true" />
                  <small>{{ stageLabel(stage.label) }}</small>
                  <span class="gateway-stage-state">{{ stateLabel(stage.state) }}</span>
                </RouterLink>
                <div
                  v-else
                  class="gateway-readiness-segment"
                  :data-state="stage.state"
                  :aria-label="`${stageLabel(stage.label)} ${stateLabel(stage.state)}`"
                  :title="stateLabel(stage.state)"
                >
                  <span class="gateway-readiness-bar" aria-hidden="true" />
                  <small>{{ stageLabel(stage.label) }}</small>
                  <span class="gateway-stage-state">{{ stateLabel(stage.state) }}</span>
                </div>
              </template>
            </div>
          </div>
          <table v-if="selectedService.operations?.length" class="gateway-table gateway-operations">
            <thead>
              <tr>
                <th>{{ copy.operation }}</th><th>{{ copy.method }}</th><th>{{ copy.path }}</th><th>{{ copy.risk }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="operation in selectedService.operations" :key="operation.operationKey">
                <td>{{ operation.operationKey }}</td>
                <td>{{ operation.method }}</td>
                <td>{{ operation.path }}</td>
                <td :data-label="copy.risk">{{ operation.risk }}</td>
              </tr>
            </tbody>
          </table>
          <ConsoleEmptyState v-else compact :title="copy.noOperations">
            <template v-if="canPublish" #action>
              <RouterLink
                class="table-action"
                :to="{ path: '/admin/publish-upstream-service', query: { serviceId: selectedService.serviceId } }"
              >
                {{ copy.addOperation }}
              </RouterLink>
            </template>
          </ConsoleEmptyState>
        </section>
      </section>
      <ConsoleEmptyState v-else-if="matchingServices.length" compact :title="copy.select" />
    </div>
    <details class="gateway-disclosure">
      <summary>{{ copy.source }}</summary>
      <p v-if="selectedService && matchingServices.includes(selectedService)" class="gateway-identifier">{{ copy.identifier }} <code>{{ selectedService.serviceId }}</code></p>
      <p class="empty-copy">{{ copy.sourceBody }}</p>
    </details>
    <details class="gateway-disclosure">
      <summary>
        {{ copy.audit }} <span>{{ audit.length }}</span>
        <span v-if="status" class="gateway-metrics">{{ copy.forwards }} {{ metrics.totalForwardCount || 0 }} · {{ copy.failures }} {{ metrics.totalFailureCount || 0 }}</span>
      </summary>
      <table v-if="audit.length" class="gateway-table">
        <thead>
          <tr><th>{{ copy.event }}</th><th>{{ copy.service }}</th><th>{{ copy.result }}</th><th>{{ copy.time }}</th></tr>
        </thead>
        <tbody>
          <tr v-for="item in audit" :key="item.auditId">
            <td>{{ item.eventType }}</td>
            <td>{{ item.serviceId }}</td>
            <td>{{ gatewayAuditStatus(item) }}</td>
            <td>{{ gatewayAuditTime(item) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="empty-copy">{{ loading ? msg.dashboard.loading : error ? error : copy.auditEmpty }}</p>
    </details>
  </section>
</template>

<style scoped>
.upstream-gateway-layout {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-width: 0;
  width: 100%;
  container-type: inline-size;
}

.gateway-toolbar {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
  margin-bottom: var(--space-3);
}

.gateway-toolbar h2 {
  margin: 0 auto 0 0;
  font-size: var(--text-5xl);
}

.gateway-toolbar h2 span,
.gateway-disclosure span {
  font-size: var(--text-base);
  color: var(--text-muted);
  font-weight: var(--font-normal);
}

.gateway-start { padding-block: var(--space-12); border-top: 1px solid var(--console-rule); }

.gateway-sync {
  color: var(--success);
  font-size: var(--text-md);
}

.gateway-disclosure {
  border-top: 1px solid var(--console-rule);
  padding-top: var(--space-4);
  font-size: var(--text-lg);
}

.gateway-disclosure summary {
  cursor: pointer;
  font-weight: var(--font-medium);
  overflow-wrap: anywhere;
}

.gateway-metrics { float: right; }
.gateway-search { margin-bottom: var(--space-2); font-size: var(--text-base); }
.gateway-service-list { max-height: 48vh; overflow: auto; padding: var(--space-1); }
.gateway-service-actions { --horizontal-action-control-height: 38px; }
.gateway-panel .section-header > div, .service-row strong { overflow-wrap: anywhere; }
.gateway-service-list .standard-status-pill { font-size: var(--text-md); }

.gateway-grid {
  display: grid;
  gap: var(--space-6);
  grid-template-columns: minmax(260px, 0.75fr) minmax(0, 1.75fr);
  align-items: start;
  min-width: 0;
}

.gateway-stack {
  display: grid;
  gap: var(--space-5);
  min-width: 0;
}

.gateway-service-actions {
  align-items: center;
  display: flex;
  gap: var(--space-2-5);
  flex-wrap: wrap;
}

.gateway-panel {
  min-width: 0;
  border: 0;
  border-radius: 0;
  padding: 0;
}

.gateway-grid > .gateway-panel {
  padding-right: var(--space-6);
  border-right: 1px solid var(--console-rule);
}

.gateway-stack > .gateway-panel + .gateway-panel {
  padding-top: var(--space-5);
  border-top: 1px solid var(--console-rule);
}

.section-header {
  align-items: center;
  display: flex;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
  flex-wrap: wrap;
  min-width: 0;
}

.section-header h3,
.section-header p {
  margin: 0;
}

.section-header h3 {
  color: var(--text-primary);
  font-size: var(--text-3xl);
  font-weight: var(--font-semibold);
}

.section-header p,
.empty-copy {
  color: var(--console-ink-secondary);
  font-size: var(--text-base);
  line-height: var(--leading-relaxed);
}

.service-row {
  align-items: center;
  background: transparent;
  border: 0;
  border-radius: var(--radius-sm);
  cursor: pointer;
  display: flex;
  justify-content: space-between;
  padding: var(--space-3);
  text-align: left;
  width: 100%;
  min-width: 0;
  gap: var(--space-3);
  color: var(--text-primary);
  font-size: var(--text-lg);
}

.service-row:hover {
  background: var(--console-hover);
}

.service-row.active {
  background: var(--console-selected);
}

.service-row:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

.service-row > span:first-child {
  min-width: 0;
}

.service-row strong,
.service-row small {
  display: block;
}

.service-row small {
  color: var(--text-muted);
  font-size: var(--text-md);
  overflow-wrap: anywhere;
}

.gateway-table {
  border-collapse: collapse;
  width: 100%;
  table-layout: fixed;
  font-size: var(--text-base);
}

.gateway-table th,
.gateway-table td {
  border-bottom: 1px solid var(--console-rule);
  padding: var(--space-2) var(--space-2-5);
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
}

.gateway-table th {
  color: var(--console-ink-secondary);
  font-size: var(--text-base);
  font-weight: 600;
}

.gateway-readiness {
  display: grid;
  gap: var(--space-2);
  margin-bottom: var(--space-3-5);
}

.gateway-identifier { overflow-wrap: anywhere; user-select: text; }
.gateway-identifier code { margin-left: var(--space-2); user-select: all; }
.gateway-selection.section-header {
  align-items: center;
  flex-direction: row;
  text-align: left;
}

.gateway-selection > div { min-width: 0; flex: 1; }
.gateway-stage-state { color: var(--text-muted); font-size: var(--text-md); text-align: center; }
.gateway-readiness a:hover { text-decoration: underline; }
.gateway-readiness-heading {
  color: var(--console-ink-secondary);
  font-size: var(--text-md);
  font-weight: 600;
}

.gateway-readiness-strip {
  display: grid;
  gap: var(--space-2);
  grid-template-columns: repeat(5, minmax(0, 1fr));
}

.gateway-readiness-segment {
  display: grid;
  gap: var(--space-2);
  min-width: 0;
  color: inherit;
  text-decoration: none;
}

.gateway-readiness-bar {
  background: var(--console-rule);
  border-radius: var(--radius-full);
  display: block;
  height: 4px;
}

.gateway-readiness-segment[data-state="done"] .gateway-readiness-bar {
  background: var(--success);
}

.gateway-readiness-segment small {
  color: var(--console-ink-secondary);
  font-size: var(--text-md);
  font-weight: 700;
  line-height: 1.25;
  overflow-wrap: anywhere;
  text-align: center;
}

.gateway-readiness-segment[data-state="done"] .gateway-stage-state {
  color: var(--success);
}

@container (max-width: 760px) {
  .gateway-service-list { max-height: 195px; }
  .gateway-sync { display: none; }
  .gateway-toolbar h2 { font-size: var(--text-4xl); }
  .gateway-grid {
    grid-template-columns: 1fr;
  }

  .gateway-grid > .gateway-panel {
    padding-right: 0;
    padding-bottom: var(--space-5);
    border-right: 0;
    border-bottom: 1px solid var(--console-rule);
  }
}

@container (max-width: 560px) {
  .gateway-readiness-strip { grid-template-columns: 1fr; }
  .gateway-readiness-segment { grid-template-columns: auto 1fr auto; align-items: center; }
  .gateway-readiness-segment small { text-align: left; }
  .gateway-readiness-bar { width: 8px; height: 8px; }
  .gateway-operations thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; }
  .gateway-operations tbody { display: block; }
  .gateway-operations tr {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--space-1) var(--space-2);
    border-top: 1px solid var(--console-rule);
    padding-block: var(--space-3);
  }
  .gateway-operations td { border: 0; padding: 0; }
  .gateway-operations td:first-child { grid-column: 1 / -1; font-weight: var(--font-semibold); }
  .gateway-operations td:last-child { grid-column: 1 / -1; font-size: var(--text-md); color: var(--text-muted); }
  .gateway-operations td:last-child::before { content: attr(data-label) " "; }
}
</style>
