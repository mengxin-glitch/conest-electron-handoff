export default function create(api) {
  return {
    run(method) {
      // 故意死循环：宿主会被卡住，核心必须靠超时和杀进程自救。
      for (;;) {
        // keep looping
      }
    },
  };
}
