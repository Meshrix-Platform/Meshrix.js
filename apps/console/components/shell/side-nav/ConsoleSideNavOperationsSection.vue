<script setup lang="ts">
import { computed } from "vue";
import { useConsoleSideNavContext } from "../../../composables/consoleSideNavContext";
import ConsoleSideNavGroup from "./ConsoleSideNavGroup.vue";
import ConsoleSideNavLink from "./ConsoleSideNavLink.vue";

defineOptions({ name: "ConsoleSideNavOperationsSection" });

const {
  activeRouteAdminView,
  activeRouteView,
  canAccessAdminView,
  msg,
  openAdmin,
} = useConsoleSideNavContext();

const showOperationsSection = computed(() =>
  canAccessAdminView("opsMonitor") ||
  canAccessAdminView("jobs") ||
  canAccessAdminView("managedEndpoints") ||
  canAccessAdminView("logs") ||
  canAccessAdminView("recordingGovernance")
);
</script>

<template>
  <ConsoleSideNavGroup
    v-if="showOperationsSection"
    group="operations"
    :label="msg.nav.operations"
  >
    <ConsoleSideNavLink
      v-if="canAccessAdminView('opsMonitor')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'opsMonitor'"
      :label="msg.nav.opsMonitor"
      href="#/admin/ops-monitor"
      subtle
      @activate="openAdmin('opsMonitor')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('jobs')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'jobs'"
      :label="msg.nav.jobs"
      href="#/admin/jobs"
      subtle
      @activate="openAdmin('jobs')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('managedEndpoints')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'managedEndpoints'"
      :label="msg.nav.managedEndpoints"
      href="#/admin/managed-endpoints"
      subtle
      @activate="openAdmin('managedEndpoints')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('logs')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'logs'"
      :label="msg.nav.logs"
      href="#/admin/logs"
      subtle
      @activate="openAdmin('logs')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('recordingGovernance')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'recordingGovernance'"
      :label="msg.nav.recordingGovernance"
      href="#/admin/recording-governance"
      subtle
      @activate="openAdmin('recordingGovernance')"
    />
  </ConsoleSideNavGroup>
</template>
