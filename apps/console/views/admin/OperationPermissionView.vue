<script setup lang="ts">
import ConsolePageHeader from "../../components/ConsolePageHeader.vue";
import { computed, resolveComponent } from "vue";
import AuthorizationGovernanceCard from "../../components/admin/AuthorizationGovernanceCard.vue";
import GrantToolRulePanel from "../../components/admin/operation-permission/GrantToolRulePanel.vue";
import ToolGrantCreateCard from "../../components/admin/operation-permission/ToolGrantCreateCard.vue";
import ToolGrantListCard from "../../components/admin/operation-permission/ToolGrantListCard.vue";
import ToolPolicyPreviewPanel from "../../components/admin/operation-permission/ToolPolicyPreviewPanel.vue";
import { provideOperationPermissionView } from "../../composables/operationPermissionViewContext";
import { useOperationPermissionViewConsole } from "../../composables/console-operation-permission-view-controller";
import { useCurrentAdminDestination } from "../../composables/console-admin-destination";
import { consoleMessages, currentConsoleLocale } from "../../i18n/console";

const operationPermissionView = useOperationPermissionViewConsole();
provideOperationPermissionView(operationPermissionView);

const destination = useCurrentAdminDestination();
const journeyMessages = computed(() => consoleMessages[currentConsoleLocale.value].journey);
// Resolved through the app registry instead of a module import: consumers that
// stub vue-router (tests) keep rendering without the links.
const RouterLink: any = resolveComponent("RouterLink");
</script>

<template>
  <section class="operation-permission-layout">
    <AuthorizationGovernanceCard v-if="destination.id === 'rolesAndTeams'" />
    <ToolPolicyPreviewPanel v-else-if="destination.id === 'toolGovernance'" />
    <template v-else>
      <ConsolePageHeader page="operationPermission">
        <template #description>
          <p class="journey-disambiguation" data-testid="journey-disambiguation">
            {{ journeyMessages.toolTokenDecision }}
            <RouterLink to="/admin/api-key-distribution" class="journey-cross-link">
              {{ journeyMessages.clientKeyLink }}
            </RouterLink>
          </p>
        </template>
      </ConsolePageHeader>
      <section class="operation-permission-stack">
        <ToolGrantCreateCard />
        <ToolGrantListCard />
        <GrantToolRulePanel />
      </section>
    </template>
  </section>
</template>

<style scoped>
/* REQ-018 journey affordances — existing tokens only. */
.journey-disambiguation {
  margin: 0 0 var(--space-3);
  color: var(--console-ink-secondary);
  font-size: var(--text-base);
  line-height: var(--leading-normal);
}
.journey-cross-link {
  color: var(--brand);
  font-weight: var(--font-semibold);
  text-decoration: underline;
  margin-left: var(--space-2);
}
</style>
