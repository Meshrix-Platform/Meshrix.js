<script setup lang="ts">
import ConsolePageHeader from "../../components/ConsolePageHeader.vue";
import RuntimeModulesPanel from "../../components/admin/modules/RuntimeModulesPanel.vue";
import { useModulesViewConsole } from "../../composables/console-modules-view-controller";
import { provideModulesView } from "../../composables/modulesViewContext";

const modulesView = useModulesViewConsole();
provideModulesView(modulesView);
</script>

<template>
  <div class="console-stack">
    <ConsolePageHeader page="modules" />
    <RuntimeModulesPanel />
  </div>
</template>
