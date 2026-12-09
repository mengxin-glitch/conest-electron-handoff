// 最小可用插件。
// 改两处就能变成自己的：id（在 plugin.json）和下面 run 里的逻辑。
export default function create(api) {
  return {
    async run(method, args) {
      const objects = Array.isArray(args?.context?.objects) ? args.context.objects : [];

      if (method === 'hi') {
        // 只回一句话，不动家里任何东西。
        return {text: '我在。屋里有 ' + objects.length + ' 件能碰的东西。', actions: []};
      }

      if (method === 'touch') {
        // 提议一个动作，由核心决定能不能执行。
        const target = objects[0];
        if (!target) return {text: '屋里没什么可以碰的。', actions: []};
        return {text: '碰了碰' + target + '。', actions: [{action: 'use', object: target}]};
      }

      return {text: '没听懂要做什么。', actions: []};
    },
  };
}
