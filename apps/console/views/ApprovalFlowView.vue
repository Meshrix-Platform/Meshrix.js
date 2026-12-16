<script setup lang="ts">
import ConsolePageHeader from "../components/ConsolePageHeader.vue";
import { computed } from "vue";
import ApprovalFlowCardList from "../components/approval/ApprovalFlowCardList.vue";
import SegmentedToggle from "../components/SegmentedToggle.vue";
import { provideApprovalFlowView } from "../composables/approvalFlowViewContext";
import { useApprovalFlowViewController } from "../composables/console-approval-flow-view-controller";
import {
  currentConsoleLocale,
  localizeConsoleText,
  resolveEffectiveConsoleLocale,
} from "../i18n/console";

const approvalFlow = useApprovalFlowViewController();
provideApprovalFlowView(approvalFlow);
const { approvalFlowStatus, approvalFlowStatusOptionBarOptions } = approvalFlow;

const approvalFlowLocale = computed(() =>
  resolveEffectiveConsoleLocale(currentConsoleLocale.value),
);
const approvalFlowTitle = computed(() =>
  localizeConsoleText("全平台审批流", approvalFlowLocale.value),
);
const approvalFlowDescription = computed(() =>
  localizeConsoleText(
    "先核对请求者、动作、影响和期限，再作出决定。",
    approvalFlowLocale.value,
  ),
);
const approvalFlowStatusLabel = computed(() =>
  localizeConsoleText("审批流状态", approvalFlowLocale.value),
);
const approvalFlowToggleOptions = computed(() =>
  approvalFlowStatusOptionBarOptions.map((option: any) => ({
    label: localizeConsoleText(option.label, approvalFlowLocale.value),
    value: String(option.value),
  })),
);
</script>

<template>
  <section class="dashboard-view approval-flow-view">
    <article
      class="surface-card configuration-alert-card approval-flow-surface"
    >
      <ConsolePageHeader page="approvalFlow" :title="approvalFlowTitle">
        <template #description>{{ approvalFlowDescription }}</template>
          <SegmentedToggle
            v-model="approvalFlowStatus"
            :options="approvalFlowToggleOptions"
            :aria-label="approvalFlowStatusLabel"
            size="small"
          />
      </ConsolePageHeader>

      <ApprovalFlowCardList />
    </article>
  </section>
</template>
