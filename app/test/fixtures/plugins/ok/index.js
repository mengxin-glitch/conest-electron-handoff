export default function create(api) {
  return {
    run(method, args) {
      if (method === 'ping') return 'pong';
      return {doubled: (Number(args.n) || 0) * 2};
    },
  };
}
