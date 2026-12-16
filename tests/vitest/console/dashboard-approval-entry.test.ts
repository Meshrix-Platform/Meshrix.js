// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DashboardView from "../../../apps/console/views/DashboardView.vue";
import { setConsoleLocaleState } from "../../../apps/console/i18n/console";
const canned1 = "pendingOperation:request-a";
const listServices = vi.hoisted(() => vi.fn());
vi.mock("../../../apps/console/lib/upstream-gateway-client", () => ({
  listUpstreamGatewayServices: listServices,
}));

const shellContextMock: any = vi.hoisted(() : any => ({ current: null as any }));
const approvalFlowMock: any = vi.hoisted(() : any => ({ current: null as any }));

vi.mock("#meshrix/console/server-console-shell-context", async () : Promise<any> => {
  const { namespaceServerConsoleShell } = await import("../../../tests/vitest/console/console-shell-test-utils");
  return {
    useServerConsoleShellContext: () : any => namespaceServerConsoleShell(shellContextMock.current),
  };
});

vi.mock(
  "../../../apps/console/composables/console-approval-flow-view-controller",
  () : any => ({
    useApprovalFlowViewController: () : any => approvalFlowMock.current,
  }),
);

const RouterLinkStub: any = defineComponent({
  name: "RouterLink",
  props: {
    to: {
      type: [String, Object],
      required: true,
    },
  },
  setup(props: any, { slots }: Record<string, any>) : any {
    return () : any =>
      h("a", { "data-router-to": JSON.stringify(props.to) }, slots.default?.());
  },
});

function renderDashboard() {
  return mount(DashboardView, {
    global: { stubs: { RouterLink: RouterLinkStub } },
  });
}

beforeEach(() : any => {
  listServices.mockReset();
  document.documentElement.lang = "zh-CN";
  setConsoleLocaleState("zh-CN");
  shellContextMock.current = {
    isBusy: () => false,
    canAccessView: () => true,
    canAccessAdminView: () => false,
    consoleState: ref({
      clients: { summary: { offlineCount: 0, totalCount: 0 } },
      features: { plugins: { effectivePlugins: [], loadedPlugins: [] } },
      jobs: { summary: { completedCount: 0, queuedCount: 0, runningCount: 0 } },
      storage: { objectCount: 0, objectFileCount: 0 },
    }),
    dashboardAlertInboxId: (alert: { alertId: string }) => alert.alertId,
    dashboardAlerts: ref([]),
    dismissDashboardAlert: vi.fn(),
    openDashboardAlert: vi.fn(),
  };
  approvalFlowMock.current = {
    approvalFlowCards: ref([
      {
        key: canned1,
        kind: "pendingOperation",
        tone: "warning",
        label: "Operation Permission 审批",
        title: "Governed operation",
        summary: "Review this request in the approval decision center.",
        meta: ["待决定", "等待审批"],
        pendingOperation: {
          pendingOperationId: "request-a",
          status: "pending",
        },
      },
    ]),
  };
});

describe("Dashboard approval entry", () : any => {
  it("shows status context and routes to the decision center without direct approval actions", () : any => {
    const wrapper = renderDashboard();

    expect(wrapper.text()).toContain("Operation Permission 审批");
    expect(wrapper.find('[data-action="open-approval-center"]').exists()).toBe(
      true,
    );
    expect(
      wrapper
        .get('[data-action="open-approval-center"]')
        .attributes("data-router-to"),
    ).toBe('"/approval"');
    expect(wrapper.find('[data-action="mcp-approve"]').exists()).toBe(false);
    expect(wrapper.find('[data-action="mcp-reject"]').exists()).toBe(false);
    expect(wrapper.find('[data-action="operation-approve"]').exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-action="operation-reject"]').exists()).toBe(
      false,
    );
  });

  it("uses the effective document locale for the approval-center entry", () : any => {
    document.documentElement.lang = "en";
    const wrapper = renderDashboard();

    expect(
      wrapper.get('[data-action="open-approval-center"]').attributes("aria-label"),
    ).toContain("Open Approval Decision Center");
    expect(wrapper.get('[data-action="open-approval-center"]').text()).toBe("Review");
  });
});

describe("Dashboard workbench", () => {
  it("filters alerts and approvals and resets a filter after the last alert clears", async () => {
    const shell = shellContextMock.current;
    const alert = {
      alertId: "supervisor", title: "Supervisor", category: "Monitor", tone: "success",
      actionKind: "recover-supervisor", live: false, detail: "Restored",
    };
    shell.dashboardAlerts.value = [alert];
    const wrapper = renderDashboard();
    const tabs = wrapper.findAll('[role="tab"]');
    expect(wrapper.findAll(".dashboard-todo-item")).toHaveLength(2);
    await tabs[2].trigger("click");
    expect(wrapper.find('[data-kind="alert"]').exists()).toBe(false);
    await tabs[1].trigger("click");
    expect(wrapper.find('[data-kind="approval"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-kind="alert"] button')).toHaveLength(1);
    await wrapper.get(".dashboard-todo-dismiss").trigger("click");
    expect(shell.dismissDashboardAlert).toHaveBeenCalledWith(alert);
    expect(shell.openDashboardAlert).not.toHaveBeenCalled();
    shell.dashboardAlerts.value = [];
    await flushPromises();
    expect(wrapper.find('[data-kind="approval"]').exists()).toBe(true);
    expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("does not fetch services or expose disallowed actions for a restricted viewer", async () => {
    shellContextMock.current.canAccessView = () => false;
    const wrapper = renderDashboard();
    await flushPromises();
    expect(listServices).not.toHaveBeenCalled();
    expect(wrapper.find("a").exists()).toBe(false);
    expect(wrapper.find('[data-kind="approval"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("distinguishes load failure from first use and keeps the chosen service in the link", async () => {
    shellContextMock.current.canAccessAdminView = (view: string) => view === "upstreamServices";
    listServices.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce({
      items: [
        { serviceId: "example", label: "Example", disabled: false },
        { serviceId: "archive", label: "Archive", disabled: true },
      ],
    });
    const wrapper = renderDashboard();
    await flushPromises();
    expect(wrapper.find(".workbench-step").exists()).toBe(false);
    await wrapper.get('[role="alert"] button').trigger("click");
    await flushPromises();
    const rows = wrapper.findAll(".workbench-service");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[1].attributes("data-router-to")!)).toEqual({
      path: "/admin/upstream-services", query: { "gateway.service": "archive" },
    });
    expect(rows[1].get(".status-pill").attributes("data-enabled")).toBe("false");
    expect(wrapper.find(".console-create-action").exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows only permitted steps on a new instance and keeps plugins read-only", async () => {
    const shell = shellContextMock.current;
    shell.canAccessAdminView = (view: string) => ["upstreamServices", "upstreamServicePublish", "toolList"].includes(view);
    shell.consoleState.value.features.plugins.loadedPlugins = [{ id: "example", version: "1.0" }];
    listServices.mockResolvedValueOnce({ items: [] });
    const wrapper = renderDashboard();
    await flushPromises();
    expect(wrapper.findAll(".workbench-step")).toHaveLength(2);
    expect(wrapper.get(".console-create-action").attributes("data-router-to")).toBe('"/admin/publish-upstream-service"');
    expect(wrapper.find("details.dashboard-plugin-card[open]").exists()).toBe(false);
    expect(wrapper.find(".dashboard-plugin-item input").exists()).toBe(false);
    expect(wrapper.get(".dashboard-plugin-item").text()).toContain("example");
    wrapper.unmount();
  });
});
