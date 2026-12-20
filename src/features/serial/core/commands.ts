/** 串口领域 Tauri 命令封装。 */
import type { SerialPortInfo, SerialProfile } from "@/types";
import { invokeTauriCommand } from "@/shared/tauri/commands";

/** 串口连接及取消必须共用同一请求标识，兼容缺少 randomUUID 的 Webview。 */
export function createSerialConnectId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
}

/** 枚举当前系统串口。 */
export function listSerialPorts() {
  return invokeTauriCommand<SerialPortInfo[]>("serial_port_list");
}

/** 读取串口 Profile。 */
export function listSerialProfiles() {
  return invokeTauriCommand<SerialProfile[]>("serial_profile_list");
}

/** 读取串口 Profile 分组。 */
export function listSerialProfileGroups() {
  return invokeTauriCommand<string[]>("serial_profile_groups_list");
}

/** 覆盖保存串口 Profile 分组。 */
export function saveSerialProfileGroups(groups: string[]) {
  return invokeTauriCommand<string[]>("serial_profile_groups_save", { groups });
}

/** 保存串口 Profile。 */
export function saveSerialProfile(profile: SerialProfile) {
  return invokeTauriCommand<SerialProfile>("serial_profile_save", { profile });
}

/** 删除串口 Profile。 */
export function removeSerialProfile(profileId: string) {
  return invokeTauriCommand<boolean>("serial_profile_remove", { profileId });
}
