<script setup lang="ts">
withDefaults(defineProps<{
  title: string;
  subtitle?: string;
  open?: boolean;
}>(), {
  subtitle: "",
  open: undefined,
});
</script>

<template>
  <details class="config-fold-card" :open="open || undefined">
    <summary class="config-fold-summary">
      <slot name="summary">
        <span class="config-fold-title">{{ title }}</span>
        <small v-if="subtitle" class="config-fold-subtitle">{{ subtitle }}</small>
      </slot>
      <span class="config-fold-chevron" aria-hidden="true">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
          <path d="M2.5 4.5L6 8L9.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </span>
    </summary>
    <div class="config-fold-body">
      <slot />
    </div>
  </details>
</template>

<style scoped>
.config-fold-card {
  border-top: 1px solid var(--console-rule);
  min-width: 0;
}

.config-fold-card + .config-fold-card {
  margin-top: var(--space-2);
}

.config-fold-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding-block: var(--space-3);
  background: transparent;
  cursor: pointer;
  list-style: none;
  user-select: none;
  transition: background var(--dur-fast) var(--ease-std);
}

.config-fold-summary::-webkit-details-marker { display: none; }

.config-fold-summary:hover { background: var(--console-hover); }

.config-fold-title {
  font-size: var(--text-lg);
  font-weight: var(--font-semibold);
  color: var(--text-primary);
  min-width: 0;
  flex: 1;
}

.config-fold-subtitle {
  font-size: var(--text-md);
  font-weight: var(--font-medium);
  color: var(--console-ink-secondary);
  white-space: nowrap;
}

.config-fold-chevron {
  color: var(--console-ink-secondary);
  transition: transform var(--dur-base) var(--ease-std);
  flex-shrink: 0;
}

details[open] .config-fold-chevron {
  transform: rotate(180deg);
}

.config-fold-body {
  padding-block: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

@media (prefers-reduced-motion: reduce) {
  .config-fold-chevron { transition: none; }
}
</style>
