<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useCurrentAdminDestination } from "../../../composables/console-admin-destination";
import { useConsoleSideNavContext } from "../../../composables/consoleSideNavContext";

const icons = {
  service: "M5 3h14a2 2 0 0 1 2 2v5H3V5a2 2 0 0 1 2-2ZM3 14h18v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm4-7.5h.01M7 17.5h.01",
  organization: "M15 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2m20 0v-2a5 5 0 0 0-4-5M8.5 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm8 0a4 4 0 0 1 0 8",
  permission: "M7 11V8a5 5 0 0 1 10 0v3M6 11h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Zm6 4v2",
  system: "M3 6h5m4 0h9M3 18h9m4 0h5M3 12h12m4 0h2M8 4v4h4V4ZM12 16v4h4v-4Zm3-6v4h4v-4Z",
  operations: "M2 12h5l3-9 4 18 3-9h5",
  version: "M6 8v8M18 8v1a3 3 0 0 1-3 3h-5a4 4 0 0 0-4 4M3 5a3 3 0 1 0 6 0 3 3 0 0 0-6 0Zm12 0a3 3 0 1 0 6 0 3 3 0 0 0-6 0ZM3 19a3 3 0 1 0 6 0 3 3 0 0 0-6 0Z",
};
const props = defineProps<{ group: keyof typeof icons; label: string; pluginActive?: boolean }>();
const { activeRouteView, sideNavCollapsed } = useConsoleSideNavContext();
const destination = useCurrentAdminDestination();
const expanded = ref(props.group === "service" || props.group === "permission");
const activeView = computed(() => {
  if (activeRouteView.value !== "admin") return "";
  const { id, section } = destination.value;
  return (props.pluginActive || section === props.group) ? id : "";
});
watch(activeView, view => {
  if (view) expanded.value = true;
}, { immediate: true });

function toggle() {
  expanded.value = sideNavCollapsed.value || !expanded.value;
  sideNavCollapsed.value = false;
}
</script>

<template>
  <section class="side-nav-section" :aria-label="label">
    <button
      type="button"
      class="side-link side-nav-group"
      :class="{ active: activeView && (sideNavCollapsed || !expanded) }"
      :aria-label="label"
      :aria-expanded="expanded && !sideNavCollapsed"
      :title="sideNavCollapsed ? label : undefined"
      @click="toggle"
    >
      <svg class="side-link-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path :d="icons[group]" />
      </svg>
      <span class="side-link-label">{{ label }}</span>
      <svg v-if="!sideNavCollapsed" class="side-nav-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
        <path d="m6 3 5 5-5 5" />
      </svg>
    </button>
    <div v-show="expanded && !sideNavCollapsed" class="side-nav-children">
      <slot />
    </div>
  </section>
</template>
