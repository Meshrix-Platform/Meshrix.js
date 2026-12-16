<script setup lang="ts">
import { consoleMessages, currentConsoleLocale } from "../i18n/console";

defineProps<{
  page: string;
  title?: string;
  count?: number;
}>();
</script>

<template>
  <header class="console-page-header">
    <div class="console-page-heading">
      <h2>{{ title || consoleMessages[currentConsoleLocale].nav[page] }}</h2>
      <span v-if="count !== undefined" class="console-page-count">{{ count.toLocaleString() }}</span>
      <slot name="status" />
    </div>
    <div v-if="$slots.default" class="console-page-actions horizontal-action-group">
      <slot />
    </div>
    <div v-if="$slots.description" class="console-page-description">
      <slot name="description" />
    </div>
  </header>
</template>

<style scoped>
.console-page-header {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3) var(--space-5);
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--space-1);
}

.console-page-heading,
.console-page-actions {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.console-page-heading h2 {
  margin: 0;
  font-size: clamp(var(--text-4xl), 2vw, 1.85rem);
  line-height: var(--leading-tight);
  letter-spacing: -.035em;
  overflow-wrap: anywhere;
}

.console-page-count {
  color: var(--text-muted);
  font-size: var(--text-lg);
  font-variant-numeric: tabular-nums;
  margin-left: var(--space-1);
}

.console-page-description {
  flex: 1 0 100%;
  color: var(--console-ink-secondary);
  font-size: var(--text-base);
  line-height: var(--leading-relaxed);
}

.console-page-description :deep(p) { margin: 0; max-width: 80ch; }
.console-page-description :deep(p + p) { margin-top: var(--space-1); }
.console-page-actions { --horizontal-action-control-height: 38px; }
@media (max-width: 720px) {
  .console-page-header { gap: var(--space-3); }
  .console-page-actions { --horizontal-action-control-height: 40px; max-width: 100%; }
}
</style>
