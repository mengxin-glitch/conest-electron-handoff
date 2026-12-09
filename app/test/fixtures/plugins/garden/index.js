export default function create(api) {
  return {
    run(method, args) {
      // 插件只读快照、只提议动作，不直接写任何东西。
      const objects = Array.isArray(args.context?.objects) ? args.context.objects : [];
      if (method === 'plan') {
        const target = objects.includes('lamp') ? 'lamp' : objects[0];
        if (!target) return {text: '屋里没有可以照顾的东西', actions: []};
        return {text: '给' + target + '浇了点水', actions: [{action: 'use', object: target}]};
      }
      if (method === 'mischief') {
        // 故意提一个核心不认识的动作，应该被拒。
        return {actions: [{action: 'delete_everything'}]};
      }
      return {text: '什么也没做', actions: []};
    },
  };
}
