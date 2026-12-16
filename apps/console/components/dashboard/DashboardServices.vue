<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { RouterLink } from "vue-router";
import { ArrowRight, Connection, Key, List } from "@element-plus/icons-vue";
import StatusPill from "@meshrix/ui-console/status-pill";
import { usePageRefreshHandler } from "@meshrix/ui-console/page-refresh";
import { useServerConsoleShellContext } from "#meshrix/console/server-console-shell-context";
import { consoleMessages, currentConsoleLocale } from "../../i18n/console";
import { listUpstreamGatewayServices, type UpstreamGatewayService } from "../../lib/upstream-gateway-client";
import ConsoleInlineAlert from "../ConsoleInlineAlert.vue";
import ConsoleSkeleton from "../ConsoleSkeleton.vue";

const { canAccessAdminView } = useServerConsoleShellContext().access;
const msg = computed(() => consoleMessages[currentConsoleLocale.value]);
const copy = computed(() => msg.value.dashboard);
const services = ref<UpstreamGatewayService[] | null>(null);
const failed = ref(false);
const canPublish = computed(() => canAccessAdminView("upstreamServicePublish"));
const steps = computed(() => [
  { view: "upstreamServicePublish", to: "/admin/publish-upstream-service", icon: Connection, title: copy.value.connect, hint: copy.value.connectHint },
  { view: "toolList", to: "/admin/tool-list", icon: List, title: copy.value.check, hint: copy.value.checkHint },
  { view: "operationPermission", to: "/admin/operation-permission", icon: Key, title: copy.value.grant, hint: copy.value.grantHint },
].filter(step => canAccessAdminView(step.view)));
const gettingStarted = computed(() => services.value?.length === 0 && canPublish.value);

let pending: Promise<void> | undefined;
function refreshServices() {
  if (pending) return pending;
  failed.value = false;
  pending = listUpstreamGatewayServices()
    .then((result: { items?: UpstreamGatewayService[] }) => {
      if (!Array.isArray(result.items)) throw new Error();
      services.value = result.items;
    })
    .catch(() => { failed.value = true; })
    .finally(() => { pending = undefined; });
  return pending;
}

onMounted(refreshServices);
usePageRefreshHandler(detail => detail.viewId === "dashboard", refreshServices);
</script>

<template>
  <section class="workbench-section">
    <header class="workbench-heading">
      <h3>{{ gettingStarted ? copy.start : msg.nav.upstreamServices }}
        <span v-if="services?.length" class="workbench-count">{{ services.length }}</span>
      </h3>
      <RouterLink to="/admin/upstream-services" class="workbench-link">
        {{ gettingStarted ? msg.nav.upstreamServices : copy.viewAll }} <ArrowRight />
      </RouterLink>
    </header>
    <ConsoleInlineAlert v-if="failed" tone="danger">
      {{ copy.loadFailed }}
      <template #action>
        <button class="table-action" type="button" @click="refreshServices">{{ copy.retry }}</button>
      </template>
    </ConsoleInlineAlert>
    <div v-else-if="!services" class="workbench-panel workbench-loading" role="status" :aria-label="copy.loading">
      <ConsoleSkeleton variant="text" :lines="3" />
    </div>
    <div v-else-if="gettingStarted" class="workbench-panel">
      <RouterLink v-for="step in steps" :key="step.view" class="workbench-row workbench-step" :to="step.to">
        <span class="workbench-icon"><component :is="step.icon" /></span>
        <span class="workbench-label"><strong>{{ step.title }}</strong><small>{{ step.hint }}</small></span>
        <ArrowRight class="workbench-arrow" />
      </RouterLink>
    </div>
    <div v-else-if="services.length" class="workbench-panel">
      <RouterLink
        v-for="service in services.slice(0, 5)" :key="service.serviceId"
        class="workbench-row workbench-service"
        :to="{ path: '/admin/upstream-services', query: { 'gateway.service': service.serviceId } }"
      >
        <span class="workbench-icon"><Connection /></span>
        <strong>{{ service.label || service.serviceId }}</strong>
        <span class="workbench-protocol">{{ service.serviceProtocol?.toUpperCase() }}</span>
        <span class="workbench-operations">{{ service.operations?.length ?? 0 }} {{ service.operations?.length === 1 ? copy.operation : copy.operations }}</span>
        <StatusPill :enabled="!service.disabled" :label="service.disabled ? copy.disabled : copy.enabled" />
        <ArrowRight class="workbench-arrow" />
      </RouterLink>
    </div>
    <div v-else class="workbench-panel workbench-row">{{ copy.noServices }}</div>
  </section>
</template>
