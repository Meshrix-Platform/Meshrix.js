<script setup lang="ts">
import ConsolePageHeader from "../../ConsolePageHeader.vue";
import { useOpsMonitorViewContext } from "../../../composables/opsMonitorViewContext";

const {
  backgroundProcesses,
  backgroundRunningCount,
  backgroundSupervisorLabel,
  monitorAlertSummary,
} = useOpsMonitorViewContext();
</script>

<template>
  <ConsolePageHeader page="opsMonitor">
      <div class="section-tags">
        <span>{{ backgroundSupervisorLabel }}</span>
        <span>进程 {{ backgroundRunningCount }} / {{ backgroundProcesses.length }}</span>
        <span>报警 {{ monitorAlertSummary.activeCount }}</span>
      </div>
  </ConsolePageHeader>
</template>
