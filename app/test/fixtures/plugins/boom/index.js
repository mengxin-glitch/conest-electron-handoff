export default function create(api) {
  return {
    run() {
      throw new Error('插件自己炸了');
    },
  };
}
