<script setup lang="ts">
import { ArrowRight } from "@element-plus/icons-vue";
import { computed } from "vue";
import StatusPill from "@meshrix/ui-console/status-pill";
import { consoleMessages, currentConsoleLocale } from "../../../i18n/console";
import {
  scopeLabel,
  toolRiskLabel,
  toolStatusLabel,
  toolsetLabel,
} from "../../../composables/console-tool-display-utils";
import type {
  OperationPermissionScope,
  OperationPermissionTool,
  OperationPermissionToolGroup,
  OperationPermissionToolset,
} from "../../../lib/operation-permission-client";
import ConsoleEmptyState from "../../../components/ConsoleEmptyState.vue";

const copy = computed(() => consoleMessages[currentConsoleLocale.value].pageLayout);
const props = withDefaults(
  defineProps<{
    toolset?: OperationPermissionToolGroup | null;
    tools?: OperationPermissionTool[];
    selectedToolId?: string;
    toolsets?: OperationPermissionToolset[];
    toolScopes?: OperationPermissionScope[];
    groupsCount?: number;
  }>(),
  {
    toolset: null,
    tools: () => [],
    selectedToolId: "",
    toolsets: () => [],
    toolScopes: () => [],
    groupsCount: 0,
  },
);

function renderScopeLabel(scopeId: string) {
  return scopeLabel(scopeId, props.toolScopes);
}

function renderToolsetLabel(toolsetId: string) {
  return toolsetLabel(toolsetId, props.toolsets);
}
</script>

<template>
  <section class="tool-catalog-detail-pane" aria-label="原子工具">
    <div class="section-header">
      <div>
        <h3>{{ toolset?.label || "原子工具" }}</h3>
      </div>
      <div class="section-tags">
        <span>{{ toolset ? toolset.id : "未选择工具集" }}</span>
        <span>{{ tools.length }} 个</span>
      </div>
    </div>

    <div v-if="toolset" class="tool-list-table">
      <div class="tool-row-heading" aria-hidden="true">
        <span>{{ copy.tool }}</span>
        <span>{{ copy.risk }}</span>
        <span>{{ copy.state }}</span>
      </div>
      <details
        v-for="tool in tools"
        :key="tool.id"
        class="tool-list-entry"
        :data-active="selectedToolId === tool.id"
        :data-tool-id="tool.id"
      >
        <summary>
          <span class="tool-list-name">
            <strong>{{ tool.label || tool.id }}</strong>
            <small :title="tool.id">{{ tool.id }}</small>
          </span>
          <span class="tool-list-risk">{{ toolRiskLabel(tool.risk) }}</span>
          <StatusPill
            :tone="tool.status === 'active' ? 'success' : 'neutral'"
            :label="toolStatusLabel(tool.status)"
          />
          <ArrowRight aria-hidden="true" />
        </summary>
        <dl class="tool-list-facts">
          <dt>{{ copy.tool }}</dt><dd><code>{{ tool.id }}</code></dd>
          <dt>{{ copy.source }}</dt><dd>{{ tool.source || "未声明" }}</dd>
          <dt>{{ copy.operation }}</dt><dd>{{ tool.operationId || "无操作映射" }}</dd>
          <dt>{{ copy.toolset }}</dt><dd>{{ tool.toolsets.map(renderToolsetLabel).join("，") || "未声明" }}</dd>
          <dt>{{ copy.scopes }}</dt><dd>{{ tool.requiredScopes.map(renderScopeLabel).join("，") || "未声明" }}</dd>
        </dl>
      </details>
    </div>

    <ConsoleEmptyState v-else-if="groupsCount === 0" title="尚未加载工具目录" />
    <ConsoleEmptyState v-else title="选择左侧工具集后查看原子工具" />
  </section>
</template>
