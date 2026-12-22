export function disabledDeviceEnvironmentResult(platform = process.platform) {
  return {
    supported: platform === "darwin" || platform === "win32",
    persisted: false,
    reason: "disabled"
  } as const;
}
