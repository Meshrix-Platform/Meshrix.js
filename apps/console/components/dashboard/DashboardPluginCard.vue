<script setup lang="ts">
import { computed } from "vue";
import { ArrowRight, Box } from "@element-plus/icons-vue";
import StatusPill from "@meshrix/ui-console/status-pill";
import { consoleMessages, currentConsoleLocale } from "../../i18n/console";

export type DashboardPluginStatus = {
  id: string;
  version: string;
  features: string[];
  effective: boolean;
};
const props = defineProps<{ plugins: DashboardPluginStatus[] }>();
const copy = computed(() => consoleMessages[currentConsoleLocale.value].dashboard);
const orderedPlugins = computed(() => [...props.plugins].sort((left, right) => left.id.localeCompare(right.id)));
const effectiveCount = computed(() => props.plugins.filter(plugin => plugin.effective).length);
</script>

<template>
  <details v-if="plugins.length" class="dashboard-plugin-card">
    <summary class="workbench-row">
      <Box /><strong>{{ copy.plugins }}</strong>
      <span class="dashboard-plugin-summary">{{ effectiveCount }}/{{ plugins.length }} {{ copy.effective }}</span>
      <ArrowRight class="workbench-arrow" />
    </summary>
    <div v-for="plugin in orderedPlugins" :key="plugin.id" class="workbench-row dashboard-plugin-item">
      <strong>{{ plugin.id }}</strong>
      <span>v{{ plugin.version }}</span>
      <StatusPill :enabled="plugin.effective" :label="plugin.effective ? copy.active : copy.inactive" />
    </div>
  </details>
  <div v-else class="workbench-row dashboard-plugin-card">
    <Box /><strong>{{ copy.plugins }}</strong>
    <span class="dashboard-plugin-summary">{{ copy.noPlugins }}</span>
  </div>
</template>
