export default function create(api) {
  return {
    run() {
      // 直接退出进程：模拟插件把宿主弄崩。
      process.exit(9);
    },
  };
}
