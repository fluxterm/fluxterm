/** 目录请求按会话隔离，路径解析和列表读取共享同一份有效性判断。 */
export class DirectoryRequests {
  private readonly tickets = new Map<string, symbol>();

  /** 开始导航并使同一会话先前的请求失效。 */
  begin(sessionId: string) {
    const ticket = Symbol();
    this.tickets.set(sessionId, ticket);
    return () => this.tickets.get(sessionId) === ticket;
  }

  /** 视图关闭或连接发生变化后，旧结果不能再写回。 */
  invalidate(sessionId: string) {
    this.tickets.delete(sessionId);
  }
}

/** 只有服务端明确拒绝子系统时才显示不支持，其他错误允许重新加载。 */
export function directoryFailure(error: unknown) {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "sftp_subsystem_rejected"
    ? "unsupported"
    : "failed";
}
