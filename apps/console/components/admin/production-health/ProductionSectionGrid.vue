<script setup lang="ts">
import StatusPill from "@meshrix/ui-console/status-pill";
import { statusLabel } from "../../../lib/production-health";
import type { ProductionHealthSection } from "../../../lib/types";

import { currentConsoleLocale, localizeConsoleText } from "../../../i18n/console";

const localizeStatusPillLabel = (value: any) : any =>
  localizeConsoleText(String(value ?? ""), currentConsoleLocale.value);

defineProps<{
  sections: ProductionHealthSection[];
}>();
</script>

<template>
  <section class="production-section-grid">
    <article
      v-for="section in sections"
      :key="section.id"
      class="surface-card production-section-card"
    >
      <div class="section-header compact-section-header">
        <div>
          <h3>{{ section.label }}</h3>
          <p>{{ section.description }}</p>
        </div>
        <StatusPill :tone="section.tone" :label="localizeStatusPillLabel(statusLabel(section.status))" />
      </div>
      <div class="production-section-score">
        <strong>{{ section.passed }} / {{ section.total }}</strong>
        <span>门禁通过</span>
      </div>
      <div class="production-gate-chips">
        <span
          v-for="gate in section.gates"
          :key="gate.id"
          :data-tone="gate.tone"
        >
          {{ gate.title }}
        </span>
        <span
          v-for="gateId in section.missingGateIds"
          :key="gateId"
          data-tone="warning"
        >
          {{ gateId }}
        </span>
      </div>
    </article>
  </section>
</template>

<style scoped>
.production-section-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-auto-rows: auto;
  align-items: stretch;
  gap: var(--space-4);
}

.production-section-grid > .production-section-card {
  margin-top: 0;
  padding-top: var(--space-4);
  border-top: 1px solid var(--console-rule);
}

.production-section-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  height: auto;
  min-width: 0;
}

.compact-section-header {
  align-items: flex-start;
}

.production-section-score {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}

.production-section-score strong {
  color: var(--text-primary);
  font-size: var(--text-5xl);
  font-weight: var(--font-medium);
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.production-section-score span {
  color: var(--console-ink-secondary);
  font-size: var(--text-md);
}

.production-gate-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.production-gate-chips span {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  overflow-wrap: anywhere;
  padding: 0 var(--space-2);
  border: 1px solid var(--console-rule);
  border-radius: var(--radius-sm);
  background: var(--console-frame);
  color: var(--console-ink-secondary);
  font-size: var(--text-md);
  font-weight: var(--font-medium);
}

.production-gate-chips span[data-tone="success"] {
  border-color: var(--success-border);
  background: var(--success-surface);
  color: var(--success);
}

.production-gate-chips span[data-tone="warning"] {
  border-color: var(--warning-border);
  background: var(--warning-surface);
  color: var(--warning-text);
}

.production-gate-chips span[data-tone="danger"] {
  border-color: var(--danger-border);
  background: var(--danger-surface);
  color: var(--danger);
}

@media (max-width: 1120px) {
  .production-section-grid {
    grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  }
}
</style>
