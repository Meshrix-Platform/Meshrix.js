<script setup lang="ts">
import { computed } from "vue";
import { useConsoleSideNavContext } from "../../../composables/consoleSideNavContext";
import ConsoleSideNavGroup from "./ConsoleSideNavGroup.vue";
import ConsoleSideNavLink from "./ConsoleSideNavLink.vue";

defineOptions({ name: "ConsoleSideNavSystemSection" });

const {
  activeRouteAdminView,
  activeRouteView,
  canAccessAdminView,
  msg,
  openAdmin,
} = useConsoleSideNavContext();
const showSystemSection = computed(() =>
  canAccessAdminView("storage") ||
  canAccessAdminView("modules") ||
  canAccessAdminView("strategyManagement")
);
</script>

<template>
  <ConsoleSideNavGroup
    v-if="showSystemSection"
    group="system"
    :label="msg.nav.system"
  >
    <ConsoleSideNavLink
      v-if="canAccessAdminView('storage')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'storage'"
      :label="msg.nav.overview"
      href="#/admin/storage"
      subtle
      @activate="openAdmin('storage')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('modules')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'modules'"
      :label="msg.nav.modules"
      href="#/admin/modules"
      subtle
      @activate="openAdmin('modules')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('strategyManagement')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'strategyManagement'"
      :label="msg.nav.strategyManagement"
      href="#/admin/strategy-management"
      subtle
      @activate="openAdmin('strategyManagement')"
    />
  </ConsoleSideNavGroup>
</template>
