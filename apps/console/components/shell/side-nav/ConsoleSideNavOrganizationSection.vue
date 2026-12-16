<script setup lang="ts">
import { useCurrentAdminDestination } from "../../../composables/console-admin-destination";
import { computed } from "vue";
import { useConsoleSideNavContext } from "../../../composables/consoleSideNavContext";
import ConsoleSideNavGroup from "./ConsoleSideNavGroup.vue";
import ConsoleSideNavLink from "./ConsoleSideNavLink.vue";

defineOptions({ name: "ConsoleSideNavOrganizationSection" });

const {
  activeRouteAdminView,
  activeRouteView,
  canAccessAdminView,
  msg,
  openAdmin,
} = useConsoleSideNavContext();
const destination = useCurrentAdminDestination();
const showOrganizationSection = computed(() =>
  canAccessAdminView("organizationGovernance") ||
  canAccessAdminView("operationPermission") ||
  canAccessAdminView("tagManagement")
);
</script>

<template>
  <ConsoleSideNavGroup
    v-if="showOrganizationSection"
    group="organization"
    :label="msg.nav.organization"
  >
    <ConsoleSideNavLink
      v-if="canAccessAdminView('organizationGovernance')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'organizationGovernance'"
      :label="msg.nav.organizationGovernance"
      href="#/admin/organization-governance"
      subtle
      @activate="openAdmin('organizationGovernance')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('operationPermission')"
      :active="activeRouteView === 'admin' && destination.id === 'rolesAndTeams'"
      :label="msg.nav.rolesAndTeams"
      href="#/admin/operation-permission?op.section=governance"
      subtle
      @activate="openAdmin('operationPermission', { 'op.section': 'governance' })"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('tagManagement')"
      :active="activeRouteView === 'admin' && activeRouteAdminView === 'tagManagement'"
      :label="msg.nav.tagManagement"
      href="#/admin/tag-management"
      subtle
      @activate="openAdmin('tagManagement')"
    />
  </ConsoleSideNavGroup>
</template>
