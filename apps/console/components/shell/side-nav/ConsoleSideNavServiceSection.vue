<script setup lang="ts">
import { computed } from "vue";
import { useConsoleSideNavContext } from "../../../composables/consoleSideNavContext";
import { isAdminPluginConsoleEntry } from "../../../router/plugin-console-routes";
import { ADMIN_ROUTE_REGISTRY } from "../../../router/admin-route-registry";
import ConsoleSideNavGroup from "./ConsoleSideNavGroup.vue";
import ConsoleSideNavLink from "./ConsoleSideNavLink.vue";

defineOptions({ name: "ConsoleSideNavServiceSection" });

const {
  activeRouteAdminView,
  activeRouteView,
  canAccessAdminView,
  consoleState,
  msg,
  openAdmin,
} = useConsoleSideNavContext();

const pluginEntries = computed(() =>
  (consoleState.value?.features?.plugins?.consoleEntries || [])
    .filter((entry: any) => isAdminPluginConsoleEntry(entry) && canAccessAdminView(entry.viewKey))
    .sort((left: any, right: any) => (left.label || left.id).localeCompare(right.label || right.id)),
);
const showServiceSection = computed(() =>
  canAccessAdminView("upstreamServices") ||
  canAccessAdminView("toolList") ||
  canAccessAdminView("toolStats") ||
  pluginEntries.value.length > 0
);
const servicesActive = computed(() => activeRouteView.value === "admin" && (
  activeRouteAdminView.value === "upstreamServices" ||
  ADMIN_ROUTE_REGISTRY.some(entry => entry.viewKey === activeRouteAdminView.value && entry.parentView === "upstreamServices")
));

function pluginEntryHref(entry: { routePath?: string }) {
  return entry.routePath ? `#${entry.routePath}` : "";
}
</script>

<template>
  <ConsoleSideNavGroup
    v-if="showServiceSection"
    group="service"
    :label="msg.nav.service"
    :plugin-active="pluginEntries.some((entry: any) => entry.viewKey === activeRouteAdminView)"
  >
    <ConsoleSideNavLink
      v-if="canAccessAdminView('upstreamServices')"
      :active="servicesActive"
      :label="msg.nav.upstreamServices"
      href="#/admin/upstream-services"
      subtle
      @activate="openAdmin('upstreamServices')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('toolList')"
      :active="activeRouteView === 'admin' && (activeRouteAdminView === 'tools' || activeRouteAdminView === 'toolList')"
      :label="msg.nav.toolList"
      href="#/admin/tool-list"
      subtle
      @activate="openAdmin('toolList')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('toolStats')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'toolStats'"
      :label="msg.nav.toolStats"
      href="#/admin/tool-stats"
      subtle
      @activate="openAdmin('toolStats')"
    />
    <ConsoleSideNavLink
      v-for="entry in pluginEntries"
      :key="entry.id"
      :active="activeRouteView === 'admin' && activeRouteAdminView === entry.viewKey"
      :label="entry.label || entry.id"
      :href="pluginEntryHref(entry)"
      subtle
      @activate="openAdmin(entry.viewKey)"
    />
  </ConsoleSideNavGroup>
</template>
