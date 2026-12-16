<script setup lang="ts">
import { useCurrentAdminDestination } from "../../../composables/console-admin-destination";
import { computed, watch } from "vue";
import { useConsoleSideNavContext } from "../../../composables/consoleSideNavContext";
import { setApiKeyDistributionAvailability, useApiKeyDistributionAvailability } from "../../../composables/console-api-key-distribution-availability";
import ConsoleSideNavGroup from "./ConsoleSideNavGroup.vue";
import ConsoleSideNavLink from "./ConsoleSideNavLink.vue";

defineOptions({ name: "ConsoleSideNavPermissionSection" });

const {
  activeRouteView,
  canAccessAdminView,
  hasFeature,
  msg,
  openAdmin,
} = useConsoleSideNavContext();

const { eligible: apiKeyDistributionEligible, load: loadApiKeyDistributionAvailability } = useApiKeyDistributionAvailability();
const canRequestApiKeyDistribution = computed(() =>
  hasFeature("operation-permission-core") &&
  hasFeature("security-permissions") &&
  canAccessAdminView("apiKeyDistribution")
);

const destination = useCurrentAdminDestination();
const showPermissionSection = computed(() =>
  canAccessAdminView("operationPermission") ||
  canAccessAdminView("toolGovernance") ||
  (apiKeyDistributionEligible.value && canRequestApiKeyDistribution.value)
);

watch(canRequestApiKeyDistribution, (allowed) => {
  if (allowed) void loadApiKeyDistributionAvailability();
  else setApiKeyDistributionAvailability(false);
}, { immediate: true });
</script>

<template>
  <ConsoleSideNavGroup
    v-if="showPermissionSection"
    group="permission"
    :label="msg.nav.permission"
  >
    <ConsoleSideNavLink
      v-if="apiKeyDistributionEligible && canRequestApiKeyDistribution"
      :active="activeRouteView === 'admin' && destination.id === 'apiKeyDistribution'"
      :label="msg.nav.apiKeyDistribution"
      href="#/admin/api-key-distribution"
      subtle
      @activate="openAdmin('apiKeyDistribution')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('operationPermission')"
      :active="activeRouteView === 'admin' && destination.id === 'operationPermission'"
      :label="msg.nav.operationPermission"
      href="#/admin/operation-permission"
      subtle
      @activate="openAdmin('operationPermission')"
    />
    <ConsoleSideNavLink
      v-if="canAccessAdminView('toolGovernance')"
      :active="activeRouteView === 'admin' && destination.id === 'toolGovernance'"
      :label="msg.nav.toolGovernance"
      href="#/admin/tool-governance"
      subtle
      @activate="openAdmin('toolGovernance')"
    />
    <ConsoleSideNavLink
      v-else-if="canAccessAdminView('operationPermission')"
      :active="activeRouteView === 'admin' && destination.id === 'toolGovernance'"
      :label="msg.nav.toolGovernance"
      href="#/admin/operation-permission?op.section=verify"
      subtle
      @activate="openAdmin('operationPermission', { 'op.section': 'verify' })"
    />
  </ConsoleSideNavGroup>
</template>
