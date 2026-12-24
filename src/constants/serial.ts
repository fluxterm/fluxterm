/** 与引擎队列容量一致，限制等待调用 IPC 的串口请求数量。 */
export const SERIAL_WRITE_QUEUE_CAPACITY = 64;
/** 单个串口标签保留的原始收发记录字节数。 */
export const SERIAL_MONITOR_MAX_BYTES = 10 * 1024 * 1024;
