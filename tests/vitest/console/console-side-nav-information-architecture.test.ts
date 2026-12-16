// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { computed, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { describe, expect, it, vi } from "vitest";
import ConsoleSideNav from "../../../apps/console/components/shell/ConsoleSideNav.vue";
import { consoleMessages } from "../../../apps/console/i18n/console-messages";
import { ADMIN_ROUTE_REGISTRY } from "../../../apps/console/router/admin-route-registry";

const harness = vi.hoisted(() => ({ current: {} as Record<string, unknown>, issuer: vi.fn() }));
vi.mock("../../../apps/console/composables/consoleSideNavContext", () => ({
  useConsoleSideNavContext: () => harness.current,
}));
vi.mock("../../../apps/console/lib/api-key-distribution-client", () => ({
  getApiKeyIssuerScopes: harness.issuer,
}));

async function renderNav(allowed = ADMIN_ROUTE_REGISTRY.map(entry => entry.viewKey), issuer = true) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: {} },
      ...ADMIN_ROUTE_REGISTRY.map(entry => ({
        path: "/admin/" + entry.slug, component: {}, meta: { adminView: entry.viewKey },
      })),
    ],
  });
  await router.push("/");
  harness.issuer.mockResolvedValue({ eligibleNodes: issuer ? ["team"] : [] });
  const openAdmin = vi.fn();
  harness.current = {
    activeRouteView: computed(() => router.currentRoute.value.path === "/" ? "dashboard" : "admin"),
    activeRouteAdminView: computed(() => router.currentRoute.value.meta.adminView),
    isAuthenticated: ref(true), consoleState: ref({}), sideNavCollapsed: ref(false),
    sideNavOpen: ref(false), sideNavWidth: ref(220), sideNavMinWidth: 200,
    canAccessAdminView: (key: string) => allowed.includes(key), canAccessView: () => true,
    hasFeature: () => true, openAdmin, msg: ref(consoleMessages["zh-CN"]), tt: (s: string) => s,
  };
  const wrapper = mount(ConsoleSideNav, {
    global: { plugins: [router], stubs: { ConsoleSideNavBrand: true, ConsoleSideNavFooter: true } },
  });
  await flushPromises();
  return { wrapper, router, openAdmin };
}

describe("console side nav information architecture", () => {
  it("groups day-to-day tasks, access and organization without duplicate links", async () => {
    const { wrapper } = await renderNav();
    expect(wrapper.findAll(".side-nav-links > a").map(link => link.text())).toEqual(["工作台", "审批", "工作空间"]);
    const groups = wrapper.findAll(".side-nav-section");
    expect(groups.map(group => group.attributes("aria-label"))).toEqual([
      "服务与工具", "接入与授权", "组织管理", "运维", "系统", "版本",
    ]);
    const labels = groups.map(group => group.findAll("a").map(link => link.text()));
    expect(labels[0]).toEqual(["上游服务", "工具列表", "调用统计"]);
    expect(labels[1]).toEqual(["Agent 接入", "工具授权", "策略验证"]);
    expect(labels[2]).toEqual(["组织架构", "角色与团队", "标签管理"]);
    expect(labels[3]).toEqual(["运行监控", "任务队列", "托管设备", "运行日志", "录制策略"]);
    expect(new Set(labels.flat()).size).toBe(labels.flat().length);
    expect(wrapper.find('a[href="#/admin/publish-upstream-service"]').exists()).toBe(false);
    for (const entry of ADMIN_ROUTE_REGISTRY.filter(item => !item.parentView)) {
      const link = wrapper.get('a[href="#/admin/' + entry.slug + '"]');
      expect(link.element.closest("section")?.getAttribute("aria-label")).toBe(consoleMessages["zh-CN"].nav[entry.section]);
    }
    wrapper.unmount();
  });

  it("maps parent actions and bookmarked sections to one selected item", async () => {
    const { wrapper, router, openAdmin } = await renderNav();
    for (const [path, label] of [
      ["/admin/publish-upstream-service", "上游服务"],
      ["/admin/operation-permission?op.section=governance", "角色与团队"],
      ["/admin/operation-permission?op.section=verify", "策略验证"],
      ["/admin/operation-permission", "工具授权"],
      ["/admin/tool-governance", "策略验证"],
    ]) {
      await router.push(path);
      await flushPromises();
      const selected = wrapper.findAll('[aria-current="page"]');
      expect(selected.map(link => link.text())).toEqual([label]);
      expect(selected[0].isVisible()).toBe(true);
    }
    await wrapper.get('a[href$="op.section=governance"]').trigger("click");
    expect(openAdmin).toHaveBeenCalledWith("operationPermission", { "op.section": "governance" });
    wrapper.unmount();
  });

  it("keeps the existing verification tab reachable without gateway read access", async () => {
    const { wrapper, openAdmin } = await renderNav(["operationPermission", "apiKeyDistribution"], false);
    expect(wrapper.findAll(".side-nav-section a").map(link => link.text())).toEqual([
      "工具授权", "策略验证", "角色与团队",
    ]);
    await wrapper.get('a[href$="op.section=verify"]').trigger("click");
    expect(openAdmin).toHaveBeenCalledWith("operationPermission", { "op.section": "verify" });
    wrapper.unmount();
  });

  it("hides unavailable groups without dropping the gateway-only policy preview", async () => {
    const { wrapper } = await renderNav(["toolGovernance"]);
    expect(wrapper.findAll(".side-nav-section")).toHaveLength(1);
    expect(wrapper.get(".side-nav-section a").attributes("href")).toBe("#/admin/tool-governance");
    wrapper.unmount();
  });
});
